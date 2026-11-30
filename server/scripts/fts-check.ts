/**
 * FTS5 全文索引回归检查（临时库，不碰真实数据）。
 *
 * 重点验证「索引与邮件表始终一致」：索引由触发器维护，而邮件表有三条写入路径
 * （首次插入、onConflictDoUpdate 增量更新、正文懒加载/预取的 UPDATE），
 * 任何一条漏掉触发器都会让搜索命中脏数据。
 *
 * 用法：npm run regression（内部用 tsx 执行）
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-fts-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');

const { db, sqlite, ftsEnabled, closeDb } = require('../src/db/index');
const { accounts, folders, messages } = require('../src/db/schema');
const { searchMessages, buildMatchSnippet, rebuildFts } = require('../src/db/fts');
const purge = require('../src/db/purge');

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

const ACC = 'acc-fts';
const FOLDER = 'folder-fts';

db.insert(accounts)
  .values({
    id: ACC,
    name: 'fts',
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

function seed(uid, patch) {
  const id = `${ACC}__${FOLDER}__${uid}`;
  db.insert(messages)
    .values({
      id,
      accountId: ACC,
      folderId: FOLDER,
      uid,
      seen: false,
      starred: false,
      hasAttachments: false,
      ...patch,
    })
    .run();
  return id;
}

/** 返回命中的 id 列表（保持相关度顺序） */
function search(q, extra) {
  return searchMessages(sqlite, { q, ...(extra || {}) });
}

// 1) 索引可用
ok('FTS5 索引已建立', () => assert.strictEqual(ftsEnabled, true));

// 2) 主题、发件人、正文都能命中
const mReport = seed(1, {
  subject: 'Quarterly report 第三季度报告',
  fromName: '张三',
  fromAddr: 'zhangsan@example.com',
  bodyText: '本季度营收增长 twenty percent, 详见附件。',
  snippet: '本季度营收增长 twenty percent',
  date: 1_700_000_000_000,
});
const mOther = seed(2, {
  subject: 'Friday lunch 午餐安排',
  fromName: '李四',
  fromAddr: 'lisi@example.com',
  bodyText: 'quarterly report 我已经发给你了。',
  snippet: 'quarterly report 我已经发给你了',
  date: 1_700_000_100_000,
});

ok('按主题关键词命中', () => assert.deepStrictEqual(search('quarterly').ids, [mReport, mOther]));
ok('按中文三字词命中（trigram）', () => assert.deepStrictEqual(search('季度报告').ids, [mReport]));
ok('按发件人姓名命中', () => assert.deepStrictEqual(search('张三').ids, [mReport]));
ok('按正文关键词命中', () => assert.deepStrictEqual(search('twenty').ids, [mReport]));
ok('主题命中排在正文命中之前（bm25 权重）', () => {
  const { ids } = search('quarterly');
  assert.strictEqual(ids[0], mReport, `期望主题命中在前，实际顺序 ${ids.join(',')}`);
});
ok('英文大小写不敏感', () => assert.deepStrictEqual(search('QUARTERLY').ids, search('quarterly').ids));

// 3) 两字中文词回退 LIKE
ok('两字中文词回退 LIKE 可命中', () => assert.deepStrictEqual(search('午餐').ids, [mOther]));
ok('回退模式标记为 like', () => assert.strictEqual(search('午餐').mode, 'like'));
ok('混合查询（长词 + 两字词）标记为 mixed 且两个词都要满足', () => {
  const r = search('quarterly 报告');
  assert.strictEqual(r.mode, 'mixed');
  assert.deepStrictEqual(r.ids, [mReport]);
});

// 4) 多词 AND
ok('多词 AND 需同时命中', () => {
  assert.deepStrictEqual(search('quarterly report').ids, [mReport, mOther]);
  assert.deepStrictEqual(search('twenty 午餐').ids, []);
});

// 5) 过滤条件
ok('按账号过滤', () => assert.deepStrictEqual(search('quarterly', { accountId: 'acc-other' }).ids, []));
ok('只看未读', () => assert.deepStrictEqual(search('quarterly', { unreadOnly: true }).ids, [mReport, mOther]));
db.update(messages).set({ seen: true }).run();
ok('标记已读后不再命中未读过滤', () => assert.deepStrictEqual(search('quarterly', { unreadOnly: true }).ids, []));
db.update(messages).set({ seen: false }).run();

// 6) 正文懒加载（UPDATE）后立刻可搜，且旧正文词不再命中
ok('更新前的旧正文词可命中', () => assert.deepStrictEqual(search('oldsnippet').ids, []));
db.update(messages)
  .set({ bodyText: '这是新的正文 oldsnippet', bodyHtml: null, snippet: '这是新的正文', fetchedAt: Date.now() })
  .where(require('drizzle-orm').eq(messages.id, mReport))
  .run();
ok('UPDATE 后新正文可命中', () => assert.deepStrictEqual(search('新的正文').ids, [mReport]));
ok('UPDATE 后旧正文词已从索引移除', () => assert.deepStrictEqual(search('twenty').ids, []));

// 7) 同步引擎的 onConflictDoUpdate 路径同样要进索引
const upsertShared = { subject: 'Renamed subject 已改名', fromAddr: 'zhangsan@example.com', toAddrs: 'me@example.com' };
db.insert(messages)
  .values({ id: mReport, accountId: ACC, folderId: FOLDER, uid: 1, seen: false, starred: false, hasAttachments: false, ...upsertShared })
  .onConflictDoUpdate({ target: messages.id, set: upsertShared })
  .run();
ok('upsert 后的新主题可搜', () => assert.deepStrictEqual(search('Renamed').ids, [mReport]));
ok('upsert 后旧主题已从索引移除', () => assert.deepStrictEqual(search('Quarterly').ids, [mOther]));

// 8) 更新与索引无关的列（已读/星标）不影响索引内容
const before = sqlite.prepare('SELECT count(*) AS n FROM messages_fts').get().n;
db.update(messages).set({ seen: true, starred: true, flags: '["\\Seen"]' }).run();
ok('更新 flags 不改变索引条数', () => assert.strictEqual(sqlite.prepare('SELECT count(*) AS n FROM messages_fts').get().n, before));
ok('更新 flags 后仍可搜索', () => assert.deepStrictEqual(search('Renamed').ids, [mReport]));

// 9) 正文超长时只索引前 20k 字符（刻意的取舍，索引体积可控）
const longBody = `${'前'.repeat(100)}needle-head${'x'.repeat(20_500)}needle-tail`;
const mLong = seed(3, { subject: 'long body', bodyText: longBody, date: 1_700_000_200_000 });
ok('超长正文头部内容可搜', () => assert.deepStrictEqual(search('needle-head').ids, [mLong]));
ok('超长正文 20k 之后的内容不入索引（已知限制）', () => assert.deepStrictEqual(search('needle-tail').ids, []));

// 10) LIKE 通配符被转义，不会变成「匹配全部」
ok('百分号按字面匹配', () => assert.deepStrictEqual(search('%').ids, []));
ok('下划线按字面匹配', () => assert.deepStrictEqual(search('_').ids, []));

// 11) 删除与批量清理后索引同步（幽灵邮件清理路径）
purge.purgeMessagesWithFiles([mOther]);
ok('purge 后邮件已删除', () => assert.strictEqual(db.select().from(messages).all().length, 2));
ok('purge 后索引不再命中被删邮件', () => assert.deepStrictEqual(search('lunch').ids, []));
ok('purge 后索引条数与邮件数一致', () => {
  const row = sqlite.prepare('SELECT count(*) AS n FROM messages_fts').get();
  assert.strictEqual(row.n, 2);
});

// 12) 重建索引（索引与表被人为改乱的兜底）
ok('rebuildFts 返回邮件总数', () => assert.strictEqual(rebuildFts(sqlite), 2));
ok('重建后搜索仍正确', () => assert.deepStrictEqual(search('Renamed').ids, [mReport]));

// 13) 匹配片段（只看正文/摘要，主题命中不额外生成片段——列表里已经显示主题）
ok('片段截取命中位置附近并带省略号', () => {
  const row = db.select().from(messages).where(require('drizzle-orm').eq(messages.id, mReport)).get();
  const snippet = buildMatchSnippet(row, ['oldsnippet']);
  assert.ok(snippet && snippet.includes('oldsnippet'), `实际片段: ${snippet}`);
});
ok('无命中返回 null', () => assert.strictEqual(buildMatchSnippet({ bodyText: 'abc' }, ['zzz']), null));

// 14) 空查询
ok('空查询不抛错且结果为 0', () => assert.deepStrictEqual(search('   ').ids, []));

closeDb();
fs.rmSync(tmp, { recursive: true, force: true });

console.log(process.exitCode === 1 ? '\n存在失败项 ✘' : `\n全部通过（${passed} 项）✔`);
