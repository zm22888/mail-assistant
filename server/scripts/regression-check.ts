/**
 * 数据一致性回归检查（不依赖 IMAP、不碰真实数据）。
 *
 * 覆盖本轮修复的三类问题：
 *  1. 重新解析正文时附件不会重复累积（purgeMessageAttachments）
 *  2. 删文件夹 / UIDVALIDITY 重建时附件记录与磁盘文件一并清理（purgeFolderMessages）
 *  3. 删账号时整账号邮件与附件都被清空（purgeAccountMessages）
 *
 * 用法：npm run regression（内部用 tsx 执行）
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-reg-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');

const { db, sqlite, closeDb } = require('../src/db/index');
const { config } = require('../src/config');
const { accounts, folders, messages, attachments } = require('../src/db/schema');
const purge = require('../src/db/purge');
const { eq } = require('drizzle-orm');

let passed = 0;
function ok(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

const ACC = 'acc-1';
const FOLDER = 'folder-1';

function seedMessage(uid, withAttachment) {
  const id = `${ACC}__${FOLDER}__${uid}`;
  db.insert(messages)
    .values({
      id,
      accountId: ACC,
      folderId: FOLDER,
      uid,
      subject: `mail ${uid}`,
      seen: false,
      starred: false,
      hasAttachments: withAttachment,
    })
    .run();
  if (!withAttachment) return { id, dir: null };
  const rel = `${id}/001__a.txt`;
  const abs = path.join(config.attachmentDir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, 'payload');
  db.insert(attachments)
    .values({ id: `att-${uid}`, messageId: id, filename: 'a.txt', contentType: 'text/plain', size: 7, path: rel })
    .run();
  return { id, dir: path.dirname(abs) };
}

function countRows(table) {
  return db.select().from(table).all().length;
}

// 基础数据
db.insert(accounts)
  .values({
    id: ACC,
    name: 'test',
    protocol: 'imap',
    host: 'imap.example.com',
    port: 993,
    secure: true,
    acceptInvalidTls: false,
    username: 'u@example.com',
    passwordEnc: 'x',
    status: 'ok',
    createdAt: Date.now(),
  })
  .run();
db.insert(folders).values({ id: FOLDER, accountId: ACC, path: 'INBOX', name: 'INBOX' }).run();

// 1) 只清附件：邮件保留、附件行与目录都消失（模拟重复打开同一封邮件）
const m1 = seedMessage(1, true);
ok('附件目录已创建', () => assert.ok(fs.existsSync(m1.dir)));
purge.purgeMessageAttachments(m1.id);
ok('purgeMessageAttachments 清空附件行', () => assert.strictEqual(countRows(attachments), 0));
ok('purgeMessageAttachments 删除附件目录', () => assert.ok(!fs.existsSync(m1.dir)));
ok('purgeMessageAttachments 不动邮件本身', () => assert.strictEqual(countRows(messages), 1));

// 2) 清文件夹：邮件 + 附件 + 目录全部清空
const m2 = seedMessage(2, true);
const m3 = seedMessage(3, false);
purge.purgeFolderMessages(FOLDER);
ok('purgeFolderMessages 清空邮件', () => assert.strictEqual(countRows(messages), 0));
ok('purgeFolderMessages 清空附件行', () => assert.strictEqual(countRows(attachments), 0));
ok('purgeFolderMessages 删除有附件邮件的目录', () => assert.ok(!fs.existsSync(m2.dir)));
ok('无附件邮件不会制造残留目录', () => assert.ok(!fs.existsSync(path.join(config.attachmentDir, m3.id))));

// 3) 清账号：跨文件夹、多封邮件一并清空
const otherFolder = 'folder-2';
db.insert(folders).values({ id: otherFolder, accountId: ACC, path: 'Archive', name: 'Archive' }).run();
const m4 = seedMessage(4, true);
const m5id = `${ACC}__${otherFolder}__9`;
db.insert(messages)
  .values({ id: m5id, accountId: ACC, folderId: otherFolder, uid: 9, seen: true, starred: false, hasAttachments: false })
  .run();
ok('清理前存在两封邮件', () => assert.strictEqual(countRows(messages), 2));
purge.purgeAccountMessages(ACC);
ok('purgeAccountMessages 清空全部邮件', () => assert.strictEqual(countRows(messages), 0));
ok('purgeAccountMessages 清空附件行', () => assert.strictEqual(countRows(attachments), 0));
ok('purgeAccountMessages 删除附件目录', () => assert.ok(!fs.existsSync(m4.dir)));
ok('附件根目录本身仍保留', () => assert.ok(fs.existsSync(config.attachmentDir)));

// 4) 空输入不应报错
ok('空数组不抛错', () => assert.strictEqual(purge.purgeMessagesWithFiles([]), 0));

// 5) 附件 Content-Type 纠正（真实案例：QQ 电子票据把 xls/zip 声明成 text/html）
const { attachmentContentType } = require('../src/mime');
ok('text/html 声明的 .xls 按扩展名纠正', () =>
  assert.strictEqual(attachmentContentType('票据清单.xls', 'text/html'), 'application/vnd.ms-excel'));
ok('text/html 声明的 .zip 按扩展名纠正', () =>
  assert.strictEqual(attachmentContentType('票据压缩包.zip', 'text/html; charset=UTF-8'), 'application/zip'));
ok('text/html 声明的无扩展名文件降级为 octet-stream', () =>
  assert.strictEqual(attachmentContentType('attachment-1', 'text/html'), 'application/octet-stream'));
ok('正常的 application/pdf 保持不变', () =>
  assert.strictEqual(attachmentContentType('a.pdf', 'application/pdf'), 'application/pdf'));
ok('带参数的类型被规范化', () =>
  assert.strictEqual(attachmentContentType('a.pdf', 'application/pdf; name=x'), 'application/pdf'));
ok('未声明类型时按扩展名推断', () =>
  assert.strictEqual(attachmentContentType('照片.png', null), 'image/png'));

closeDb();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(process.exitCode === 1 ? '\n存在失败项 ✘' : `\n全部通过（${passed} 项）✔`);
