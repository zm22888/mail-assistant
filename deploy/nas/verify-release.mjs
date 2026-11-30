#!/usr/bin/env node
/** 在临时目录验收发布包。所有邮件、凭据和环境文件均为本地模拟数据。 */
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [releaseArg, legacyArg] = process.argv.slice(2);
assert.ok(releaseArg, '用法：verify-release.mjs <免编译发布包目录> [旧免编译包目录]');
const release = path.resolve(releaseArg);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-nas-check-'));
const checks = [];
const archives = [];
const token = 'isolated-nas-check-token';
const key = '42'.repeat(32);
const secret = 'fixture-mail-authorization';
const configText = 'APP_TOKEN=' + token + '\nENCRYPTION_KEY=' + key + '\n';
const cryptoHash = (filename) => createHash('sha256').update(fs.readFileSync(filename)).digest('hex');

function pass(name) {
  checks.push(name);
  console.log('PASS  ' + name);
}

function inventory(dir) {
  const files = {};
  function visit(parent) {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      const filename = path.join(parent, entry.name);
      const relative = path.relative(dir, filename).split(path.sep).join('/');
      if (entry.isDirectory()) visit(filename);
      else {
        assert.ok(entry.isFile(), '意外的归档成员：' + relative);
        if (relative !== 'release-manifest.json') files[relative] = cryptoHash(filename);
      }
    }
  }
  visit(dir);
  return files;
}

function unpackZip(archive, to) {
  const pythonArgs = ['-m', 'zipfile', '-e', archive, to];
  for (const [executable, ...options] of process.platform === 'win32' ? [['python'], ['py', '-3']] : [['python3'], ['python']]) {
    try {
      execFileSync(executable, [...options, ...pythonArgs], { stdio: 'inherit' });
      return;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.status !== 9009) throw error;
    }
  }
  throw new Error('校验 ZIP 需要 Python 3');
}

function verifyArchives(dir) {
  const name = path.basename(dir);
  assert.match(name, /^mail-assistant-(nas|src)-[\w.-]+$/);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'release-manifest.json'), 'utf8'));
  assert.deepEqual(inventory(dir), manifest.files);
  const parent = path.dirname(dir);
  const listing = fs.readFileSync(path.join(parent, name + '.sha256'), 'utf8').trim().split(/\r?\n/);
  const runtimePaths = [];
  for (const extension of ['.tar.gz', '.zip']) {
    const file = name + extension;
    const original = path.join(parent, file);
    const checksum = cryptoHash(original);
    assert.ok(listing.includes(checksum + '  ' + file), '归档 SHA-256 不匹配：' + file);
    archives.push({ file, sha256: checksum });
    const copy = path.join(temporary, file);
    fs.copyFileSync(original, copy);
    const folder = fs.mkdtempSync(path.join(temporary, 'unpacked-'));
    if (extension === '.zip') {
      unpackZip(copy, folder);
    } else {
      execFileSync('tar', ['-xzf', file, '-C', path.basename(folder)], { cwd: temporary, stdio: 'inherit' });
    }
    const extracted = path.join(folder, name);
    assert.equal(cryptoHash(path.join(extracted, 'release-manifest.json')), cryptoHash(path.join(dir, 'release-manifest.json')));
    assert.deepEqual(inventory(extracted), manifest.files);
    runtimePaths.push(extracted);
    pass(file + ' 归档及解包内容校验');
  }
  return { manifest, extracted: runtimePaths[0] };
}

function installServerDependencies(cwd) {
  const args = ['ci', '--omit=dev', '--no-audit', '--no-fund'];
  if (process.platform === 'win32') {
    execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm ci --omit=dev --no-audit --no-fund'], { cwd, stdio: 'inherit' });
  } else {
    execFileSync('npm', args, { cwd, stdio: 'inherit' });
  }
}

function isolatedState(name, envText = configText) {
  const dir = path.join(temporary, name);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.env'), envText, { mode: 0o600 });
  return dir;
}

function serverEnv(state) {
  const env = { ...process.env, DATA_DIR: path.join(state, 'data'), WEB_DIR: 'web',
    NODE_ENV: 'production', HOST: '127.0.0.1', PORT: '0', SYNC_INTERVAL_MIN: '60' };
  delete env.APP_TOKEN;
  delete env.ENCRYPTION_KEY;
  return env;
}

async function runServer(serverDir, state, assertions) {
  // 用 IPC 触发应用原有的 SIGTERM 处理，让 Windows 验收同样走关闭数据库的路径。
  const runner = path.join(temporary, 'run.cjs');
  fs.writeFileSync(runner, "process.on('message', () => process.emit('SIGTERM')); require(require('node:path').resolve('dist/index.js'));\n");
  const child = fork(runner, [], {
    cwd: serverDir, env: serverEnv(state), execArgv: ['--env-file=' + path.join(state, '.env')],
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const exited = once(child, 'exit');
  let output = '';
  child.stdout.on('data', (chunk) => { output = (output + chunk).slice(-4000); });
  child.stderr.on('data', (chunk) => { output = (output + chunk).slice(-4000); });
  let base;
  try {
    for (let i = 0; i < 100 && !base && child.exitCode === null; i += 1) {
      base = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (!base) await delay(100);
    }
    assert.ok(base, '发布包服务启动失败：' + output);
    const call = (endpoint, options = {}) => fetch(base + endpoint, {
      ...options, signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...options.headers },
    });
    assert.equal((await call('/api/health')).status, 200);
    await assertions(call);
  } finally {
    if (child.exitCode === null && child.connected) child.send('stop');
    const hardStop = setTimeout(() => child.kill(), 4000).unref();
    try {
      const [code] = await exited;
      assert.equal(code, 0, '服务退出异常：' + output);
    } finally {
      clearTimeout(hardStop);
    }
  }
}

async function verifyWeb(call) {
  const page = await call('/');
  assert.equal(page.status, 200);
  const html = await page.text();
  const bundle = html.match(/src="([^"]+\.js)"/)?.[1];
  assert.ok(bundle, 'Web 入口应引用 Expo 脚本');
  const script = await call('/' + bundle.replace(/^\.?\//, ''));
  assert.equal(script.status, 200);
  assert.ok((await script.arrayBuffer()).byteLength > 0);
}

const uploadId = '03221a24-c2c3-4a3b-90f7-bc32de9dc93b';
const mailId = 'legacy__inbox__1';
const draftId = 'legacy-draft';
const attachment = { uploadId, storedName: 'draft-note.txt', filename: 'draft-note.txt', contentType: 'text/plain', size: 18 };

function seedOldData(serverDir, state) {
  const code = [
    "const fs=require('node:fs'), path=require('node:path');",
    "const {db,closeDb}=require('./dist/db');",
    "const {accounts,folders,messages,attachments,drafts}=require('./dist/db/schema');",
    "const {encryptSecret}=require('./dist/crypto');",
    "const data=process.env.DATA_DIR;",
    "db.insert(accounts).values({id:'legacy',name:'Legacy fixture',username:'legacy@example.test',host:'127.0.0.1',port:1,secure:false,passwordEnc:encryptSecret(" + JSON.stringify(secret) + "),status:'error',lastError:'认证失败',lastSyncAt:1700000000000,createdAt:1}).run();",
    "db.insert(folders).values({id:'inbox',accountId:'legacy',path:'INBOX',name:'旧版收件箱'}).run();",
    "db.insert(messages).values({id:" + JSON.stringify(mailId) + ",accountId:'legacy',folderId:'inbox',uid:1,subject:'Legacy release fixture',bodyText:'restoreproof historical body',hasAttachments:true,date:1700000000000,fetchedAt:1700000000000}).run();",
    "const rel='legacy__inbox__1/old-note.txt';",
    "fs.mkdirSync(path.join(data,'attachments',path.dirname(rel)),{recursive:true});",
    "fs.writeFileSync(path.join(data,'attachments',rel),'legacy attachment');",
    "db.insert(attachments).values({id:'old-att',messageId:'legacy__inbox__1',filename:'old-note.txt',contentType:'text/plain',size:17,path:rel}).run();",
    "const draftRef=" + JSON.stringify(attachment) + ";",
    "const spool=path.join(data,'outbox',draftRef.uploadId); fs.mkdirSync(spool,{recursive:true});",
    "fs.writeFileSync(path.join(spool,draftRef.storedName),'draft staged bytes');",
    "db.insert(drafts).values({id:" + JSON.stringify(draftId) + ",accountId:'legacy',toAddrs:'receiver@example.test',subject:'Legacy draft',bodyText:'old draft body',attachments:JSON.stringify([draftRef]),createdAt:1,updatedAt:1}).run();",
    "closeDb();",
  ].join('\n');
  execFileSync(process.execPath, ['--env-file=' + path.join(state, '.env'), '-e', code], { cwd: serverDir, env: serverEnv(state), stdio: 'inherit' });
}

async function json(call, endpoint, options) {
  const response = await call(endpoint, options);
  const body = await response.json();
  assert.ok(response.ok, endpoint + ' 返回 HTTP ' + response.status);
  return body;
}

async function verifyData(call, state, edit = false) {
  const detail = await json(call, '/api/messages/' + mailId);
  assert.match(detail.bodyText, /restoreproof/);
  const download = await call('/api/messages/' + mailId + '/attachments/old-att');
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'legacy attachment');
  const search = await json(call, '/api/search?q=restoreproof');
  assert.equal(search.items[0]?.id, mailId);
  const draft = await json(call, '/api/drafts/' + draftId);
  assert.equal(draft.text, 'old draft body');
  assert.deepEqual(draft.attachments, [attachment]);
  if (edit) {
    const edited = await json(call, '/api/drafts', { method: 'POST', body: JSON.stringify({ ...draft, text: 'edited on upgraded instance' }) });
    assert.equal(edited.text, 'edited on upgraded instance');
    assert.deepEqual(edited.attachments, [attachment]);
  }
  assert.equal(fs.readFileSync(path.join(state, 'data/outbox', uploadId, attachment.storedName), 'utf8'), 'draft staged bytes');
  const exported = await json(call, '/api/accounts/export', { method: 'POST', body: '{}' });
  assert.ok(exported.accounts?.some((account) => account.password === secret), '备份配置应能解密旧账号');
}

try {
  const { manifest, extracted } = verifyArchives(release);
  assert.equal(manifest.kind, 'prebuilt');
  const sibling = path.join(path.dirname(release), 'mail-assistant-src-' + manifest.version);
  if (fs.existsSync(sibling)) verifyArchives(sibling);
  const server = path.join(extracted, 'server');
  installServerDependencies(server);
  pass('发布包独立安装锁定的生产依赖');
  await runServer(server, isolatedState('fresh', ''), async (call) => {
    await verifyWeb(call);
    const localToken = fs.readFileSync(path.join(temporary, 'fresh/data/token.txt'), 'utf8').trim();
    assert.equal((await call('/api/accounts', { headers: { Authorization: 'Bearer ' + localToken } })).status, 200);
    assert.ok(fs.existsSync(path.join(temporary, 'fresh/data/secret.key')));
  });
  pass('空目录启动、生成密钥和令牌、访问 API 与 Web 静态产物');

  let legacyLockSha256 = null;
  if (legacyArg) {
    const oldServer = path.join(temporary, 'legacy-server');
    const legacySource = path.join(path.resolve(legacyArg), 'server');
    for (const file of ['dist', 'web', 'package.json', 'package-lock.json']) fs.cpSync(path.join(legacySource, file), path.join(oldServer, file), { recursive: true });
    const lockFile = path.join(oldServer, 'package-lock.json');
    legacyLockSha256 = cryptoHash(lockFile);
    if (legacyLockSha256 === cryptoHash(path.join(server, 'package-lock.json'))) {
      fs.symlinkSync(path.join(server, 'node_modules'), path.join(oldServer, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      installServerDependencies(oldServer);
    }
    const oldState = isolatedState('legacy');
    seedOldData(oldServer, oldState);
    await runServer(oldServer, oldState, (call) => verifyData(call, oldState));
    pass('旧发布包可读取模拟邮件、附件、草稿、搜索与账号');

    // 按运维文档归档整个 data，外置的密钥和 Token 在一并保存的 .env 中。
    execFileSync('tar', ['-czf', '../legacy-backup.tar.gz', 'data', '.env'], { cwd: oldState, stdio: 'inherit' });
    const archive = path.join(temporary, 'legacy-backup.tar.gz');
    const backupHash = cryptoHash(archive);
    for (const name of ['upgrade', 'rollback']) {
      fs.mkdirSync(path.join(temporary, name));
      assert.equal(cryptoHash(archive), backupHash);
      execFileSync('tar', ['-xzf', 'legacy-backup.tar.gz', '-C', name], { cwd: temporary, stdio: 'inherit' });
    }
    const upgraded = path.join(temporary, 'upgrade');
    await runServer(server, upgraded, async (call) => {
      await verifyWeb(call);
      await verifyData(call, upgraded, true);
      const states = await json(call, '/api/sync-status');
      assert.equal(states[0].lastSyncAttemptAt, 1700000000000);
      assert.equal(states[0].lastSyncAt, null);
    });
    pass('从停机备份恢复并升级旧库，验证编辑带附件草稿和解密账号');
    const rolledBack = path.join(temporary, 'rollback');
    await runServer(oldServer, rolledBack, (call) => verifyData(call, rolledBack));
    pass('用升级前原始备份和旧发布包回退到隔离实例');
  }

  const report = {
    checkedAt: new Date().toISOString(), platform: process.platform, architecture: process.arch, node: process.version,
    version: manifest.version, source: manifest.source, archives, legacyLockSha256, checks, dockerRuntimeVerified: false,
  };
  const reportFile = path.join(path.dirname(release), 'verification.json');
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
  console.log('验收记录 ' + reportFile);
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}

