/**
 * 同步状态对齐的离线回归（不需要真实 IMAP 服务器）。
 *
 * 用一个假客户端模拟服务器返回，验证 reconcileFolder 的三件事：
 *  1. 服务器上的已读/星标会同步回本地（解决状态漂移）
 *  2. 本地存在但服务器已删除的邮件会被清理（幽灵邮件）
 *  3. 服务器文件夹清空时，本地全部清理（含附件）
 *
 * 用法：npm run regression（与 regression-check 一起执行）
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-sync-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');

const { db, closeDb } = require('../src/db/index');
const { config } = require('../src/config');
const { accounts, folders, messages, attachments } = require('../src/db/schema');
const { SyncManager, syncManager } = require('../src/sync/engine');
const { api } = require('../src/api/routes');
const { encryptSecret } = require('../src/crypto');
const { eq } = require('drizzle-orm');
const { setTimeout: sleep } = require('node:timers/promises');

const ACC = 'acc-sync';
const FOLDER = 'folder-sync';

let passed = 0;
async function ok(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

/** 假 ImapFlow：只提供 mailbox.exists 与 fetch 异步迭代 */
function fakeClient(exists, entries) {
  return {
    mailbox: { exists },
    fetch: () =>
      (async function* () {
        for (const e of entries) yield e;
      })(),
  };
}

function seedLocal(uid, { withAttachment = false } = {}) {
  const id = `${ACC}__${FOLDER}__${uid}`;
  db.insert(messages)
    .values({
      id,
      accountId: ACC,
      folderId: FOLDER,
      uid,
      subject: `mail ${uid}`,
      // 故意与服务器不一致：本地都当作未读未星标
      seen: false,
      starred: false,
      flags: '[]',
      hasAttachments: withAttachment,
    })
    .run();
  if (!withAttachment) return null;
  const rel = `${id}/001__b.txt`;
  const abs = path.join(config.attachmentDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, 'x');
  db.insert(attachments)
    .values({ id: `att-${uid}`, messageId: id, filename: 'b.txt', contentType: 'text/plain', size: 1, path: rel })
    .run();
  return path.dirname(abs);
}

function listUids() {
  return db
    .select()
    .from(messages)
    .where(eq(messages.folderId, FOLDER))
    .all()
    .map((m) => m.uid)
    .sort((a, b) => a - b);
}

function getMsg(uid) {
  return db.select().from(messages).where(eq(messages.id, `${ACC}__${FOLDER}__${uid}`)).get();
}

async function main() {
  db.insert(accounts)
    .values({
      id: ACC,
      name: 'sync-test',
      protocol: 'imap',
      host: 'imap.example.com',
      port: 993,
      secure: true,
      acceptInvalidTls: false,
      username: 'u@example.com',
      passwordEnc: encryptSecret('secret'),
      status: 'ok',
      createdAt: Date.now(),
    })
    .run();
  db.insert(folders).values({ id: FOLDER, accountId: ACC, path: 'INBOX', name: 'INBOX', uidValidity: 7, lastUid: 3 }).run();

  seedLocal(1);
  const ghostDir = seedLocal(3, { withAttachment: true });
  seedLocal(2);

  const folderRow = db.select().from(folders).where(eq(folders.id, FOLDER)).get();

  // 服务器：只有 1、2、4；1 已读、4 是新邮件（本地还没有）
  await syncManager.reconcileFolder(
    fakeClient(3, [
      { uid: 1, flags: new Set(['\\Seen']) },
      { uid: 2, flags: new Set() },
      { uid: 4, flags: new Set(['\\Flagged']) },
    ]),
    folderRow,
  );

  await ok('服务器已读状态回写到本地', () => assert.strictEqual(getMsg(1).seen, true));
  await ok('未变化的邮件保持原状态', () => assert.strictEqual(getMsg(2).seen, false));
  await ok('幽灵邮件（服务器已删除）被清理', () => assert.strictEqual(getMsg(3), undefined));
  await ok('幽灵邮件的附件目录一并删除', () => assert.ok(!fs.existsSync(ghostDir)));
  await ok('不会把服务器新增的邮件凭空塞进本地', () => assert.deepStrictEqual(listUids(), [1, 2]));

  // 服务器端文件夹被清空：本地应全部清理
  await syncManager.reconcileFolder(fakeClient(0, []), folderRow);
  await ok('服务器清空后本地不再保留邮件', () => assert.strictEqual(listUids().length, 0));

  const account = () => db.select().from(accounts).where(eq(accounts.id, ACC)).get();
  const mailboxes = () => db.select().from(folders).where(eq(folders.accountId, ACC)).all();
  const savedInterval = config.syncIntervalMin;
  config.bodyPrefetchPerSync = 0;
  let failures = new Set();
  let connectError;
  let attempts = 0;
  let gate;
  const openImap = async (_cfg, run) => {
    attempts += 1;
    if (gate) await gate;
    if (connectError) throw connectError;
    const client = {
      mailbox: { exists: 0, uidValidity: 7 },
      list: async () => [{ path: 'INBOX', name: '收件箱' }, { path: 'Archive', name: '归档' }],
      getMailboxLock: async (path) => {
        if (failures.has(path)) throw new Error(`无法访问 ${path}`);
        return { release() {} };
      },
      fetch: async function* () {},
    };
    return run(client);
  };
  const manager = new SyncManager(openImap);
  let lastGood;
  await ok('部分文件夹失败时报告范围，并保留上次完全成功时间', async () => {
    assert.ok((await manager.syncAccount(ACC)).ok);
    lastGood = account().lastSyncAt;
    assert.ok(lastGood);
    failures = new Set(['Archive']);
    await manager.syncAccount(ACC);
    const row = account();
    assert.equal(row.status, 'partial');
    assert.equal(row.lastSyncAt, lastGood);
    assert.ok(row.lastSyncAttemptAt >= lastGood);
    assert.ok(mailboxes().find((folder) => folder.path === 'INBOX').syncedAt);
    const response = await api.request('/sync-status', { headers: { Authorization: `Bearer ${config.appToken}` } });
    assert.equal(response.status, 200);
    const status = (await response.json()).find((item) => item.id === ACC);
    assert.deepEqual(status.failedFolders.map((folder) => folder.name), ['归档']);
    assert.equal(status.failedFolders[0].error, '无法访问 Archive');
  });

  await ok('所有文件夹失败时保留最近成功时间，恢复后清除文件夹错误', async () => {
    failures = new Set(['INBOX', 'Archive']);
    assert.equal((await manager.syncAccount(ACC)).ok, false);
    assert.equal(account().status, 'error');
    assert.equal(account().lastSyncAt, lastGood);
    assert.equal(mailboxes().filter((folder) => folder.lastError).length, 2);
    failures.clear();
    assert.equal((await manager.syncAccount(ACC)).ok, true);
    assert.equal(account().status, 'ok');
    assert.ok(account().lastSyncAt >= lastGood);
    assert.equal(account().lastError, null);
    assert.ok(mailboxes().every((folder) => folder.lastError === null));
    lastGood = account().lastSyncAt;
  });

  await ok('认证失败暂停定时重试，并给出授权码提示', async () => {
    connectError = Object.assign(new Error('Command failed'), { authenticationFailed: true });
    assert.equal((await manager.syncAccount(ACC)).ok, false);
    const row = account();
    assert.equal(row.syncErrorKind, 'auth');
    assert.match(row.lastError, /更新授权码/);
    assert.equal(row.nextSyncAt, null);
    assert.equal(row.lastSyncAt, lastGood);
    connectError = null;
  });

  await ok('临时断网退避，网络恢复后自动同步并清除退避', async () => {
    config.syncIntervalMin = 100 / 60_000;
    try {
      connectError = Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });
      await manager.syncAccount(ACC);
      const first = account();
      assert.equal(first.syncErrorKind, 'network');
      assert.equal(first.syncFailureCount, 1);
      await manager.syncAccount(ACC);
      const second = account();
      assert.equal(second.syncFailureCount, 2);
      assert.ok(second.nextSyncAt - first.nextSyncAt >= 100);
      assert.equal(second.lastSyncAt, lastGood);
      connectError = null;
      const until = Date.now() + 3000;
      while (account().status !== 'ok' && Date.now() < until) await sleep(20);
      assert.equal(account().status, 'ok');
      assert.equal(account().syncFailureCount, 0);
      assert.equal(account().syncErrorKind, null);
    } finally {
      config.syncIntervalMin = savedInterval;
      connectError = null;
      manager.stopOne(ACC);
    }
  });

  await ok('重复触发共用同一轮，修改收信配置会另排一次同步', async () => {
    let release;
    gate = new Promise((resolve) => { release = resolve; });
    const before = attempts;
    const first = manager.syncAccount(ACC);
    const second = manager.syncAccount(ACC);
    assert.equal(account().status, 'syncing');
    assert.equal(account().nextSyncAt, null);
    assert.strictEqual(first, second);
    manager.retryAfterConfigChange(ACC);
    assert.equal(attempts, before + 1);
    release();
    gate = null;
    await first;
    const until = Date.now() + 3000;
    while (attempts < before + 2 && Date.now() < until) await sleep(20);
    assert.equal(attempts, before + 2);
    if (manager.isSyncing(ACC)) await manager.syncAccount(ACC);
  });

  await ok('手动同步接口区分新启动和复用中的请求', async () => {
    let release;
    gate = new Promise((resolve) => { release = resolve; });
    const original = syncManager.openImap;
    syncManager.openImap = openImap;
    try {
      const postSync = () => api.request(`/accounts/${ACC}/sync`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.appToken}` },
      }).then((res) => res.json());
      const before = attempts;
      assert.deepEqual(await postSync(), { ok: true, started: true });
      assert.deepEqual(await postSync(), { ok: true, started: false });
      assert.equal(attempts, before + 1);
    } finally {
      release();
      gate = null;
      if (syncManager.isSyncing(ACC)) await syncManager.syncAccount(ACC);
      syncManager.stopOne(ACC);
      syncManager.openImap = original;
    }
  });

  await ok('重启恢复中断同步，且保留上次成功时间', async () => {
    manager.stopOne(ACC);
    const successTime = account().lastSyncAt;
    gate = new Promise(() => {});
    db.update(accounts).set({ status: 'syncing', nextSyncAt: null }).where(eq(accounts.id, ACC)).run();
    manager.start();
    assert.equal(account().status, 'error');
    assert.equal(account().lastSyncAt, successTime);
    assert.match(account().lastError, /服务重启/);
    assert.ok(account().nextSyncAt);
    manager.stopOne(ACC);
  });

  await ok('旧库升级只把明确成功的时间沿用为上次成功', () => {
    const Database = require('better-sqlite3');
    const { spawnSync } = require('node:child_process');
    const legacyDir = fs.mkdtempSync(path.join(tmp, 'old-'));
    const legacyFile = path.join(legacyDir, 'mail.db');
    const legacy = new Database(legacyFile);
    legacy.exec(`
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, protocol TEXT NOT NULL DEFAULT 'imap',
        host TEXT NOT NULL, port INTEGER NOT NULL, secure INTEGER NOT NULL DEFAULT 1,
        accept_invalid_tls INTEGER NOT NULL DEFAULT 0, username TEXT NOT NULL, password_enc TEXT NOT NULL,
        status TEXT NOT NULL, last_error TEXT, last_sync_at INTEGER, created_at INTEGER NOT NULL
      );
      INSERT INTO accounts VALUES ('old-ok','ok','imap','localhost',993,1,0,'old','x','ok',NULL,12,1);
      INSERT INTO accounts VALUES ('old-failed','failed','imap','localhost',993,1,0,'old','x','error','timeout',22,1);
    `);
    legacy.close();
    const migration = spawnSync(process.execPath, ['--import', 'tsx', '-e', "require('./src/db').closeDb()"], {
      env: { ...process.env, DATA_DIR: legacyDir }, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(migration.status, 0, migration.error?.message || migration.stderr);
    const migrated = new Database(legacyFile, { readonly: true });
    try {
      assert.deepEqual(migrated.prepare('SELECT id, last_sync_attempt_at, last_sync_at FROM accounts ORDER BY id').all(), [
        { id: 'old-failed', last_sync_attempt_at: 22, last_sync_at: null },
        { id: 'old-ok', last_sync_attempt_at: 12, last_sync_at: 12 },
      ]);
    } finally {
      migrated.close();
    }
  });

  manager.stopAll();
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(process.exitCode === 1 ? '\n存在失败项 ✘' : `\n全部通过（${passed} 项）✔`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
