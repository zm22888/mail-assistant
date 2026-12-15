/**
 * 一键归档接口与收件箱排除逻辑的回归检查（本地模拟 IMAP，不连真实邮箱）。
 *
 * 用法：tsx scripts/archive-check.ts
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-archive-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');
process.env.APP_TOKEN = 'test-token';

const { db, closeDb } = require('../src/db/index');
const { accounts, folders, messages, drafts } = require('../src/db/schema');
const { encryptSecret } = require('../src/crypto');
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

/** 极简本地 IMAP 服务器：仅记录收到的 UID MOVE / COPY 目标路径 */
function startFakeImap() {
  const movedTargets: { from: string; uids: string; to: string }[] = [];
  let selected = '';
  const server = net.createServer((sock: import('node:net').Socket) => {
    sock.write('* OK Fake IMAP ready\r\n');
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
          sock.write('* CAPABILITY IMAP4rev1 AUTH=PLAIN MOVE UIDPLUS\r\n');
          sock.write(`${tag} OK CAPABILITY completed\r\n`);
        } else if (up.startsWith('LOGIN') || up.startsWith('AUTHENTICATE')) {
          sock.write(`${tag} OK LOGIN completed\r\n`);
        } else if (up.startsWith('ENABLE')) {
          sock.write(`${tag} OK ENABLE completed\r\n`);
        } else if (up.startsWith('ID')) {
          sock.write(`${tag} OK ID completed\r\n`);
        } else if (up.startsWith('SELECT') || up.startsWith('EXAMINE')) {
          const mm = /^(?:SELECT|EXAMINE)\s+"?([^"]+)"?/i.exec(rest);
          selected = mm ? mm[1] : '';
          sock.write('* 1 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n* OK [UIDNEXT 10] ok\r\n');
          sock.write(`${tag} OK [READ-WRITE] SELECT completed\r\n`);
        } else if (up.startsWith('UID MOVE')) {
          const mm = /^UID MOVE\s+(\S+)\s+"?([^"]+)"?/i.exec(rest);
          if (mm) movedTargets.push({ from: selected, uids: mm[1], to: mm[2] });
          sock.write(`${tag} OK MOVE completed\r\n`);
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
  return new Promise<{ port: number; movedTargets: typeof movedTargets; close: () => Promise<void> }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as import('node:net').AddressInfo;
      resolve({
        port: addr.port,
        movedTargets,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

(async () => {
  const imap = await startFakeImap();

  db.insert(accounts)
    .values([
      {
        id: 'acc-no-arch',
        name: '无归档账号',
        protocol: 'imap',
        host: '127.0.0.1',
        port: imap.port,
        secure: false,
        acceptInvalidTls: true,
        username: 'a@example.com',
        passwordEnc: encryptSecret('pw'),
        status: 'ok',
        createdAt: 1,
      },
      {
        id: 'acc-with-arch',
        name: '标准归档账号',
        protocol: 'imap',
        host: '127.0.0.1',
        port: imap.port,
        secure: false,
        acceptInvalidTls: true,
        username: 'b@example.com',
        passwordEnc: encryptSecret('pw'),
        status: 'ok',
        createdAt: 2,
      },
      {
        id: 'acc-pop',
        name: 'POP3 账号',
        protocol: 'pop3',
        host: '127.0.0.1',
        port: 110,
        secure: false,
        acceptInvalidTls: true,
        username: 'c@example.com',
        passwordEnc: encryptSecret('pw'),
        status: 'ok',
        createdAt: 3,
      },
    ])
    .run();

  db.insert(folders)
    .values([
      { id: 'f-na-inbox', accountId: 'acc-no-arch', path: 'INBOX', name: '收件箱', specialUse: '\\Inbox', delimiter: '/', uidValidity: 1, lastUid: 2 },
      { id: 'f-na-custom', accountId: 'acc-no-arch', path: 'MyVault', name: '我的归档盒', delimiter: '/', uidValidity: 1, lastUid: 1 },
      { id: 'f-wa-inbox', accountId: 'acc-with-arch', path: 'INBOX', name: '收件箱', specialUse: '\\Inbox', delimiter: '/', uidValidity: 1, lastUid: 2 },
      { id: 'f-wa-arch', accountId: 'acc-with-arch', path: 'Archive', name: '归档', specialUse: '\\Archive', delimiter: '/', uidValidity: 1, lastUid: 1 },
      { id: 'f-pop-inbox', accountId: 'acc-pop', path: 'INBOX', name: '收件箱', specialUse: '\\Inbox', delimiter: '/', uidValidity: 1, lastUid: 1 },
    ])
    .run();

  db.insert(messages)
    .values([
      { id: 'm-na-1', accountId: 'acc-no-arch', folderId: 'f-na-inbox', uid: 1, subject: '未配归档', fromAddr: 'x@example.com', date: 100, seen: false, starred: false, hasAttachments: false },
      { id: 'm-na-custom', accountId: 'acc-no-arch', folderId: 'f-na-custom', uid: 1, subject: '自定义目录里的信', fromAddr: 'x@example.com', date: 90, seen: true, starred: false, hasAttachments: false },
      { id: 'm-wa-1', accountId: 'acc-with-arch', folderId: 'f-wa-inbox', uid: 5, subject: '待归档邮件', fromAddr: 'x@example.com', date: 100, seen: false, starred: false, hasAttachments: false },
      { id: 'm-wa-already', accountId: 'acc-with-arch', folderId: 'f-wa-arch', uid: 1, subject: '已在归档里的信', fromAddr: 'x@example.com', date: 80, seen: true, starred: false, hasAttachments: false },
      { id: 'm-pop-1', accountId: 'acc-pop', folderId: 'f-pop-inbox', uid: 1, subject: 'POP邮件', fromAddr: 'x@example.com', date: 70, seen: false, starred: false, hasAttachments: false },
    ])
    .run();

  db.insert(drafts)
    .values({ id: 'd-1', accountId: 'acc-with-arch', subject: '草稿', createdAt: 1, updatedAt: 1 })
    .run();

  await ok('草稿不能归档，返回 400', async () => {
    const { status, json } = await call('POST', '/messages/batch', { ids: ['draft:d-1'], action: 'archive' });
    assert.equal(status, 400);
    assert.match(json.error, /草稿只支持删除/);
  });

  await ok('POP3 账号归档明确拒绝且不报错崩溃', async () => {
    const { status, json } = await call('POST', '/messages/batch', { ids: ['m-pop-1'], action: 'archive' });
    assert.equal(status, 200);
    assert.equal(json.ok, false);
    assert.equal(json.moved, 0);
    assert.match(json.warning, /POP3/);
  });

  await ok('无归档目录的账号不自动新建目录，返回清晰配置提示', async () => {
    const beforeFolders = db.select().from(folders).where(eq(folders.accountId, 'acc-no-arch')).all().length;
    const { status, json } = await call('POST', '/messages/batch', { ids: ['m-na-1'], action: 'archive' });
    assert.equal(status, 200);
    assert.equal(json.ok, false);
    assert.equal(json.moved, 0);
    assert.match(json.warning, /没有找到归档文件夹/);
    const afterFolders = db.select().from(folders).where(eq(folders.accountId, 'acc-no-arch')).all().length;
    assert.equal(afterFolders, beforeFolders, '不得自动创建新文件夹');
  });

  await ok('收件箱视图自动排除 \\Archive 文件夹内的邮件', async () => {
    const { status, json } = await call('GET', '/messages?accountId=acc-with-arch&view=inbox');
    assert.equal(status, 200);
    const ids = json.items.map((x: { id: string }) => x.id);
    assert.ok(ids.includes('m-wa-1'));
    assert.ok(!ids.includes('m-wa-already'), '\\Archive 里的信不应出现在收件箱视图');
  });

  await ok('标准 \\Archive 账号一键归档通过 IMAP MOVE 并移除本地收件箱行', async () => {
    const { status, json } = await call('POST', '/messages/batch', { ids: ['m-wa-1'], action: 'archive' });
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    assert.equal(json.moved, 1);
    assert.equal(imap.movedTargets.length, 1);
    assert.deepEqual(imap.movedTargets[0], { from: 'INBOX', uids: '5', to: 'Archive' });
    const remaining = db.select().from(messages).where(eq(messages.id, 'm-wa-1')).get();
    assert.equal(remaining, undefined);
  });

  await ok('PATCH /accounts/:id 指定不存在的 archiveFolderId 返回 400', async () => {
    const { status } = await call('PATCH', '/accounts/acc-no-arch', { archiveFolderId: 'not-exist' });
    assert.equal(status, 400);
  });

  await ok('手动指定 archiveFolderId 后：收件箱排除该目录且归档移动到该目录', async () => {
    const patch = await call('PATCH', '/accounts/acc-no-arch', { archiveFolderId: 'f-na-custom' });
    assert.equal(patch.status, 200);
    assert.equal(patch.json.archiveFolderId, 'f-na-custom');

    const inbox = await call('GET', '/messages?accountId=acc-no-arch&view=inbox');
    const inboxIds = inbox.json.items.map((x: { id: string }) => x.id);
    assert.ok(!inboxIds.includes('m-na-custom'), '手动指定的归档目录应从收件箱视图排除');

    const arch = await call('POST', '/messages/batch', { ids: ['m-na-1'], action: 'archive' });
    assert.equal(arch.status, 200);
    assert.equal(arch.json.ok, true);
    assert.equal(arch.json.moved, 1);
    assert.deepEqual(imap.movedTargets[1], { from: 'INBOX', uids: '1', to: 'MyVault' });
  });

  await imap.close();
  console.log(`\n全部通过（${passed} 项）✔`);
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
})();
