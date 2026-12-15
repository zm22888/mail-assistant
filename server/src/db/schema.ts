import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const accounts = sqliteTable('accounts', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** M1 仅支持 imap；M4 起支持 pop3 */
  protocol: text('protocol').notNull().default('imap'),
  host: text('host').notNull(),
  port: integer('port').notNull(),
  secure: integer('secure', { mode: 'boolean' }).notNull().default(true),
  acceptInvalidTls: integer('accept_invalid_tls', { mode: 'boolean' }).notNull().default(false),
  username: text('username').notNull(),
  passwordEnc: text('password_enc').notNull(),
  /** 认证方式：password（授权码/密码）| oauth_microsoft（Microsoft Entra XOAUTH2）| oauth_google（Google Gmail XOAUTH2） */
  authType: text('auth_type').notNull().default('password'),
  oauthClientId: text('oauth_client_id'),
  oauthClientSecretEnc: text('oauth_client_secret_enc'),
  oauthTenant: text('oauth_tenant'),
  oauthAccessTokenEnc: text('oauth_access_token_enc'),
  oauthRefreshTokenEnc: text('oauth_refresh_token_enc'),
  oauthExpiresAt: integer('oauth_expires_at'),
  oauthScope: text('oauth_scope'),
  /**
   * 发信（SMTP）配置。host 为空表示该账号尚未配置发信能力。
   * smtp_username 为空时复用上面的 username（QQ / 163 的授权码收发通用）。
   */
  smtpHost: text('smtp_host'),
  smtpPort: integer('smtp_port'),
  smtpSecure: integer('smtp_secure', { mode: 'boolean' }),
  smtpUsername: text('smtp_username'),
  /** 发件人显示名，空则用账号名 */
  fromName: text('from_name'),
  /** 真正的发件地址（企业邮箱登录名常是短名，不能直接当 From） */
  fromAddr: text('from_addr'),
  /**
   * 邮件签名（纯文本，多行）。每个账号各有一份，写新邮件/回复时插到正文末尾
   * （回复时插在引文之前）。为空表示这个账号不加签名。
   */
  signature: text('signature'),
  /** 手动指定的归档文件夹 ID；为空时自动匹配 \Archive 或名为 Archive/归档 的文件夹 */
  archiveFolderId: text('archive_folder_id'),
  /**
   * 中转场景下的 TLS 服务器名：host 指向中转机（如海外 VPS）时，TLS 握手的 SNI
   * 与证书校验仍要用真实服务商域名（如 imap.gmail.com），否则证书对不上。
   * 直连时留空，等价于用 host。
   */
  imapServername: text('imap_servername'),
  smtpServername: text('smtp_servername'),
  /** pending | syncing | ok | error */
  status: text('status').notNull().default('pending'),
  lastError: text('last_error'),
  /** 最近一次所有收信文件夹都成功完成的时间 */
  lastSyncAt: integer('last_sync_at'),
  lastSyncAttemptAt: integer('last_sync_attempt_at'),
  nextSyncAt: integer('next_sync_at'),
  syncErrorKind: text('sync_error_kind', { enum: ['auth', 'network', 'other'] }),
  syncFailureCount: integer('sync_failure_count').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

export const folders = sqliteTable(
  'folders',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    /** IMAP 邮箱完整路径（如 INBOX、Sent） */
    path: text('path').notNull(),
    name: text('name').notNull(),
    specialUse: text('special_use'),
    /** IMAP 层级分隔符：'/'（Dovecot、Gmail）或 '.'（部分 Exchange）。用于建子文件夹与画树 */
    delimiter: text('delimiter'),
    uidValidity: integer('uid_validity').notNull().default(0),
    lastUid: integer('last_uid').notNull().default(0),
    syncedAt: integer('synced_at'),
    /** 该文件夹最近一次同步失败的错误信息（成功后清空） */
    lastError: text('last_error'),
  },
  (t) => [uniqueIndex('folders_account_path').on(t.accountId, t.path)],
);

export const messages = sqliteTable(
  'messages',
  {
    /** 格式：accountId__folderId__uid */
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    folderId: text('folder_id').notNull(),
    /** IMAP 为服务器 UID；POP3 为本地自增序号（POP3 的邮件序号会随删除漂移，不能当身份） */
    uid: integer('uid').notNull(),
    /** POP3 服务器分配的 UIDL；IMAP 账号为 null */
    remoteId: text('remote_id'),
    messageId: text('message_id'),
    subject: text('subject'),
    fromName: text('from_name'),
    fromAddr: text('from_addr'),
    toAddrs: text('to_addrs'),
    date: integer('date'),
    size: integer('size'),
    /** 原始 IMAP flags，JSON 数组 */
    flags: text('flags'),
    seen: integer('seen', { mode: 'boolean' }).notNull().default(false),
    starred: integer('starred', { mode: 'boolean' }).notNull().default(false),
    /** 正文懒加载后生成的摘要 */
    snippet: text('snippet'),
    bodyText: text('body_text'),
    bodyHtml: text('body_html'),
    hasAttachments: integer('has_attachments', { mode: 'boolean' }).notNull().default(false),
    fetchedAt: integer('fetched_at'),
  },
  (t) => [
    uniqueIndex('messages_unique').on(t.accountId, t.folderId, t.uid),
    index('messages_date_idx').on(t.date),
    index('messages_folder_idx').on(t.folderId),
  ],
);

export const attachments = sqliteTable(
  'attachments',
  {
    id: text('id').primaryKey(),
    messageId: text('message_id').notNull(),
    filename: text('filename'),
    contentType: text('content_type'),
    size: integer('size'),
    /** 相对 attachmentDir 的存储路径 */
    path: text('path').notNull(),
  },
  (t) => [index('attachments_message_idx').on(t.messageId)],
);

export type AccountRow = typeof accounts.$inferSelect;
export type FolderRow = typeof folders.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type AttachmentRow = typeof attachments.$inferSelect;

/** 写作器草稿（发送成功后删除） */
export const drafts = sqliteTable(
  'drafts',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    toAddrs: text('to_addrs'),
    ccAddrs: text('cc_addrs'),
    bccAddrs: text('bcc_addrs'),
    subject: text('subject'),
    bodyText: text('body_text'),
    bodyHtml: text('body_html'),
    inReplyTo: text('in_reply_to'),
    refs: text('refs'),
    /** JSON 数组：[{ filename, contentType, size, path }] */
    attachments: text('attachments'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('drafts_updated_idx').on(t.updatedAt)],
);

/** 发信记录：id = 客户端 clientKey，主键唯一即幂等（网络重试不会重复投递） */
export const sends = sqliteTable('sends', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  messageId: text('message_id'),
  subject: text('subject'),
  draftId: text('draft_id'),
  uploadIds: text('upload_ids'),
  copy: text('copy'),
  cleanupPending: integer('cleanup_pending', { mode: 'boolean' }).notNull().default(false),
  status: text('status', { enum: ['sending', 'sent', 'failed', 'unknown'] }).notNull().default('sending'),
  error: text('error'),
  createdAt: integer('created_at').notNull(),
  finishedAt: integer('finished_at'),
});

export type DraftRow = typeof drafts.$inferSelect;
export type SendRow = typeof sends.$inferSelect;

/** 全局应用配置（KV 存储，敏感项用 AES-256-GCM 加密后写入 value） */
export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** 通知去重日志：按 RFC Message-ID 或本地邮件 ID 记录，防止重启或 UIDVALIDITY 重建重复推送 */
export const notifyLog = sqliteTable(
  'notify_log',
  {
    dedupeKey: text('dedupe_key').primaryKey(),
    accountId: text('account_id').notNull(),
    messageId: text('message_id'),
    title: text('title').notNull(),
    body: text('body'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('notify_log_created_idx').on(t.createdAt)],
);

export type AppSettingRow = typeof appSettings.$inferSelect;
export type NotifyLogRow = typeof notifyLog.$inferSelect;

/** 每日晨报（AI 汇总 / 本地规则汇总历史记录） */
export const briefings = sqliteTable(
  'briefings',
  {
    id: text('id').primaryKey(),
    /** 本地日期键，形如 2026-12-15（用于每日定时去重） */
    dateKey: text('date_key').notNull(),
    /** manual | schedule */
    trigger: text('trigger', { enum: ['manual', 'schedule'] }).notNull().default('manual'),
    /** llm | local */
    mode: text('mode', { enum: ['llm', 'local'] }).notNull().default('llm'),
    model: text('model'),
    windowHours: integer('window_hours').notNull().default(24),
    sinceAt: integer('since_at').notNull(),
    untilAt: integer('until_at').notNull(),
    messageCount: integer('message_count').notNull().default(0),
    unreadCount: integer('unread_count').notNull().default(0),
    headline: text('headline').notNull(),
    contentJson: text('content_json').notNull(),
    contentMarkdown: text('content_markdown').notNull(),
    pushed: integer('pushed', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('briefings_created_idx').on(t.createdAt), index('briefings_date_idx').on(t.dateKey)],
);

export type BriefingRow = typeof briefings.$inferSelect;
