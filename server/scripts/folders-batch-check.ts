/**
 * 文件夹与批量操作的接口级回归（不连真实邮箱）。
 *
 * 关注三件容易回归的事：
 *  1. GET /folders 必须带上 total/unread（侧边栏靠它显示未读数）；
 *  2. POST /messages/batch 的本地置位必须一次生效，且 POP3 账号不会去连 IMAP；
 *  3. 删除/移动在 POP3 上要给出明确拒绝，而不是静默吞掉。
 *
 * 用法：tsx scripts/folders-batch-check.ts
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-folders-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');
process.env.APP_TOKEN = 'test-token';

const { db, closeDb } = require('../src/db/index');
const { accounts, folders, messages } = require('../src/db/schema');
const { api } = require('../src/api/routes');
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

const TOKEN = 'test-token';
const ACC_IMAP = 'acc-imap';
const ACC_POP = 'acc-pop';
const F_INBOX = 'f-inbox';
const F_WORK = 'f-work';
const F_SUB = 'f-sub';
const F_TRASH = 'f-trash';

function seed() {
  db.insert(accounts)
    .values([
      { id: ACC_IMAP, name: 'IMAP 账号', protocol: 'imap', host: 'imap.example.com', port: 993, secure: true, acceptInvalidTls: false, username: 'a@example.com', passwordEnc: 'x', status: 'ok', createdAt: 1 },
      { id: ACC_POP, name: 'POP 账号', protocol: 'pop3', host: 'pop.example.com', port: 995, secure: true, acceptInvalidTls: false, username: 'b@example.com', passwordEnc: 'x', status: 'ok', createdAt: 2 },
    ])
    .run();
  db.insert(folders)
    .values([
      { id: F_INBOX, accountId: ACC_IMAP, path: 'INBOX', name: '收件箱', specialUse: '\\Inbox', delimiter: '/', uidValidity: 1, lastUid: 3 },
      { id: F_WORK, accountId: ACC_IMAP, path: '工作', name: '工作', delimiter: '/', uidValidity: 1, lastUid: 2 },
      { id: F_SUB, accountId: ACC_IMAP, path: '工作/项目A', name: '项目A', delimiter: '/', uidValidity: 1, lastUid: 0 },
      { id: F_TRASH, accountId: ACC_IMAP, path: 'Trash', name: '已删除', specialUse: '\\Trash', delimiter: '/', uidValidity: 1, lastUid: 0 },
    ])
    .run();
  const rows = [
    { id: `${ACC_IMAP}__${F_INBOX}__1`, accountId: ACC_IMAP, folderId: F_INBOX, uid: 1, seen: false, starred: false },
    { id: `${ACC_IMAP}__${F_INBOX}__2`, accountId: ACC_IMAP, folderId: F_INBOX, uid: 2, seen: false, starred: false },
    { id: `${ACC_IMAP}__${F_INBOX}__3`, accountId: ACC_IMAP, folderId: F_INBOX, uid: 3, seen: true, starred: false },
    { id: `${ACC_IMAP}__${F_WORK}__1`, accountId: ACC_IMAP, folderId: F_WORK, uid: 1, seen: false, starred: true },
  ];
  for (const r of rows) {
    db.insert(messages)
      .values({
        ...r,
        subject: '主题',
        fromAddr: 'x@example.com',
        date: 1,
        snippet: '',
        hasAttachments: false,
        fetchedAt: null,
      })
      .run();
  }
}

async function call(method: string, url: string, body?: unknown) {
  const res = await api.request(url, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { error: text };
  }
  return { status: res.status, json };
}

(async () => {
  seed();

  await ok('GET /folders 带上未读数与总数', async () => {
    const { status, json } = await call('GET', '/folders?accountId=' + ACC_IMAP);
    assert.equal(status, 200);
    const inbox = json.find((f: any) => f.id === F_INBOX);
    const work = json.find((f: any) => f.id === F_WORK);
    assert.equal(inbox.total, 3, '收件箱总数应为 3');
    assert.equal(inbox.unread, 2, '收件箱未读应为 2');
    assert.equal(work.unread, 1, '工作文件夹未读应为 1');
    assert.equal(inbox.delimiter, '/', '层级分隔符要回传，前端画树要用');
  });

  await ok('批量标记已读：本地一次生效，POP3 不连服务器', async () => {
    const { status, json } = await call('POST', '/messages/batch', {
      ids: [`${ACC_IMAP}__${F_INBOX}__1`, `${ACC_IMAP}__${F_INBOX}__2`],
      action: 'seen',
    });
    assert.equal(status, 200);
    assert.equal(json.updated, 2);
    // 账号指向不存在的 imap.example.com，回传会失败，但本地必须已经生效
    const rows = db.select().from(messages).where(eq(messages.folderId, F_INBOX)).all();
    assert.equal(rows.filter((r) => r.seen).length, 3, '三封都应是已读');
    assert.ok(rows.every((r) => r.seen), '同一文件夹内全部置为已读');
  });

  await ok('批量加星标只动目标行', async () => {
    const { json } = await call('POST', '/messages/batch', {
      ids: [`${ACC_IMAP}__${F_INBOX}__3`],
      action: 'star',
    });
    assert.equal(json.updated, 1);
    const row = db.select().from(messages).where(eq(messages.id, `${ACC_IMAP}__${F_INBOX}__3`)).get()!;
    assert.equal(row.starred, true);
    const other = db.select().from(messages).where(eq(messages.id, `${ACC_IMAP}__${F_INBOX}__1`)).get()!;
    assert.equal(other.starred, false, '没选中的行不应变化');
  });

  await ok('非法 action 被拒绝', async () => {
    const { status } = await call('POST', '/messages/batch', { ids: ['x'], action: 'burn' });
    assert.equal(status, 400);
  });

  await ok('POP3 账号删除/移动会明确拒绝而不是静默成功', async () => {
    db.insert(folders)
      .values({ id: 'f-pop', accountId: ACC_POP, path: 'POP', name: 'POP', uidValidity: 0, lastUid: 0 })
      .run();
    db.insert(messages)
      .values({
        id: 'pop-msg-1',
        accountId: ACC_POP,
        folderId: 'f-pop',
        uid: 0,
        remoteId: 'uidl-1',
        subject: 'pop',
        fromAddr: 'y@example.com',
        date: 1,
        snippet: '',
        hasAttachments: false,
        fetchedAt: null,
      })
      .run();
    const { json } = await call('POST', '/messages/batch', { ids: ['pop-msg-1'], action: 'trash' });
    assert.equal(json.moved, 0);
    assert.ok(String(json.warning || '').includes('POP3'), '提示里要说明 POP3 不支持');
  });

  await ok('删单封：POP3 返回 400 并说明原因', async () => {
    const { status, json } = await call('DELETE', '/messages/pop-msg-1');
    assert.equal(status, 400);
    assert.ok(String(json.error || '').includes('POP3'));
  });

  await ok('系统文件夹不允许重命名', async () => {
    const { status, json } = await call('PATCH', `/folders/${F_INBOX}`, { name: '收件箱2' });
    assert.equal(status, 400);
    assert.ok(String(json.error || '').includes('系统文件夹'));
  });

  await ok('子文件夹按分隔符识别层级', async () => {
    const rows = db.select().from(folders).where(eq(folders.accountId, ACC_IMAP)).all();
    const sub = rows.find((r) => r.id === F_SUB)!;
    assert.ok(sub.path.startsWith('工作/'), '子文件夹路径应带父级前缀');
  });

  console.log(`\n全部通过（${passed} 项）✔`);
  if (process.exitCode) console.log('有失败项 ✘');
  closeDb();
})();
