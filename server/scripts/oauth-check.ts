/**
 * Outlook / Microsoft Entra OAuth2 与 Gmail / Google OAuth2 回归检查。
 * 全程使用本地 mock OAuth HTTP 服务与本地 mock IMAP/SMTP 服务器，不连外网。
 *
 * 用法：tsx scripts/oauth-check.ts
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-oauth-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');
process.env.APP_TOKEN = 'test-token';
process.env.SMTP_REQUIRE_TLS = '0';

let passed = 0;
async function ok(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${(err as Error).message}`);
    process.exitCode = 1;
  }
}

function startMockOAuthServer() {
  let pollStep = 0;
  let refreshCount = 0;
  let googleRefreshCount = 0;
  let refreshMode: 'ok' | 'invalid_grant' | 'server_error' = 'ok';
  let googleRefreshMode: 'ok' | 'invalid_grant' = 'ok';
  const googleTokenRequests: Record<string, string>[] = [];
  const server = http.createServer((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    let raw = '';
    req.on('data', (c: Buffer) => { raw += c.toString('utf8'); });
    req.on('end', () => {
      const params = new URLSearchParams(raw);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/google/token') {
        const obj = Object.fromEntries(params.entries());
        googleTokenRequests.push(obj);
        const grant = params.get('grant_type');
        if (grant === 'authorization_code') {
          if (!params.get('code_verifier') || !params.get('code')) {
            res.writeHead(400).end(JSON.stringify({ error: 'invalid_request', error_description: 'missing code or verifier' }));
            return;
          }
          const isReauth = params.get('code') === 'google-reauth-code';
          res.writeHead(200).end(
            JSON.stringify({
              access_token: isReauth ? 'gtok-reauth-999' : 'gtok-initial-abc',
              refresh_token: isReauth ? 'gref-reauth-999' : 'gref-initial-abc',
              expires_in: 3600,
              scope: 'https://mail.google.com/',
            }),
          );
          return;
        }
        if (grant === 'refresh_token') {
          googleRefreshCount += 1;
          if (googleRefreshMode === 'invalid_grant') {
            res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }));
            return;
          }
          setTimeout(() => {
            res.writeHead(200).end(
              JSON.stringify({
                access_token: `gtok-refreshed-${googleRefreshCount}`,
                expires_in: 3600,
              }),
            );
          }, 80);
          return;
        }
      }
      if (req.url?.endsWith('/devicecode')) {
        pollStep = 0;
        res.writeHead(200).end(
          JSON.stringify({
            device_code: 'dev-code-123',
            user_code: 'ABCD-1234',
            verification_uri: 'https://microsoft.com/devicelogin',
            expires_in: 900,
            interval: 1,
            message: 'Open verification_uri and enter ABCD-1234',
          }),
        );
        return;
      }
      if (req.url?.endsWith('/token')) {
        const grant = params.get('grant_type');
        if (grant === 'urn:ietf:params:oauth:grant-type:device_code') {
          pollStep += 1;
          if (pollStep === 1) {
            res.writeHead(400).end(JSON.stringify({ error: 'authorization_pending' }));
            return;
          }
          res.writeHead(200).end(
            JSON.stringify({
              access_token: 'tok-initial-xyz',
              refresh_token: 'ref-initial-xyz',
              expires_in: 3600,
              scope: 'offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send',
            }),
          );
          return;
        }
        if (grant === 'refresh_token') {
          refreshCount += 1;
          if (refreshMode === 'invalid_grant') {
            res.writeHead(400).end(JSON.stringify({ error: 'invalid_grant', error_description: 'Token revoked' }));
            return;
          }
          if (refreshMode === 'server_error') {
            res.writeHead(503).end(JSON.stringify({ error: 'temporarily_unavailable' }));
            return;
          }
          setTimeout(() => {
            res.writeHead(200).end(
              JSON.stringify({
                access_token: `tok-refreshed-${refreshCount}`,
                refresh_token: `ref-rotated-${refreshCount}`,
                expires_in: 3600,
              }),
            );
          }, 80);
          return;
        }
      }
      res.writeHead(404).end('{}');
    });
  });
  return new Promise<{
    baseUrl: string;
    getRefreshCount: () => number;
    getGoogleRefreshCount: () => number;
    googleTokenRequests: Record<string, string>[];
    setRefreshMode: (m: 'ok' | 'invalid_grant' | 'server_error') => void;
    setGoogleRefreshMode: (m: 'ok' | 'invalid_grant') => void;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as import('node:net').AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        getRefreshCount: () => refreshCount,
        getGoogleRefreshCount: () => googleRefreshCount,
        googleTokenRequests,
        setRefreshMode: (m) => { refreshMode = m; },
        setGoogleRefreshMode: (m) => { googleRefreshMode = m; },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function startFakeXoauthImap() {
  const seenAuths: string[] = [];
  const server = net.createServer((sock: import('node:net').Socket) => {
    sock.write('* OK Fake XOAUTH2 IMAP ready\r\n');
    let buf = '';
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const m = /^(\S+)\s+(.+)$/.exec(line);
        if (!m) continue;
        const [, tag, rest] = m;
        const up = rest.toUpperCase();
        if (up.startsWith('CAPABILITY')) {
          sock.write('* CAPABILITY IMAP4rev1 AUTH=XOAUTH2\r\n');
          sock.write(`${tag} OK CAPABILITY completed\r\n`);
        } else if (up.startsWith('AUTHENTICATE XOAUTH2')) {
          const b64 = rest.split(/\s+/)[2] || '';
          seenAuths.push(Buffer.from(b64, 'base64').toString('utf8'));
          sock.write(`${tag} OK AUTHENTICATE completed\r\n`);
        } else if (up.startsWith('LIST')) {
          sock.write('* LIST (\\HasNoChildren \\Inbox) "/" "INBOX"\r\n');
          sock.write(`${tag} OK LIST completed\r\n`);
        } else if (up.startsWith('LOGOUT')) {
          sock.write('* BYE Bye\r\n');
          sock.write(`${tag} OK LOGOUT completed\r\n`);
          sock.end();
        } else {
          sock.write(`${tag} OK completed\r\n`);
        }
      }
    });
  });
  return new Promise<{ port: number; seenAuths: string[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as import('node:net').AddressInfo;
      resolve({ port: addr.port, seenAuths, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

function startFakeXoauthSmtp() {
  const seenAuths: string[] = [];
  const server = net.createServer((sock: import('node:net').Socket) => {
    sock.write('220 fake-smtp ESMTP\r\n');
    let buf = '';
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const up = line.toUpperCase();
        if (up.startsWith('EHLO') || up.startsWith('HELO')) {
          sock.write('250-fake-smtp\r\n250 AUTH XOAUTH2\r\n');
        } else if (up.startsWith('AUTH XOAUTH2')) {
          const b64 = line.split(/\s+/)[2] || '';
          seenAuths.push(Buffer.from(b64, 'base64').toString('utf8'));
          sock.write('235 2.7.0 Authentication successful\r\n');
        } else if (up.startsWith('QUIT')) {
          sock.write('221 Bye\r\n');
          sock.end();
        } else {
          sock.write('250 OK\r\n');
        }
      }
    });
  });
  return new Promise<{ port: number; seenAuths: string[]; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as import('node:net').AddressInfo;
      resolve({ port: addr.port, seenAuths, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

(async () => {
  const oauthSrv = await startMockOAuthServer();
  const imapSrv = await startFakeXoauthImap();
  const smtpSrv = await startFakeXoauthSmtp();
  process.env.OAUTH_MICROSOFT_BASE_URL = oauthSrv.baseUrl;
  process.env.OAUTH_GOOGLE_TOKEN_URL = `${oauthSrv.baseUrl}/google/token`;

  const { Hono } = require('hono');
  const { db, closeDb } = require('../src/db/index');
  const { accounts } = require('../src/db/schema');
  const { api, handleGoogleOAuthCallback } = require('../src/api/routes');
  const { ensureGoogleAccessToken, ensureMicrosoftAccessToken } = require('../src/mail/oauth');
  const { SyncManager } = require('../src/sync/engine');
  const { eq } = require('drizzle-orm');

  const publicApp = new Hono();
  publicApp.get('/api/oauth/google/callback', handleGoogleOAuthCallback);

  async function call(method: string, route: string, body?: unknown) {
    const res = await api.request(route, {
      method,
      headers: {
        Authorization: 'Bearer test-token',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  }

  let accountId = '';

  await ok('设备码完整流程：start -> pending -> authorized -> XOAUTH2 IMAP 验通入库，响应不含令牌密文', async () => {
    const start = await call('POST', '/oauth/microsoft/start', {
      clientId: '11111111-2222-3333-4444-555555555555',
      tenant: 'consumers',
      username: 'alice@outlook.com',
      name: 'Outlook 测试',
      host: '127.0.0.1',
      port: imapSrv.port,
      secure: false,
      acceptInvalidTls: true,
      smtpHost: '127.0.0.1',
      smtpPort: smtpSrv.port,
      smtpSecure: false,
    });
    assert.equal(start.status, 200);
    assert.equal(start.json.userCode, 'ABCD-1234');

    const p1 = await call('GET', `/oauth/microsoft/poll/${start.json.flowId}`);
    assert.equal(p1.status, 200);
    assert.equal(p1.json.status, 'pending');

    const p2 = await call('GET', `/oauth/microsoft/poll/${start.json.flowId}`);
    assert.equal(p2.status, 201);
    assert.equal(p2.json.status, 'authorized');
    assert.equal(p2.json.account.authType, 'oauth_microsoft');
    assert.equal(p2.json.account.hasRefreshToken, true);
    assert.equal('oauthAccessTokenEnc' in p2.json.account, false, '响应不得泄露令牌密文');
    assert.equal('oauthRefreshTokenEnc' in p2.json.account, false, '响应不得泄露刷新令牌密文');
    accountId = p2.json.account.id;

    assert.ok(imapSrv.seenAuths.some((a) => a.includes('user=alice@outlook.com') && a.includes('Bearer tok-initial-xyz')));
  });

  await ok('SMTP 测试自动走 XOAUTH2 认证成功', async () => {
    const r = await call('POST', `/accounts/${accountId}/smtp-test`, {});
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    assert.ok(smtpSrv.seenAuths.some((a) => a.includes('user=alice@outlook.com') && a.includes('Bearer tok-initial-xyz')));
  });

  await ok('并发刷新走单飞锁：同时触发 5 次只向微软发 1 次 refresh 请求并轮换落库', async () => {
    // 强行将过期时间设为已过期
    db.update(accounts).set({ oauthExpiresAt: Date.now() - 10_000 }).where(eq(accounts.id, accountId)).run();
    const row = db.select().from(accounts).where(eq(accounts.id, accountId)).get();
    const tokens = await Promise.all([
      ensureMicrosoftAccessToken(row),
      ensureMicrosoftAccessToken(row),
      ensureMicrosoftAccessToken(row),
      ensureMicrosoftAccessToken(row),
      ensureMicrosoftAccessToken(row),
    ]);
    assert.equal(oauthSrv.getRefreshCount(), 1, '5 次并发刷新应合并成 1 次请求');
    assert.ok(tokens.every((t) => t === 'tok-refreshed-1'));
  });

  await ok('invalid_grant 标记为 auth 错误并暂停自动重试（不陷入死循环）', async () => {
    oauthSrv.setRefreshMode('invalid_grant');
    db.update(accounts).set({ oauthExpiresAt: Date.now() - 10_000 }).where(eq(accounts.id, accountId)).run();
    const mgr = new SyncManager();
    const res = await mgr.syncAccount(accountId);
    assert.equal(res.ok, false);
    const row = db.select().from(accounts).where(eq(accounts.id, accountId)).get();
    assert.equal(row.status, 'error');
    assert.equal(row.syncErrorKind, 'auth');
    assert.equal(row.nextSyncAt, null, '认证失效必须暂停自动重试');
    assert.match(row.lastError, /重新授权/);
    mgr.stopAll();
  });

  await ok('OAuth 账号导出与导入保留 authType / Client ID / refreshToken 且不报密码告警', async () => {
    const exp = await call('POST', '/accounts/export', { passphrase: 'secret' });
    assert.equal(exp.status, 200);
    assert.equal(exp.json.warnings, undefined);

    db.delete(accounts).where(eq(accounts.id, accountId)).run();
    const imp = await call('POST', '/accounts/import', { data: exp.json, passphrase: 'secret' });
    assert.equal(imp.status, 200);
    assert.equal(imp.json.added.length, 1);
    assert.equal(imp.json.failed.length, 0);
    assert.equal(imp.json.accounts[0].authType, 'oauth_microsoft');
    assert.equal(imp.json.accounts[0].hasRefreshToken, true);
  });

  // ---------------- Gmail / Google OAuth2 ----------------

  let gmailAccountId = '';

  await ok('Gmail OAuth2 自动回调流：start(PKCE) -> public callback -> XOAUTH2 IMAP 验通入库 -> poll 拿到脱敏账号', async () => {
    const start = await call('POST', '/oauth/google/start', {
      clientId: '1234567890-test.apps.googleusercontent.com',
      clientSecret: 'GOCSPX-test-secret-001',
      redirectUri: 'http://localhost:3000/api/oauth/google/callback',
      username: 'bob@gmail.com',
      name: 'Gmail 测试',
      host: '127.0.0.1',
      port: imapSrv.port,
      secure: false,
      acceptInvalidTls: true,
      smtpHost: '127.0.0.1',
      smtpPort: smtpSrv.port,
      smtpSecure: false,
    });
    assert.equal(start.status, 200);
    const authUrl = new URL(start.json.authUrl);
    assert.equal(authUrl.searchParams.get('scope'), 'https://mail.google.com/');
    assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(authUrl.searchParams.get('access_type'), 'offline');
    assert.ok(authUrl.searchParams.get('code_challenge'));

    const p0 = await call('GET', `/oauth/google/poll/${start.json.flowId}`);
    assert.equal(p0.status, 200);
    assert.equal(p0.json.status, 'pending');

    // 模拟浏览器完成 Google 授权并跳转到无需 Bearer Token 的公开回调页
    const cbRes = await publicApp.request(
      `/api/oauth/google/callback?state=${encodeURIComponent(start.json.state)}&code=google-auth-code-001`,
    );
    assert.equal(cbRes.status, 200);
    const html = await cbRes.text();
    assert.match(html, /Gmail 授权成功/);

    const p1 = await call('GET', `/oauth/google/poll/${start.json.flowId}`);
    assert.equal(p1.status, 200);
    assert.equal(p1.json.status, 'authorized');
    assert.equal(p1.json.account.authType, 'oauth_google');
    assert.equal(p1.json.account.hasRefreshToken, true);
    assert.equal(p1.json.account.hasOAuthClientSecret, true);
    assert.equal('oauthClientSecretEnc' in p1.json.account, false, '响应不得泄露 Client Secret 密文');
    assert.equal('oauthAccessTokenEnc' in p1.json.account, false);
    assert.equal('oauthRefreshTokenEnc' in p1.json.account, false);
    gmailAccountId = p1.json.account.id;

    assert.ok(imapSrv.seenAuths.some((a) => a.includes('user=bob@gmail.com') && a.includes('Bearer gtok-initial-abc')));
    assert.equal(oauthSrv.googleTokenRequests[0]?.client_secret, 'GOCSPX-test-secret-001');
  });

  await ok('Gmail SMTP 测试自动走 XOAUTH2 认证成功', async () => {
    const r = await call('POST', `/accounts/${gmailAccountId}/smtp-test`, {});
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    assert.ok(smtpSrv.seenAuths.some((a) => a.includes('user=bob@gmail.com') && a.includes('Bearer gtok-initial-abc')));
  });

  await ok('Gmail 并发刷新走单飞锁且自动携带加密保存的 client_secret', async () => {
    db.update(accounts).set({ oauthExpiresAt: Date.now() - 10_000 }).where(eq(accounts.id, gmailAccountId)).run();
    const row = db.select().from(accounts).where(eq(accounts.id, gmailAccountId)).get();
    const tokens = await Promise.all([
      ensureGoogleAccessToken(row),
      ensureGoogleAccessToken(row),
      ensureGoogleAccessToken(row),
      ensureGoogleAccessToken(row),
      ensureGoogleAccessToken(row),
    ]);
    assert.equal(oauthSrv.getGoogleRefreshCount(), 1, '5 次并发刷新应合并为 1 次');
    assert.ok(tokens.every((t) => t === 'gtok-refreshed-1'));
    const lastReq = oauthSrv.googleTokenRequests[oauthSrv.googleTokenRequests.length - 1];
    assert.equal(lastReq.grant_type, 'refresh_token');
    assert.equal(lastReq.client_secret, 'GOCSPX-test-secret-001');
  });

  await ok('Gmail invalid_grant 标记为 auth 错误并暂停自动重试', async () => {
    oauthSrv.setGoogleRefreshMode('invalid_grant');
    db.update(accounts).set({ oauthExpiresAt: Date.now() - 10_000 }).where(eq(accounts.id, gmailAccountId)).run();
    const mgr = new SyncManager();
    const res = await mgr.syncAccount(gmailAccountId);
    assert.equal(res.ok, false);
    const row = db.select().from(accounts).where(eq(accounts.id, gmailAccountId)).get();
    assert.equal(row.status, 'error');
    assert.equal(row.syncErrorKind, 'auth');
    assert.equal(row.nextSyncAt, null);
    assert.match(row.lastError, /重新授权/);
    mgr.stopAll();
    oauthSrv.setGoogleRefreshMode('ok');
  });

  await ok('Gmail 手动粘贴完整回调 URL 完成重新授权（复用已保存 client_secret）', async () => {
    const start = await call('POST', '/oauth/google/start', {
      accountId: gmailAccountId,
      redirectUri: 'http://127.0.0.1/cb',
    });
    assert.equal(start.status, 200);
    const pasted = `http://127.0.0.1/cb?state=${encodeURIComponent(start.json.state)}&code=google-reauth-code&scope=https://mail.google.com/`;
    const ex = await call('POST', '/oauth/google/exchange', {
      flowId: start.json.flowId,
      callbackUrl: pasted,
    });
    assert.equal(ex.status, 200);
    assert.equal(ex.json.status, 'authorized');
    assert.equal(ex.json.account.id, gmailAccountId);
    assert.equal(ex.json.account.syncErrorKind, null);
  });

  await ok('Gmail OAuth 账号导出与导入保留 clientId / clientSecret / refreshToken 并重新加密', async () => {
    const exp = await call('POST', '/accounts/export', { passphrase: 'secret', ids: [gmailAccountId] });
    assert.equal(exp.status, 200);
    assert.equal(exp.json.warnings, undefined);

    db.delete(accounts).where(eq(accounts.id, gmailAccountId)).run();
    const imp = await call('POST', '/accounts/import', { data: exp.json, passphrase: 'secret' });
    assert.equal(imp.status, 200);
    assert.equal(imp.json.added.length, 1);
    const restored = imp.json.accounts.find((a: { username: string }) => a.username === 'bob@gmail.com');
    assert.ok(restored);
    assert.equal(restored.authType, 'oauth_google');
    assert.equal(restored.hasRefreshToken, true);
    assert.equal(restored.hasOAuthClientSecret, true);
  });

  await oauthSrv.close();
  await imapSrv.close();
  await smtpSrv.close();
  console.log(`\n全部通过（${passed} 项）✔`);
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
})();
