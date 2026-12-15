#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'server/package.json'), 'utf8')).version;
assert.match(version, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
const args = process.argv.slice(2);
const mode = args[0] && !args[0].startsWith('--') ? args.shift() : 'prebuilt';
assert.ok(['prebuilt', 'source', 'src', 'all'].includes(mode), '用法：build-release.mjs [prebuilt|src|all] [--out 目录]');
assert.ok(args.length === 0 || (args.length === 2 && args[0] === '--out' && args[1]), '请使用 --out 指定输出目录');
const releaseDir = path.resolve(args[1] ?? path.join(root, 'release'));
const kinds = mode === 'all' ? ['nas', 'src'] : [mode === 'prebuilt' ? 'nas' : 'src'];

const sourcePaths = [
  '.dockerignore', '.env.example', '.nvmrc', 'Dockerfile', 'README.md', 'docker-compose.yml',
  'server/package.json', 'server/package-lock.json', 'server/tsconfig.json', 'server/src',
  ...['smoke-test.mjs', 'regression-check.ts', 'sync-reconcile-check.ts', 'fts-check.ts', 'pop3-check.ts', 'smtp-check.ts',
    'folders-batch-check.ts', 'archive-check.ts', 'notify-check.ts', 'briefing-check.ts', 'oauth-check.ts', 'transfer-check.ts', 'signature-check.ts', 'pagination-check.ts', 'reindex.ts', 'smtp-diag.cjs']
    .map((file) => 'server/scripts/' + file),
  ...['AGENTS.md', 'App.tsx', 'LICENSE', 'app.json', 'eas.json', 'index.ts', 'package.json', 'package-lock.json', 'tsconfig.json', 'assets', 'src']
    .map((file) => 'app/' + file),
];
const templates = ['.dockerignore', '.env.example', 'Dockerfile', 'docker-compose.yml', 'DEPLOY.md'];
const textExtensions = new Set(['.json', '.yml', '.yaml', '.md', '.js', '.ts', '.tsx', '.mjs', '.html', '.css', '.example', '.txt', '.map', '.cjs']);
const privateFile = /^(?:\.env(?:\.|$)|mail\.db(?:-|$)|token\.txt$|secret\.key$)/i;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function filesIn(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...filesIn(file));
    else if (entry.isFile()) files.push(file);
    else throw new Error('发布目录包含非常规文件：' + file);
  }
  return files;
}

function inventory(dir) {
  return Object.fromEntries(filesIn(dir).map((file) => [
    path.relative(dir, file).split(path.sep).join('/'),
    sha256(fs.readFileSync(file)),
  ]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function copy(source, destination) {
  const info = fs.lstatSync(source);
  const name = path.basename(source);
  if (privateFile.test(name) && name !== '.env.example') throw new Error('拒绝打包私有文件：' + source);
  if (info.isDirectory()) {
    if (['node_modules', 'data', 'outbox', '.git'].includes(name)) throw new Error('拒绝打包本地目录：' + source);
    fs.mkdirSync(destination, { recursive: true });
    for (const entry of fs.readdirSync(source)) copy(path.join(source, entry), path.join(destination, entry));
  } else if (info.isFile()) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (textExtensions.has(path.extname(name)) || ['Dockerfile', '.dockerignore', '.nvmrc'].includes(name)) {
      fs.writeFileSync(destination, fs.readFileSync(source, 'utf8').replace(/\r\n/g, '\n'));
    } else {
      fs.copyFileSync(source, destination);
    }
  } else {
    throw new Error('拒绝打包符号链接或非常规文件：' + source);
  }
}

function git(...args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function runNode(cwd, entry, args = [], env = process.env) {
  const filename = path.join(cwd, entry);
  assert.ok(fs.existsSync(filename), '缺少本地依赖，请先执行 npm ci：' + cwd);
  execFileSync(process.execPath, [filename, ...args], { cwd, env, stdio: 'inherit' });
}

function buildFresh(destination) {
  const server = path.join(root, 'server');
  const app = path.join(root, 'app');
  runNode(server, 'node_modules/typescript/bin/tsc', ['-p', 'tsconfig.json', '--outDir', path.join(destination, 'dist')]);
  runNode(app, 'node_modules/typescript/bin/tsc', ['--noEmit']);
  runNode(app, 'node_modules/expo/bin/cli', ['export', '--platform', 'web', '--output-dir', path.join(destination, 'web')], {
    ...process.env, CI: '1', EXPO_NO_DOTENV: '1',
  });
  assert.ok(fs.existsSync(path.join(destination, 'dist/index.js')), '未生成后端入口');
  assert.ok(fs.existsSync(path.join(destination, 'web/index.html')), '未生成 Web 入口');
}

function pack(staging, name) {
  const tarName = name + '.tar.gz';
  const zipName = name + '.zip';
  execFileSync('tar', ['-czf', tarName, name], { cwd: staging, stdio: 'inherit' });
  const script = 'import shutil,sys; shutil.make_archive(sys.argv[1], "zip", root_dir=".", base_dir=sys.argv[1])';
  const archiveTools = process.platform === 'win32' ? [['python'], ['py', '-3']] : [['python3'], ['python']];
  for (const [python, ...flags] of archiveTools) {
    try {
      execFileSync(python, [...flags, '-c', script, name], { cwd: staging, stdio: 'inherit' });
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' && error.status !== 9009) throw error;
    }
  }
  assert.ok(fs.existsSync(path.join(staging, zipName)), '生成 ZIP 需要 Python 3');
  const shaName = name + '.sha256';
  fs.writeFileSync(path.join(staging, shaName), [tarName, zipName].map((file) =>
    sha256(fs.readFileSync(path.join(staging, file))) + '  ' + file + '\n').join(''));
  return [name, tarName, zipName, shaName];
}

fs.mkdirSync(releaseDir, { recursive: true });
const names = kinds.map((kind) => 'mail-assistant-' + kind + '-' + version);
for (const name of names) {
  for (const suffix of ['', '.tar.gz', '.zip', '.sha256']) {
    assert.ok(!fs.existsSync(path.join(releaseDir, name + suffix)), '发布文件已存在，请用 --out 选择新目录：' + name + suffix);
  }
}

const staging = fs.mkdtempSync(path.join(releaseDir, '.build-'));
try {
  const snapshot = path.join(staging, '_source');
  function captureSource(destination) {
    for (const rel of sourcePaths) copy(path.join(root, rel), path.join(destination, rel));
    for (const rel of [...templates, 'build-release.mjs', 'verify-release.mjs']) {
      copy(path.join(here, rel), path.join(destination, 'deploy/nas', rel));
    }
  }
  captureSource(snapshot);
  const inputs = inventory(snapshot);
  const gitStatus = git('status', '--porcelain');
  const source = { gitCommit: git('rev-parse', '--verify', 'HEAD'), dirty: gitStatus === null ? null : Boolean(gitStatus),
    snapshotSha256: sha256(JSON.stringify(inputs)) };
  const pending = [];
  for (const [i, kind] of kinds.entries()) {
    const name = names[i];
    const out = path.join(staging, name);
    fs.mkdirSync(out);
    if (kind === 'nas') {
      for (const filename of templates) copy(path.join(snapshot, 'deploy/nas', filename), path.join(out, filename));
      for (const rel of ['package.json', 'package-lock.json', 'scripts/smtp-diag.cjs']) {
        copy(path.join(snapshot, 'server', rel), path.join(out, 'server', rel));
      }
      buildFresh(path.join(out, 'server'));
      const afterBuild = path.join(staging, '_after-build');
      captureSource(afterBuild);
      assert.deepEqual(inventory(afterBuild), inputs, '构建期间源码发生变化，请重新构建');
    } else {
      for (const rel of ['.dockerignore', '.env.example', '.nvmrc', 'Dockerfile', 'README.md', 'docker-compose.yml', 'server', 'app', 'deploy/nas']) {
        copy(path.join(snapshot, rel), path.join(out, rel));
      }
      copy(path.join(snapshot, 'deploy/nas/DEPLOY.md'), path.join(out, 'DEPLOY.md'));
    }
    const manifest = {
      schemaVersion: 1, version, kind: kind === 'nas' ? 'prebuilt' : 'source', builtAt: new Date().toISOString(),
      source, builder: { node: process.version, platform: process.platform, architecture: process.arch },
      targets: ['linux/amd64', 'linux/arm64'],
      buildChecks: kind === 'nas' ? ['server-compile', 'app-typecheck', 'web-export'] : [],
      files: inventory(out),
    };
    fs.writeFileSync(path.join(out, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    pending.push(...pack(staging, name));
  }
  for (const file of pending) {
    const target = path.join(releaseDir, file);
    assert.ok(!fs.existsSync(target), '输出目录出现了同名文件：' + target);
    fs.renameSync(path.join(staging, file), target);
    console.log('生成 ' + target);
  }
} finally {
  // staging 始终来自上面的 mkdtemp，是本次构建独占的目录。
  fs.rmSync(staging, { recursive: true, force: true });
}

