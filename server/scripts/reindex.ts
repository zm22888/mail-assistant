/**
 * 重建全文索引（FTS5）。
 *
 * 索引由触发器自动维护，正常情况不需要手动执行；以下情形才需要：
 *  - 换过分词器（例如从 unicode61 改到 trigram）；
 *  - 用外部工具直接改过 messages 表；
 *  - 怀疑索引与邮件表不一致。
 *
 * 用法：npm run reindex（作用于当前 DATA_DIR）
 */
const { sqlite, closeDb } = require('../src/db/index');
const { rebuildFts } = require('../src/db/fts');

const n = rebuildFts(sqlite);
const total = sqlite.prepare('SELECT count(*) AS n FROM messages_fts').get().n;
console.log(`已重建全文索引：${n} 封邮件，索引条数 ${total}`);
closeDb();
