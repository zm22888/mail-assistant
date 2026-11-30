/**
 * 冒烟测试（自包含）。
 *
 * 默认行为：用临时 DATA_DIR 与随机端口自行拉起一份服务，跑完断言后关掉并清理，
 * 因此不会碰真实数据目录，也可以在已有真实邮件的库上直接跑。
 *
 * 想测一个已经在跑的服务时，显式指定 BASE_URL（此时不再自行启动）：
 *   BASE_URL=http://127.0.0.1:3000 APP_TOKEN=xxx npm run smoke
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..');

const externalBase = process.env.BASE_URL;
let BASE = externalBase || '';
let TOKEN = process.env.APP_TOKEN || '';
let child = null;
let tmpData = null;

function cleanup() {
  if (child && !child.killed) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* 已退出 */
    }
  }
  if (tmpData) {
    try {
      fs.rmSync(tmpData, { recursive: true, force: true });
    } catch {
      /* 文件占用等情况忽略 */
    }
  }
}
process.on('exit', cleanup);

async function waitForHealth(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url + '/api/health');
      if (res.ok) return true;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function startServer() {
  tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-smoke-'));
  const port = 3800 + Math.floor(Math.random() * 150);
  BASE = `http://127.0.0.1:${port}`;

  const tsxCli = path.join(serverDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!fs.existsSync(tsxCli)) {
    throw new Error(`找不到 tsx（${tsxCli}），请先在 server 目录执行 npm install`);
  }

  child = spawn(process.execPath, [tsxCli, 'src/index.ts'], {
    cwd: serverDir,
    env: {
      ...process.env,
      DATA_DIR: tmpData,
      PORT: String(port),
      // 指到不存在的目录，避免把真实 Web 产物卷进这次测试
      WEB_DIR: path.join(tmpData, 'no-web'),
      SYNC_INTERVAL_MIN: '60',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += String(d);
  });

  const ok = await waitForHealth(BASE);
  if (!ok) {
    throw new Error(`服务启动超时\n${stderr.slice(-800)}`);
  }

  const tokenFile = path.join(tmpData, 'token.txt');
  if (!TOKEN) {
    TOKEN = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : '';
  }
  if (!TOKEN) throw new Error('未取到自动生成的 Token');
}

let failed = 0;
function check(name, cond, extra = '') {
  const ok = !!cond;
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  -> ${extra}` : ''}`);
}

async function req(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* 非 JSON 响应 */
  }
  return { status: res.status, json };
}

if (!externalBase) {
  console.log('启动临时测试实例（临时数据目录，不触碰真实数据）…');
  await startServer();
} else if (!TOKEN) {
  const tokenFile = path.join(serverDir, 'data', 'token.txt');
  TOKEN = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : '';
}
console.log(`目标服务: ${BASE}\n`);

const health = await req('GET', '/api/health');
check('GET /api/health', health.status === 200 && health.json?.ok === true, JSON.stringify(health.json));

const noAuth = await fetch(BASE + '/api/accounts');
check('无 Token 访问被拒绝(401)', noAuth.status === 401);

const badAuth = await fetch(BASE + '/api/accounts', { headers: { Authorization: 'Bearer wrong-token' } });
check('错误 Token 访问被拒绝(401)', badAuth.status === 401);

const accounts0 = await req('GET', '/api/accounts');
check('GET /api/accounts 返回空列表', accounts0.status === 200 && Array.isArray(accounts0.json) && accounts0.json.length === 0);

const connTest = await req('POST', '/api/accounts/test', {
  host: '127.0.0.1',
  port: 1,
  secure: false,
  username: 'test@example.com',
  password: 'not-a-real-password',
});
check(
  'POST /api/accounts/test 连接失败返回 ok:false（而非 500）',
  connTest.status === 200 && connTest.json?.ok === false,
  (connTest.json?.error || '').slice(0, 80),
);

const createBad = await req('POST', '/api/accounts', {
  name: '坏账号',
  host: '127.0.0.1',
  port: 1,
  secure: false,
  username: 'test@example.com',
  password: 'not-a-real-password',
});
const accounts1 = await req('GET', '/api/accounts');
check(
  'POST /api/accounts 凭据无效时不入库',
  createBad.status === 400 && accounts1.json.length === 0,
  (createBad.json?.error || '').slice(0, 80),
);

const popProbe = await req('POST', '/api/accounts/test', {
  protocol: 'pop3',
  host: '127.0.0.1',
  port: 1,
  secure: false,
  username: 'u',
  password: 'p',
});
check('POP3 连接测试失败时保留协议标识', popProbe.status === 200 && popProbe.json?.ok === false && popProbe.json?.protocol === 'pop3');

const msgs = await req('GET', '/api/messages');
check('GET /api/messages 空库返回空列表', msgs.status === 200 && msgs.json?.total === 0 && msgs.json.items.length === 0);

const patchMissing = await req('PATCH', '/api/messages/nope__nope__1', { seen: true });
check('PATCH 不存在的邮件返回 404', patchMissing.status === 404);

const folders = await req('GET', '/api/folders');
check('GET /api/folders 空库返回空列表', folders.status === 200 && Array.isArray(folders.json) && folders.json.length === 0);

const stats = await req('GET', '/api/stats');
check(
  'GET /api/stats',
  stats.status === 200 && stats.json?.accounts === 0 && stats.json?.messages === 0,
  JSON.stringify(stats.json),
);

const deleteMissing = await req('DELETE', '/api/accounts/not-exist');
check('DELETE 不存在的账号返回 404', deleteMissing.status === 404);

console.log(failed === 0 ? '\n全部通过 ✔' : `\n${failed} 项失败 ✘`);
cleanup();
process.exitCode = failed === 0 ? 0 : 1;
