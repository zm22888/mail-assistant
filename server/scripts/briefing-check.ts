/**
 * 晨报 AI 汇总引擎与接口的回归检查（本地 mock OpenAI 兼容服务端 + mock 通知接收端，不连外网）。
 *
 * 覆盖：
 *  1. 晨报配置加密落盘（API Key 密文存储、响应脱敏、留空保留旧密钥、clearApiKey 清空）；
 *  2. 非法时间格式 / URL 校验返回 400；
 *  3. 本地规则模式生成晨报（排除已发送/归档目录、优先提取紧急与星标邮件、生成可点击引用与 Markdown）；
 *  4. 历史晨报列表 / 详情 / 删除接口；
 *  5. AI 模式调用本地 Mock OpenAI `/chat/completions`（验证鉴权头、自定义提示词、fenced JSON 提取、编号回映射为本地 messageId）；
 *  6. 晨报联动推送到 Bark / Webhook（event=briefing）并记录 pushed=true；
 *  7. 定时调度器：未到点不触发、到点自动生成、同日重复 tick 幂等不重复生成。
 *
 * 用法：tsx scripts/briefing-check.ts
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-briefing-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');
process.env.APP_TOKEN = 'test-token';

const { db, closeDb } = require('../src/db/index');
const { accounts, appSettings, folders, messages } = require('../src/db/schema');
const { encryptSecret } = require('../src/crypto');
const { api } = require('../src/api/routes');
const { BriefingScheduler } = require('../src/briefing/service');
const { saveNotificationSettings } = require('../src/notify/dispatcher');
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

function startMockServer() {
  const llmCalls: { auth: string | undefined; body: Record<string, unknown> }[] = [];
  const notifyHits: { url: string; body: Record<string, unknown> }[] = [];
  let nextLlmReply: string | null = null;

  const server = http.createServer((req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
    let raw = '';
    req.on('data', (c: Buffer) => { raw += c.toString('utf8'); });
    req.on('end', () => {
      const url = req.url || '/';
      if (url === '/v1/chat/completions') {
        const parsed = raw ? JSON.parse(raw) : {};
        llmCalls.push({ auth: req.headers.authorization, body: parsed });
        const content =
          nextLlmReply ??
          '```json\n' +
            JSON.stringify({
              headline: '今日共有 3 封收件箱邮件，重点需尽快确认客户发票审批并排查告警。',
              highlights: [
                {
                  title: '紧急：线上磁盘告警',
                  summary: '生产节点磁盘使用率达到 92%，需要尽快清理日志。',
                  priority: 'high',
                  action: '立即登录 NAS 清理旧日志',
                  refs: [1],
                },
                {
                  title: '供应商发票待确认',
                  summary: '财务发来 12 月服务发票清单，需本周五前确认。',
                  priority: 'medium',
                  action: '核对金额后回复确认',
                  refs: [2, 999], // 999 不存在，应被安全过滤
                },
              ],
              categories: [
                { name: '运维与安全', summary: '1 封磁盘告警邮件', refs: [1] },
                { name: '财务与日常', summary: '发票清单与产品周报', refs: [2, 3] },
              ],
            }) +
            '\n```';
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            id: 'chatcmpl-mock',
            model: 'mock-gpt-4o-mini',
            choices: [{ index: 0, message: { role: 'assistant', content } }],
          }),
        );
        return;
      }
      if (url === '/bark/device' || url === '/webhook') {
        notifyHits.push({ url, body: raw ? JSON.parse(raw) : {} });
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
        return;
      }
      res.writeHead(404).end('not found');
    });
  });

  return new Promise<{
    baseUrl: string;
    llmCalls: typeof llmCalls;
    notifyHits: typeof notifyHits;
    setNextLlmReply: (s: string | null) => void;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as import('node:net').AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        llmCalls,
        notifyHits,
        setNextLlmReply: (s) => { nextLlmReply = s; },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function seedEmails() {
  const now = Date.now();
  db.insert(accounts)
    .values({
      id: 'acc-1',
      name: '工作邮箱',
      protocol: 'imap',
      host: 'imap.example.test',
      port: 993,
      secure: true,
      username: 'me@example.test',
      passwordEnc: encryptSecret('pw'),
      status: 'ok',
      createdAt: now,
    })
    .run();
  db.insert(folders)
    .values([
      { id: 'f-inbox', accountId: 'acc-1', path: 'INBOX', name: '收件箱', specialUse: '\\Inbox' },
      { id: 'f-sent', accountId: 'acc-1', path: 'Sent', name: '已发送', specialUse: '\\Sent' },
      { id: 'f-archive', accountId: 'acc-1', path: 'Archive', name: '归档', specialUse: '\\Archive' },
    ])
    .run();

  db.insert(messages)
    .values([
      {
        id: 'm-alert',
        accountId: 'acc-1',
        folderId: 'f-inbox',
        uid: 101,
        subject: '【紧急告警】NAS 磁盘使用率 92%',
        fromName: '监控机器人',
        fromAddr: 'monitor@example.test',
        date: now - 30 * 60_000,
        seen: false,
        starred: true,
        snippet: '生产节点 /volume1 剩余不足 8%',
        bodyText: '生产节点 /volume1 剩余不足 8%，请及时清理历史日志。',
      },
      {
        id: 'm-invoice',
        accountId: 'acc-1',
        folderId: 'f-inbox',
        uid: 102,
        subject: '12 月服务发票清单待确认',
        fromName: '财务部',
        fromAddr: 'finance@example.test',
        date: now - 2 * 3600_000,
        seen: false,
        starred: false,
        snippet: '附件为本月服务发票，请核对金额',
        bodyText: '请在周五前确认 12 月服务发票清单并回复。',
      },
      {
        id: 'm-news',
        accountId: 'acc-1',
        folderId: 'f-inbox',
        uid: 103,
        subject: '本周行业产品周报 Newsletter',
        fromName: '技术周刊',
        fromAddr: 'digest@example.test',
        date: now - 4 * 3600_000,
        seen: true,
        starred: false,
        snippet: '本期精选文章汇总',
        bodyText: '本期精选文章汇总：AI 工具趋势与架构实践。',
      },
      {
        id: 'm-sent-skip',
        accountId: 'acc-1',
        folderId: 'f-sent',
        uid: 201,
        subject: '我发出的邮件（不应进晨报）',
        fromName: '我',
        fromAddr: 'me@example.test',
        date: now - 10 * 60_000,
        seen: true,
        starred: false,
      },
      {
        id: 'm-archive-skip',
        accountId: 'acc-1',
        folderId: 'f-archive',
        uid: 301,
        subject: '已归档邮件（不应进晨报）',
        fromName: '历史',
        fromAddr: 'old@example.test',
        date: now - 15 * 60_000,
        seen: true,
        starred: false,
      },
      {
        id: 'm-old-skip',
        accountId: 'acc-1',
        folderId: 'f-inbox',
        uid: 99,
        subject: '三天前的旧邮件（超出 24h 窗口）',
        fromName: '历史',
        fromAddr: 'old@example.test',
        date: now - 72 * 3600_000,
        seen: false,
        starred: false,
      },
    ])
    .run();
}

async function main() {
  const mock = await startMockServer();
  seedEmails();

  try {
    await ok('配置加密落盘：数据库原文不含明文 API Key，GET 仅返回脱敏状态，留空保存不覆盖', async () => {
      const secretKey = 'sk-super-secret-briefing-key-9876';
      const saved = await call('PATCH', '/settings/briefing', {
        enabled: true,
        mode: 'llm',
        scheduleTime: '08:30',
        windowHours: 24,
        apiBaseUrl: `${mock.baseUrl}/v1`,
        apiKey: secretKey,
        model: 'gpt-4o-mini',
        customPrompt: '重点标出财务发票和服务器告警',
      });
      assert.strictEqual(saved.status, 200);
      assert.strictEqual(saved.json.hasApiKey, true);
      assert.strictEqual(saved.json.apiKey, undefined);
      assert.ok(String(saved.json.apiKeyMask).includes('9876'));

      const rawRow = db.select().from(appSettings).where(eq(appSettings.key, 'briefing')).get();
      assert.ok(rawRow && !rawRow.value.includes(secretKey), '数据库不应存明文 API Key');

      // 留空保存其他字段时保留原 Key
      const updated = await call('PATCH', '/settings/briefing', { windowHours: 48, apiKey: '' });
      assert.strictEqual(updated.status, 200);
      assert.strictEqual(updated.json.hasApiKey, true);
      assert.strictEqual(updated.json.windowHours, 48);

      // clearApiKey 可清空
      const cleared = await call('PATCH', '/settings/briefing', { clearApiKey: true });
      assert.strictEqual(cleared.status, 200);
      assert.strictEqual(cleared.json.hasApiKey, false);
      assert.strictEqual(cleared.json.apiKeyMask, null);

      // 恢复供后续测试使用
      await call('PATCH', '/settings/briefing', { windowHours: 24, apiKey: secretKey });
    });

    await ok('非法时间格式与非法 Base URL 返回 400', async () => {
      const badClock = await call('PATCH', '/settings/briefing', { scheduleTime: '25:99' });
      assert.strictEqual(badClock.status, 400);
      const badUrl = await call('PATCH', '/settings/briefing', { apiBaseUrl: 'ftp://bad.example' });
      assert.strictEqual(badUrl.status, 400);
    });

    let localId = '';
    await ok('本地规则模式生成晨报：排除已发送/归档/超窗口邮件并识别高优先项', async () => {
      const res = await call('POST', '/briefings/generate', {
        mode: 'local',
        windowHours: 24,
        pushNotify: false,
      });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.json.mode, 'local');
      assert.strictEqual(res.json.messageCount, 3);
      assert.strictEqual(res.json.unreadCount, 2);
      assert.ok(res.json.highlights.length >= 2);
      assert.strictEqual(res.json.highlights[0].priority, 'high');
      assert.strictEqual(res.json.highlights[0].messageIds[0], 'm-alert');
      assert.ok(res.json.categories.length >= 2);
      assert.ok(res.json.markdown.includes('# 邮件晨报'));
      localId = res.json.id;
    });

    await ok('AI 模式调用兼容接口并联动 Bark / Webhook 推送', async () => {
      saveNotificationSettings({
        enabled: true,
        desktopEnabled: true,
        barkUrl: `${mock.baseUrl}/bark/device`,
        webhookUrl: `${mock.baseUrl}/webhook`,
      });
      const res = await call('POST', '/briefings/generate', {
        mode: 'llm',
        windowHours: 24,
        pushNotify: true,
      });
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.json.mode, 'llm');
      assert.strictEqual(res.json.model, 'mock-gpt-4o-mini');
      assert.strictEqual(res.json.pushed, true);
      assert.strictEqual(mock.llmCalls.length, 1);
      assert.strictEqual(mock.llmCalls[0].auth, 'Bearer sk-super-secret-briefing-key-9876');
      const sentMsgs = mock.llmCalls[0].body.messages as { content: string }[];
      assert.ok(sentMsgs[0].content.includes('重点标出财务发票和服务器告警'));
      assert.ok(sentMsgs[1].content.includes('[#1]') && sentMsgs[1].content.includes('NAS 磁盘使用率 92%'));

      // 编号映射：1 -> m-alert，2 -> m-invoice，不存在的 999 被过滤掉
      assert.deepStrictEqual(res.json.highlights[0].messageIds, ['m-alert']);
      assert.deepStrictEqual(res.json.highlights[1].messageIds, ['m-invoice']);
      assert.deepStrictEqual(res.json.categories[1].messageIds, ['m-invoice', 'm-news']);

      // 推送验证
      assert.strictEqual(mock.notifyHits.length, 2);
      const webhookHit = mock.notifyHits.find((h) => h.url === '/webhook');
      assert.ok(webhookHit && webhookHit.body.event === 'briefing');
    });

    await ok('历史晨报列表 / 详情 / 删除接口正常', async () => {
      const list = await call('GET', '/briefings?limit=10');
      assert.strictEqual(list.status, 200);
      assert.strictEqual(list.json.items.length, 2);

      const detail = await call('GET', `/briefings/${localId}`);
      assert.strictEqual(detail.status, 200);
      assert.strictEqual(detail.json.id, localId);

      const del = await call('DELETE', `/briefings/${localId}`);
      assert.strictEqual(del.status, 200);
      const after = await call('GET', `/briefings/${localId}`);
      assert.strictEqual(after.status, 404);
    });

    await ok('定时调度器：未到点不生成，到点自动生成，同日重复调用不重复触发', async () => {
      const scheduler = new BriefingScheduler();
      // 设定的 scheduleTime 是 08:30
      const beforeDue = new Date();
      beforeDue.setHours(7, 45, 0, 0);
      const r1 = await scheduler.tick(beforeDue);
      assert.strictEqual(r1, null);

      const afterDue = new Date();
      afterDue.setHours(8, 35, 0, 0);
      const r2 = await scheduler.tick(afterDue);
      assert.ok(r2 && r2.trigger === 'schedule');

      // 同日再次 tick 必须幂等跳过
      const r3 = await scheduler.tick(afterDue);
      assert.strictEqual(r3, null);
    });
  } finally {
    await mock.close();
    closeDb();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\n全部通过（${passed} 项）✔`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
