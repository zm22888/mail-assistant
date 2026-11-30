/**
 * SQLite FTS5 全文索引。
 *
 * 分词器选 `trigram` 而不是默认的 `unicode61`：unicode61 不切分中文，整段中文会被当成
 * 一个超长 token，"搜索中文邮件"实际永远匹配不到。trigram 把文本按三字符滑窗建索引，
 * 中英文都支持子串匹配（代价：查询词至少 3 个字符，2 字中文词由上层回退到 LIKE）。
 *
 * 索引表用 external content 模式（content='messages'），正文不重复存储；
 * 由触发器保证增删改同步，其中 UPDATE 触发器限定 `UPDATE OF` 受索引的列，
 * 避免同步引擎更新 seen/starred 时把整篇正文重新索引一遍。
 */
import type Database from 'better-sqlite3';

/** 建索引的列（顺序即 bm25 权重顺序，改动需同步 FTS_DDL 与 BM25_WEIGHTS） */
const FTS_COLUMNS = ['subject', 'from_name', 'from_addr', 'to_addrs', 'snippet', 'body_text'] as const;

/** 正文只索引前 N 个字符：邮件正文常带整段 HTML 转文本，全量索引会让 trigram 索引膨胀数倍 */
const BODY_CHARS = 20_000;

/** bm25 权重：主题 > 发件人 > 收件人/摘要 > 正文 */
const BM25_WEIGHTS = '8.0, 4.0, 4.0, 2.0, 2.0, 1.0';

const COL_LIST = FTS_COLUMNS.join(', ');
const NEW_COLS = FTS_COLUMNS.map((c) => `new.${c}`).join(', ');
const OLD_COLS = FTS_COLUMNS.map((c) => `old.${c}`).join(', ');

/** 正文列在触发器里统一截断，读和写保持一致，'delete' 才能对上索引里的原值 */
function colExpr(prefix: 'new' | 'old'): string {
  return FTS_COLUMNS.map((c) =>
    c === 'body_text' ? `substr(${prefix}.${c}, 1, ${BODY_CHARS})` : `${prefix}.${c}`,
  ).join(', ');
}

const FTS_DDL = `
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  ${COL_LIST},
  content='messages',
  content_rowid='rowid',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS messages_fts_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, ${COL_LIST}) VALUES (new.rowid, ${colExpr('new')});
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, ${COL_LIST})
  VALUES ('delete', old.rowid, ${colExpr('old')});
END;

CREATE TRIGGER IF NOT EXISTS messages_fts_au AFTER UPDATE OF ${COL_LIST} ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, ${COL_LIST})
  VALUES ('delete', old.rowid, ${colExpr('old')});
  INSERT INTO messages_fts(rowid, ${COL_LIST}) VALUES (new.rowid, ${colExpr('new')});
END;
`;

/** 创建索引表与触发器；表是本次新建时按现有邮件回填一次。返回 FTS5 是否可用 */
export function initFts(database: Database.Database): boolean {
  try {
    const existed = !!database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
      .get();
    database.exec(FTS_DDL);
    if (!existed) {
      const n = database.prepare('SELECT count(*) AS n FROM messages').get() as { n: number };
      if (n.n > 0) {
        database.exec("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')");
        console.log(`[fts] 已为 ${n.n} 封存量邮件建立全文索引`);
      }
    }
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[fts] 全文索引不可用，搜索将退回 LIKE：${msg}`);
    return false;
  }
}

/** 强制重建索引（索引与邮件表不一致、或换了分词器时使用） */
export function rebuildFts(database: Database.Database): number {
  database.prepare("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')").run();
  const n = database.prepare('SELECT count(*) AS n FROM messages').get() as { n: number };
  return n.n;
}

function hasFts(database: Database.Database): boolean {
  try {
    return !!database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
      .get();
  } catch {
    return false;
  }
}

// ---------- 查询 ----------

interface SearchScope {
  accountId?: string;
  folderId?: string;
  unreadOnly?: boolean;
  starred?: boolean;
  sentOnly?: boolean;
}

export interface SearchOptions extends SearchScope {
  q: string;
  page?: number;
  pageSize?: number;
  snapshot?: boolean;
}

export interface SearchOutcome {
  total: number;
  ids: string[];
  /** fts：全文索引；like：整句回退；mixed：索引 + 短词 LIKE 追加过滤 */
  mode: 'fts' | 'like' | 'mixed';
  terms: string[];
}

/** LIKE 里需要转义的通配符，配合 ESCAPE '\' 使用 */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

/** LIKE 回退的匹配列：主题/发件人/收件人/摘要/正文 */
const LIKE_COLUMNS = ['subject', 'from_name', 'from_addr', 'to_addrs', 'snippet', 'body_text'] as const;

function likeGroupSql(): string {
  return `(${LIKE_COLUMNS.map((c) => `m.${c} LIKE ? ESCAPE '\\'`).join(' OR ')})`;
}

/** 查询词切分：按空白分词，去重、限制数量与长度（LIMIT 便于把复杂输入挡在 SQL 之外） */
function splitTerms(q: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of q.replace(/[\u0000-\u001f]/g, ' ').split(/\s+/)) {
    const t = raw.trim().slice(0, 64);
    if (!t) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
    if (out.length >= 8) break;
  }
  return out;
}

const charLen = (s: string): number => [...s].length;

function applySearchScope(opts: SearchScope, where: string[], params: unknown[]): void {
  if (opts.accountId) {
    where.push('m.account_id = ?');
    params.push(opts.accountId);
  }
  if (opts.folderId) {
    where.push('m.folder_id = ?');
    params.push(opts.folderId);
  }
  if (opts.unreadOnly) where.push('m.seen = 0');
  if (opts.starred) where.push('m.starred = 1');
  if (opts.sentOnly) where.push("m.folder_id IN (SELECT id FROM folders WHERE lower(coalesce(special_use,'')) LIKE '%sent%')");
}

export function searchCoverage(database: Database.Database, scope: SearchScope) {
  const where: string[] = [];
  const params: unknown[] = [];
  applySearchScope(scope, where, params);
  return database.prepare(`
    SELECT count(*) AS total, count(m.fetched_at) AS loaded
    FROM messages m ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
  `).get(...params) as { total: number; loaded: number };
}

/**
 * 执行搜索，返回按相关度排序的邮件 id（再由调用方取完整行，保证序列化逻辑只有一处）。
 *
 * trigram 分词要求每个查询词至少 3 个字符，因此：
 * - 所有词都 ≥3 字 → 走 FTS（bm25 排序）；
 * - 含 <3 字的词（如中文两字词）→ 该词改用 LIKE 追加过滤（索引里没有这样的 token）；
 * - 全部词都 <3 字 → 整句退化成 LIKE，按时间排序。
 */
export function searchMessages(database: Database.Database, opts: SearchOptions): SearchOutcome {
  const terms = splitTerms(opts.q);
  const pageSize = Math.min(Math.max(opts.pageSize ?? 30, 1), 100);
  const page = Math.max(opts.page ?? 0, 0);
  if (terms.length === 0) return { total: 0, ids: [], mode: 'like', terms };

  const ftsTerms = terms.filter((t) => charLen(t) >= 3);
  const shortTerms = terms.filter((t) => charLen(t) < 3);
  const useFts = ftsTerms.length > 0 && hasFts(database);

  const params: unknown[] = [];
  const where: string[] = [];
  let from = 'FROM messages m';
  let order = 'ORDER BY m.date DESC, m.id DESC';

  if (useFts) {
    from = 'FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid';
    // 每个词用双引号包成短语，内部引号成对转义，用户输入不会被当成 FTS 语法
    const matchExpr = ftsTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
    where.push('messages_fts MATCH ?');
    params.push(matchExpr);
    order = `ORDER BY bm25(messages_fts, ${BM25_WEIGHTS}) ASC, m.date DESC, m.id DESC`;
    for (const t of shortTerms) {
      where.push(likeGroupSql());
      for (let i = 0; i < LIKE_COLUMNS.length; i += 1) params.push(likePattern(t));
    }
  } else {
    for (const t of terms) {
      where.push(likeGroupSql());
      for (let i = 0; i < LIKE_COLUMNS.length; i += 1) params.push(likePattern(t));
    }
  }

  applySearchScope(opts, where, params);

  const whereSql = `WHERE ${where.join(' AND ')}`;
  const select = `SELECT m.id ${from} ${whereSql} ${order}`;
  const mode: SearchOutcome['mode'] = useFts ? (shortTerms.length > 0 ? 'mixed' : 'fts') : 'like';
  if (opts.snapshot) {
    const ids = database.prepare(select).pluck().all(...params) as string[];
    return { total: ids.length, ids, mode, terms };
  }
  const countRow = database.prepare(`SELECT count(*) AS n ${from} ${whereSql}`).get(...params) as { n: number };
  const ids = database.prepare(`${select} LIMIT ? OFFSET ?`).pluck().all(...params, pageSize, page * pageSize) as string[];
  return { total: Number(countRow?.n ?? 0), ids, mode, terms };
}

/**
 * 给搜索结果生成一段带上下文的匹配片段：优先正文命中位置，其次主题/发件人。
 * 前端直接展示纯文本（不注入 HTML 高亮），避免在客户端处理富文本渲染。
 */
export function buildMatchSnippet(
  row: { subject?: string | null; fromName?: string | null; fromAddr?: string | null; snippet?: string | null; bodyText?: string | null },
  terms: string[],
): string | null {
  const candidates: { text: string; radius: number }[] = [
    { text: row.bodyText || '', radius: 60 },
    { text: row.snippet || '', radius: 60 },
  ];
  for (const c of candidates) {
    if (!c.text) continue;
    const lower = c.text.toLowerCase();
    for (const t of terms) {
      const at = lower.indexOf(t.toLowerCase());
      if (at < 0) continue;
      const start = Math.max(0, at - c.radius);
      const end = Math.min(c.text.length, at + t.length + c.radius);
      const slice = c.text.slice(start, end).replace(/\s+/g, ' ').trim();
      return `${start > 0 ? '…' : ''}${slice}${end < c.text.length ? '…' : ''}`;
    }
  }
  return null;
}
