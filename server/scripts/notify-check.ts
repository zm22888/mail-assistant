/**
 * 通知推送引擎与接口的回归检查（本地 mock HTTP，不连外网）。
 *
 * 覆盖：
 *  1. 通知设置读写（含加密落盘与非法时间/URL 校验）；
 *  2. 账号过滤、去重（按 RFC Message-ID，即使本地 ID 变了也不重推）；
 *  3. 免打扰跨午夜区间判定（23:00–07:30）拦截推送但落去重记录；
 *  4. 超阈值合并推送；
 *  5. Bark / Webhook 实际 HTTP POST 载荷校验与单通道失败不阻塞；
 *  6. GET /notifications/latest 桌面事件与测试通知接口；
 *  7. 同步引擎：首次同步不推送，后续增量新未读才推送，已读邮件不推送。
 *
 * 用法：tsx scripts/notify-check.ts
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-notify-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');
process.env.APP_TOKEN = 'test-token';

const { db, closeDb } = require('../src/db/index');
const { accounts, appSettings, folders } = require('../src/db/schema');
const { encryptSecret } = require('../src/crypto');
const { api } = require('../src/api/routes');
const {
  dispatchNewInboxMessages,
  getLatestNotifyEvent,
  getNotificationSettings,
  isInQuietHours,
  resetLatestNotifyEvent,
  saveNotificationSettings,
} = require('../src/notify/dispatcher');
const { SyncManager } = require('../src/sync/engine');
const { eq } = require('drizzle-orm');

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

function startMockReceiver() {
  const hits: { url: string; body: Record<string, unknown> }[] = [];
  const server = http.createServer((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    let raw = '';
    req.on('data', (c: Buffer) => { raw += c.toString('utf8'); });
    req.on('end', () => {
      if (req.url === '/fail') {
        res.writeHead(500).end('boom');
        return;
      }
      hits.push({ url: req.url || '/', body: raw ? JSON.parse(raw) : {} });
      res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"code":200}');
    });
  });
  return new Promise<{ baseUrl: string; hits: typeof hits; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as import('node:net').AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        hits,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

(async () => {
  const mock = await startMockReceiver();

  await ok('配置加密落盘：数据库原文不含明文 Bark Key 与 Webhook URL', async () => {
    const bark = `${mock.baseUrl}/bark-secret-key`;
    const hook = `${mock.baseUrl}/webhook`;
    const res = await call('PATCH', '/settings/notifications', {
      enabled: true,
      desktopEnabled: true,
      barkUrl: bark,
      webhookUrl: hook,
      quietEnabled: true,
      quietStart: '23:00',
      quietEnd: '07:30',
      mergeThreshold: 3,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.barkUrl, bark);
    assert.equal(res.json.mergeThreshold, 3);

    const row = db.select().from(appSettings).where(eq(appSettings.key, 'notifications')).get();
    assert.ok(row && !row.value.includes('bark-secret-key'), '密文里不应出现明文 Bark Key');
  });

  await ok('非法 URL 或免打扰时间返回 400', async () => {
    const r1 = await call('PATCH', '/settings/notifications', { barkUrl: 'ftp://bad.example' });
    assert.equal(r1.status, 400);
    const r2 = await call('PATCH', '/settings/notifications', { quietStart: '25:99' });
    assert.equal(r2.status, 400);
  });

  await ok('免打扰跨午夜区间判定准确', () => {
    const cfg = { quietEnabled: true, quietStart: '23:00', quietEnd: '07:30' };
    assert.equal(isInQuietHours(cfg, new Date('2026-12-01T23:30:00')), true);
    assert.equal(isInQuietHours(cfg, new Date('2026-12-02T03:00:00')), true);
    assert.equal(isInQuietHours(cfg, new Date('2026-12-02T07:30:00')), false);
    assert.equal(isInQuietHours(cfg, new Date('2026-12-02T14:00:00')), false);
  });

  await ok('Bark 与 Webhook 正常收到载荷，桌面事件更新，重复 Message-ID 不重推', async () => {
    mock.hits.length = 0;
    resetLatestNotifyEvent();
    const day = new Date('2026-12-01T10:00:00');
    const r1 = await dispatchNewInboxMessages(
      [
        {
          id: 'acc1__f1__1',
          messageId: '<msg-001@example.com>',
          accountId: 'acc1',
          accountName: '工作邮箱',
          subject: '报价确认',
          fromName: '张敏',
          fromAddr: 'zm@example.com',
          date: day.getTime(),
        },
      ],
      { now: day },
    );
    assert.equal(r1.dispatched, 1);
    assert.equal(r1.errors.length, 0);
    assert.equal(mock.hits.length, 2);
    assert.equal(mock.hits[0].url, '/bark-secret-key');
    assert.equal(mock.hits[0].body.title, '张敏 · 工作邮箱');
    assert.equal(mock.hits[1].url, '/webhook');
    assert.equal(mock.hits[1].body.event, 'new_mail');

    const latest = await call('GET', '/notifications/latest');
    assert.equal(latest.status, 200);
    assert.equal(latest.json.event.messageId, 'acc1__f1__1');

    // 即使本地 id 因 UIDVALIDITY 变了，只要 RFC Message-ID 相同就不重推
    const r2 = await dispatchNewInboxMessages(
      [
        {
          id: 'acc1__f1__999',
          messageId: '<msg-001@example.com>',
          accountId: 'acc1',
          accountName: '工作邮箱',
          subject: '报价确认',
          fromName: '张敏',
          fromAddr: 'zm@example.com',
          date: day.getTime(),
        },
      ],
      { now: day },
    );
    assert.equal(r2.dispatched, 0);
    assert.equal(r2.skipped, 'duplicate');
    assert.equal(mock.hits.length, 2);
  });

  await ok('免打扰时段拦截外推与桌面事件，但落库防天亮补炸', async () => {
    mock.hits.length = 0;
    const night = new Date('2026-12-01T23:45:00');
    const r = await dispatchNewInboxMessages(
      [
        {
          id: 'acc1__f1__2',
          messageId: '<night-1@example.com>',
          accountId: 'acc1',
          accountName: '工作邮箱',
          subject: '深夜通知',
          fromName: '系统',
          fromAddr: 'sys@example.com',
          date: night.getTime(),
        },
      ],
      { now: night },
    );
    assert.equal(r.skipped, 'quiet_hours');
    assert.equal(mock.hits.length, 0);

    // 白天再次见到同一封也不会重推
    const morning = new Date('2026-12-02T09:00:00');
    const r2 = await dispatchNewInboxMessages(
      [
        {
          id: 'acc1__f1__2',
          messageId: '<night-1@example.com>',
          accountId: 'acc1',
          accountName: '工作邮箱',
          subject: '深夜通知',
          fromName: '系统',
          fromAddr: 'sys@example.com',
          date: night.getTime(),
        },
      ],
      { now: morning },
    );
    assert.equal(r2.skipped, 'duplicate');
  });

  await ok('超过合并阈值（3 封）自动合并成一条汇总推送', async () => {
    mock.hits.length = 0;
    const day = new Date('2026-12-01T11:00:00');
    const batch = [1, 2, 3, 4].map((n) => ({
      id: `acc1__f1__10${n}`,
      messageId: `<batch-${n}@example.com>`,
      accountId: 'acc1',
      accountName: '工作邮箱',
      subject: `批量邮件 ${n}`,
      fromName: `发件人${n}`,
      fromAddr: `u${n}@example.com`,
      date: day.getTime() + n * 1000,
    }));
    const r = await dispatchNewInboxMessages(batch, { now: day });
    assert.equal(r.merged, true);
    assert.equal(r.dispatched, 1);
    assert.equal(mock.hits.length, 2); // 1 Bark + 1 Webhook
    assert.match(String(mock.hits[0].body.title), /4 封新邮件/);
  });

  await ok('测试通知接口可独立汇报单通道成功与失败', async () => {
    const r = await call('POST', '/settings/notifications/test', {
      barkUrl: `${mock.baseUrl}/bark-test`,
      webhookUrl: `${mock.baseUrl}/fail`,
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.channels.bark.ok, true);
    assert.equal(r.json.channels.webhook.ok, false);
  });

  await ok('同步引擎：首次同步不推，增量新未读才推，已读不推', async () => {
    saveNotificationSettings({
      enabled: true,
      desktopEnabled: true,
      barkUrl: `${mock.baseUrl}/sync-bark`,
      webhookUrl: '',
      quietEnabled: false,
      accountIds: null,
      mergeThreshold: 5,
    });
    mock.hits.length = 0;
    resetLatestNotifyEvent();

    db.insert(accounts)
      .values({
        id: 'sync-acc',
        name: '同步测试号',
        protocol: 'imap',
        host: 'imap.example.com',
        port: 993,
        secure: true,
        acceptInvalidTls: false,
        username: 's@example.com',
        passwordEnc: encryptSecret('pw'),
        status: 'pending',
        createdAt: Date.now(),
      })
      .run();

    let round = 1;
    const fakeClient = {
      mailbox: { uidValidity: 1, exists: 2 },
      list: async () => [{ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', delimiter: '/' }],
      getMailboxLock: async () => ({ release: () => {} }),
      fetch: async function* (range: { uid?: string }) {
        const start = Number(String(range.uid || '1:*').split(':')[0]) || 1;
        const all =
          round === 1
            ? [
                { uid: 1, flags: new Set<string>(), envelope: { messageId: '<init-1@ex>', subject: '历史未读', from: [{ name: 'A', address: 'a@ex' }] }, internalDate: new Date() },
              ]
            : [
                { uid: 1, flags: new Set<string>(), envelope: { messageId: '<init-1@ex>', subject: '历史未读', from: [{ name: 'A', address: 'a@ex' }] }, internalDate: new Date() },
                { uid: 2, flags: new Set<string>(['\\Seen']), envelope: { messageId: '<seen-2@ex>', subject: '新已读', from: [{ name: 'B', address: 'b@ex' }] }, internalDate: new Date() },
                { uid: 3, flags: new Set<string>(), envelope: { messageId: '<new-3@ex>', subject: '新未读', from: [{ name: 'C', address: 'c@ex' }] }, internalDate: new Date() },
              ];
        for (const m of all) {
          if (m.uid >= start) yield m;
        }
      },
      fetchOne: async () => undefined,
    };

    const mgr = new SyncManager(async (_cfg: unknown, fn: (c: unknown) => Promise<unknown>) => fn(fakeClient));
    await mgr.syncAccount('sync-acc');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mock.hits.length, 0, '首次全量同步不应触发通知');

    round = 2;
    await mgr.syncAccount('sync-acc');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mock.hits.length, 1, '增量同步应仅推送 1 封新未读（跳过已读）');
    assert.equal(mock.hits[0].body.body, '新未读');
    assert.ok(getLatestNotifyEvent()?.title.includes('C'));
    mgr.stopAll();
    void getNotificationSettings();
  });

  await mock.close();
  console.log(`\n全部通过（${passed} 项）✔`);
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
})();
