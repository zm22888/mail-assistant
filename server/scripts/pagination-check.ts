/** API 分页回归，使用临时 SQLite 和模拟邮件。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-pagination-'));
process.env.DATA_DIR = tmp;
process.env.APP_TOKEN = 'pagination-test';

const { db, sqlite, closeDb } = require('../src/db');
const { accounts, drafts, folders, messages } = require('../src/db/schema');
const { api } = require('../src/api/routes');
const { searchMessages } = require('../src/db/fts');

const accountId = 'pagination-account';
const folderId = 'pagination-inbox';
const sentId = 'pagination-sent';
const pageSize = 50;

function seedMessage(uid: number, folder = folderId, patch = {}) {
  const id = `mail-${String(uid).padStart(5, '0')}`;
  db.insert(messages).values({
    id, accountId, folderId: folder, uid,
    subject: '项目报告和发票',
    date: uid < 8 ? null : Math.floor(uid / 3),
    starred: uid % 3 === 0,
    bodyText: uid % 2 === 0 ? '归档凭证的详细正文' : null,
    fetchedAt: uid % 2 === 0 ? 1000 : null,
    ...patch,
  }).run();
  return id;
}

async function request(endpoint: string, params: Record<string, string | number>) {
  const query = new URLSearchParams(Object.entries(params).map(([key, value]) => [key, String(value)]));
  const res = await api.request(`${endpoint}?${query}`, { headers: { Authorization: 'Bearer pagination-test' } });
  return { status: res.status, data: await res.json() };
}

async function page(endpoint: string, params: Record<string, string | number>, cursor = 'start') {
  const res = await request(endpoint, { ...params, pageSize, cursor });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  return res.data;
}

async function rest(endpoint: string, params: Record<string, string | number>, first: any) {
  const ids: string[] = [];
  const cursors = new Set<string>();
  let result = first;
  for (;;) {
    ids.push(...result.items.map((item: { id: string }) => item.id));
    if (!result.nextCursor) return ids;
    assert.ok(!cursors.has(result.nextCursor), '同一个分页游标不应重复返回');
    cursors.add(result.nextCursor);
    result = await page(endpoint, params, result.nextCursor);
  }
}

async function main() {
  db.insert(accounts).values({
    id: accountId, name: '分页测试', username: 'pagination@example.com', host: 'localhost', port: 993,
    secure: true, passwordEnc: 'placeholder', createdAt: 1000,
  }).run();
  db.insert(folders).values([
    { id: folderId, accountId, path: 'INBOX', name: '收件箱' },
    { id: sentId, accountId, path: 'Sent', name: '已发送', specialUse: '\\Sent' },
  ]).run();

  sqlite.transaction(() => {
    for (let uid = 1; uid <= 163; uid += 1) {
      seedMessage(uid);
      db.insert(drafts).values({ id: `draft-${uid}`, accountId, createdAt: 1, updatedAt: Math.floor(uid / 3) }).run();
    }
    seedMessage(164, sentId);
  })();

  const listScope = { accountId, folderId, view: 'all' };
  const searchScope = { q: '项目报告 发票', accountId, folderId };
  const firstList = await page('/messages', listScope);
  const firstSearch = await page('/search', searchScope);
  const oldListIds = [...Array(163)].map((_, i) => `mail-${String(163 - i).padStart(5, '0')}`);
  const expectedSearch = searchMessages(sqlite, { ...searchScope, snapshot: true }).ids;

  seedMessage(165, folderId, { date: 10000 });
  const legacyPage = await request('/messages', { ...listScope, page: 1, pageSize });
  assert.equal(legacyPage.data.items[0].id, firstList.items.at(-1).id, '插入新邮件后偏移分页会重复一项');
  assert.deepEqual(await rest('/messages', listScope, firstList), oldListIds);
  assert.equal((await page('/messages', listScope)).items[0].id, 'mail-00165');
  console.log('PASS  邮件列表跨四页，插入新信后保持续页顺序（同日期和空日期）');

  assert.equal(firstSearch.mode, 'mixed');
  assert.deepEqual(firstSearch.coverage, { loaded: 81, total: 163 });
  assert.deepEqual(await rest('/search', searchScope, firstSearch), expectedSearch);
  assert.equal((await page('/search', searchScope)).total, 164);
  assert.equal((await request('/search', { ...searchScope, q: '发票', pageSize, cursor: firstSearch.nextCursor })).status, 409);
  console.log('PASS  搜索跨四页，新增匹配不会改变初始排序，切换搜索范围拒绝旧游标');

  const starred = await page('/search', { ...searchScope, starred: '1' });
  assert.equal(starred.total, 55);
  assert.ok(starred.items.every((item: { starred: boolean }) => item.starred));
  assert.equal((await page('/search', { q: '发票', view: 'sent' })).total, 1);
  assert.equal((await page('/search', { ...searchScope, accountId: 'missing' })).total, 0);
  console.log('PASS  搜索保留账号、文件夹、星标和已发送筛选，正文覆盖范围随筛选更新');

  const draftScope = { view: 'drafts' };
  const firstDraft = await page('/messages', draftScope);
  const draftIds = await rest('/messages', draftScope, firstDraft);
  assert.equal(new Set(draftIds).size, 163);
  assert.equal(draftIds.length, 163);
  console.log('PASS  草稿跨四页且没有遗漏或重复');

  if (process.env.PAGINATION_BENCHMARK === '1') {
    sqlite.transaction(() => {
      for (let uid = 200; uid < 10200; uid += 1) {
        seedMessage(uid, folderId, { subject: uid % 4 ? '事项通知' : '项目报告和发票', bodyText: '普通邮件正文。'.repeat(36) });
      }
    })();
    for (const q of ['发票', '项目报告 发票']) {
      const timings = [];
      for (let i = 0; i < 5; i += 1) {
        const start = performance.now();
        await page('/search', { ...searchScope, q });
        timings.push(performance.now() - start);
      }
      const median = timings.sort((a, b) => a - b)[2];
      console.log(`BENCH  ${q} 10000 封模拟邮件首屏中位数 ${median.toFixed(1)} ms`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
}).finally(() => {
  closeDb();
  fs.rmSync(tmp, { recursive: true, force: true });
});
