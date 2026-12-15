import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { config } from '../config';
import * as schema from './schema';
import { initFts } from './fts';

export const sqlite = new Database(config.dbFile);
sqlite.pragma('journal_mode = WAL');
sqlite.pragma('foreign_keys = ON');

sqlite.exec(`
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT 'imap',
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  secure INTEGER NOT NULL DEFAULT 1,
  accept_invalid_tls INTEGER NOT NULL DEFAULT 0,
  username TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  last_error TEXT,
  last_sync_at INTEGER,
  last_sync_attempt_at INTEGER,
  next_sync_at INTEGER,
  sync_error_kind TEXT,
  sync_failure_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  special_use TEXT,
  uid_validity INTEGER NOT NULL DEFAULT 0,
  last_uid INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER,
  last_error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS folders_account_path ON folders(account_id, path);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  uid INTEGER NOT NULL,
  remote_id TEXT,
  message_id TEXT,
  subject TEXT,
  from_name TEXT,
  from_addr TEXT,
  to_addrs TEXT,
  date INTEGER,
  size INTEGER,
  flags TEXT,
  seen INTEGER NOT NULL DEFAULT 0,
  starred INTEGER NOT NULL DEFAULT 0,
  snippet TEXT,
  body_text TEXT,
  body_html TEXT,
  has_attachments INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_unique ON messages(account_id, folder_id, uid);
CREATE INDEX IF NOT EXISTS messages_date_idx ON messages(date);
CREATE INDEX IF NOT EXISTS messages_folder_idx ON messages(folder_id);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL,
  filename TEXT,
  content_type TEXT,
  size INTEGER,
  path TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS attachments_message_idx ON attachments(message_id);

-- 草稿：写作器自动保存的内容，发送成功后删除
CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  to_addrs TEXT,
  cc_addrs TEXT,
  bcc_addrs TEXT,
  subject TEXT,
  body_text TEXT,
  body_html TEXT,
  in_reply_to TEXT,
  refs TEXT,
  attachments TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS drafts_updated_idx ON drafts(updated_at);

-- 发信记录：id 用客户端传来的 clientKey，靠主键唯一实现幂等（重试不会重复投递）
CREATE TABLE IF NOT EXISTS sends (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  message_id TEXT,
  subject TEXT,
  draft_id TEXT,
  upload_ids TEXT,
  copy TEXT,
  cleanup_pending INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'sending',
  error TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);

-- 应用级配置（通知推送等）
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 通知去重日志
CREATE TABLE IF NOT EXISTS notify_log (
  dedupe_key TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  message_id TEXT,
  title TEXT NOT NULL,
  body TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notify_log_created_idx ON notify_log(created_at);

-- 每日晨报（AI 汇总历史）
CREATE TABLE IF NOT EXISTS briefings (
  id TEXT PRIMARY KEY,
  date_key TEXT NOT NULL,
  trigger TEXT NOT NULL DEFAULT 'manual',
  mode TEXT NOT NULL DEFAULT 'llm',
  model TEXT,
  window_hours INTEGER NOT NULL DEFAULT 24,
  since_at INTEGER NOT NULL,
  until_at INTEGER NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  unread_count INTEGER NOT NULL DEFAULT 0,
  headline TEXT NOT NULL,
  content_json TEXT NOT NULL,
  content_markdown TEXT NOT NULL,
  pushed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS briefings_created_idx ON briefings(created_at);
CREATE INDEX IF NOT EXISTS briefings_date_idx ON briefings(date_key);
`);

const sendColumns = new Set(sqlite.prepare<[], { name: string }>('PRAGMA table_info(sends)').all().map((row) => row.name));
for (const [name, declaration] of [
  ['subject', 'TEXT'],
  ['draft_id', 'TEXT'],
  ['upload_ids', 'TEXT'],
  ['copy', 'TEXT'],
  ['cleanup_pending', 'INTEGER NOT NULL DEFAULT 0'],
]) {
  if (!sendColumns.has(name)) sqlite.exec(`ALTER TABLE sends ADD COLUMN ${name} ${declaration}`);
}
sqlite.exec('CREATE INDEX IF NOT EXISTS sends_draft_idx ON sends(draft_id, created_at)');

const accountColumns = new Set(sqlite.prepare<[], { name: string }>('PRAGMA table_info(accounts)').all().map((row) => row.name));
sqlite.transaction(() => {
  for (const [name, declaration] of [
    ['last_sync_attempt_at', 'INTEGER'],
    ['next_sync_at', 'INTEGER'],
    ['sync_error_kind', 'TEXT'],
    ['sync_failure_count', 'INTEGER NOT NULL DEFAULT 0'],
  ]) {
    if (!accountColumns.has(name)) sqlite.exec(`ALTER TABLE accounts ADD COLUMN ${name} ${declaration}`);
  }
  if (!accountColumns.has('last_sync_attempt_at')) {
    // 旧版失败也会写 last_sync_at，只有最近一轮明确成功的账号可沿用这个时间。
    sqlite.exec(`
      UPDATE accounts SET last_sync_attempt_at = last_sync_at;
      UPDATE accounts SET last_sync_at = NULL WHERE status <> 'ok';
    `);
  }
})();

// 早期版本的库没有 folders.last_error，补上（已存在则忽略）
try {
  sqlite.exec('ALTER TABLE folders ADD COLUMN last_error TEXT');
} catch {
  /* 列已存在 */
}

// M4：POP3 账号用服务器 UIDL 去重（IMAP 账号该列为 null），早期库需要补列
try {
  sqlite.exec('ALTER TABLE messages ADD COLUMN remote_id TEXT');
} catch {
  /* 列已存在 */
}
// 部分唯一索引：同一文件夹内 UIDL 不可重复，但 IMAP 邮件的 remote_id 全为 null，不受约束
sqlite.exec(
  'CREATE UNIQUE INDEX IF NOT EXISTS messages_remote_unique ON messages(folder_id, remote_id) WHERE remote_id IS NOT NULL',
);

// M6（发信）：账号补 SMTP 配置。smtp_username 为空表示复用 username（QQ/163 的授权码两边通用）
// from_addr：真正的发件地址。企业邮箱的登录名常常是「alice」这种短名，不是邮箱地址，
// 直接拿 username 当 From 会被服务器拒收，所以要单独存一列。
for (const ddl of [
  'ALTER TABLE accounts ADD COLUMN smtp_host TEXT',
  'ALTER TABLE accounts ADD COLUMN smtp_port INTEGER',
  'ALTER TABLE accounts ADD COLUMN smtp_secure INTEGER',
  'ALTER TABLE accounts ADD COLUMN smtp_username TEXT',
  'ALTER TABLE accounts ADD COLUMN from_name TEXT',
  'ALTER TABLE accounts ADD COLUMN from_addr TEXT',
  // 中转（relay）：host 填中转机地址时，TLS 仍要校验真实服务商的名字，否则握手会
  // 因为证书 CN 不匹配而失败。普通直连留空即可。
  'ALTER TABLE accounts ADD COLUMN imap_servername TEXT',
  'ALTER TABLE accounts ADD COLUMN smtp_servername TEXT',
  // IMAP 层级分隔符（'/' 或 '.'），建子文件夹与在侧栏画树都要用
  'ALTER TABLE folders ADD COLUMN delimiter TEXT',
  // 每个账号一份邮件签名（纯文本）。老库补列后默认 NULL，等于「没签名」，不影响发信
  'ALTER TABLE accounts ADD COLUMN signature TEXT',
  // 手动指定的归档目标文件夹 ID；为空时按 \Archive 或名称自动识别
  'ALTER TABLE accounts ADD COLUMN archive_folder_id TEXT',
  // Stage 3（OAuth2）：支持 Outlook 等现代认证（XOAUTH2），老账号默认 password
  "ALTER TABLE accounts ADD COLUMN auth_type TEXT NOT NULL DEFAULT 'password'",
  'ALTER TABLE accounts ADD COLUMN oauth_client_id TEXT',
  'ALTER TABLE accounts ADD COLUMN oauth_client_secret_enc TEXT',
  'ALTER TABLE accounts ADD COLUMN oauth_tenant TEXT',
  'ALTER TABLE accounts ADD COLUMN oauth_access_token_enc TEXT',
  'ALTER TABLE accounts ADD COLUMN oauth_refresh_token_enc TEXT',
  'ALTER TABLE accounts ADD COLUMN oauth_expires_at INTEGER',
  'ALTER TABLE accounts ADD COLUMN oauth_scope TEXT',
]) {
  try {
    sqlite.exec(ddl);
  } catch {
    /* 列已存在 */
  }
}

// 全文索引（FTS5 不可用时只告警，/api/search 自动退回 LIKE）
export const ftsEnabled = initFts(sqlite);

export const db = drizzle(sqlite, { schema });

export function closeDb(): void {
  sqlite.close();
}
