/** 与后端 API 对应的类型与客户端封装（三端共用） */
import AsyncStorage from '@react-native-async-storage/async-storage';

export interface Settings {
  baseUrl: string;
  token: string;
}

export interface SyncState {
  id: string;
  status: string;
  lastError?: string | null;
  lastSyncAt?: number | null;
  lastSyncAttemptAt?: number | null;
  nextSyncAt?: number | null;
  syncErrorKind?: 'auth' | 'network' | 'other' | null;
  failedFolders?: { id: string; name: string; error: string | null }[];
}

export interface Account extends SyncState {
  name: string;
  protocol: string;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  unread: number;
  /** 认证方式：password（默认）、oauth_microsoft（Outlook）或 oauth_google（Gmail） */
  authType?: 'password' | 'oauth_microsoft' | 'oauth_google';
  oauthClientId?: string | null;
  oauthTenant?: string | null;
  oauthExpiresAt?: number | null;
  hasRefreshToken?: boolean;
  hasOAuthClientSecret?: boolean;
  /** 发信（SMTP）配置，未填写则 smtpHost 为空、canSend 为 false */
  smtpHost?: string | null;
  smtpPort?: number | null;
  smtpSecure?: boolean | null;
  smtpUsername?: string | null;
  fromName?: string | null;
  canSend?: boolean;
  /** 实际用作 From 的发件地址（后端会把推断值也算进来） */
  fromAddr?: string | null;
  /** 邮件签名（纯文本，多行）。写新邮件/回复时插到正文里，为空表示不加签名 */
  signature?: string | null;
  /** 手动指定的归档文件夹 ID；为空表示自动识别 */
  archiveFolderId?: string | null;
  /** 后端推断的发件地址建议值 */
  fromAddrGuess?: string | null;
  /** 后端按邮箱域名推断的发信参数，供「还没配发信」的账号做预填建议 */
  smtpGuess?: { host: string; port: number; secure: boolean; known: boolean } | null;
  /**
   * 中转场景的 TLS 服务器名：host 指向中转机时，用它指定真实服务商域名
   * （如 imap.gmail.com / smtp.gmail.com）。直连为 null。
   */
  imapServername?: string | null;
  smtpServername?: string | null;
}

export interface Message {
  id: string;
  accountId: string;
  folderId: string;
  uid: number;
  subject: string | null;
  fromName: string | null;
  fromAddr: string | null;
  toAddrs?: string | null;
  /** 抄送/密送：全部回复时要带上 */
  ccAddrs?: string | null;
  bccAddrs?: string | null;
  date: number | null;
  seen: boolean;
  starred: boolean;
  snippet: string | null;
  hasAttachments: boolean;
  size?: number | null;
  bodyText?: string | null;
  bodyHtml?: string | null;
  messageId?: string | null;
  /** 已发送视图里显示「发给 xxx」，草稿视图里显示账号名 */
  listLabel?: string | null;
  /** 草稿项（id 形如 draft:<id>，点开是写作器而不是阅读页） */
  draft?: boolean;
}

/** 列表视图：收件箱 / 已发送 / 草稿 / 全部 */
export type MailView = 'inbox' | 'sent' | 'drafts' | 'all';

/** 邮箱文件夹（含未读数，侧边栏画树用） */
export interface Folder {
  id: string;
  accountId: string;
  /** IMAP 完整路径，如 `工作/项目A` */
  path: string;
  /** 最后一段显示名 */
  name: string;
  specialUse?: string | null;
  /** 层级分隔符，'/' 或 '.' */
  delimiter?: string | null;
  uidValidity?: number;
  lastUid?: number;
  syncedAt?: number | null;
  lastError?: string | null;
  /** 该文件夹的邮件总数 / 未读数 */
  total?: number;
  unread?: number;
}

/** 批量操作的动作 */
export type BatchAction = 'seen' | 'unseen' | 'star' | 'unstar' | 'trash' | 'archive' | 'move';

export interface BatchResult {
  ok: boolean;
  updated: number;
  synced: number;
  moved: number;
  drafts: number;
  warning?: string;
}

/** 已上传的附件引用（发送与草稿都复用） */
export interface UploadRef {
  uploadId: string;
  storedName: string;
  filename: string;
  contentType?: string;
  size?: number;
}

export interface Draft {
  id: string;
  accountId: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  text: string;
  html: string;
  inReplyTo?: string | null;
  references: string[];
  attachments: UploadRef[];
  createdAt: number;
  updatedAt: number;
  sendAttempt?: SendAttempt;
}

export interface SendInput {
  accountId: string;
  clientKey: string;
  draftId?: string;
  draftUpdatedAt?: number;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  text: string;
  html?: string;
  inReplyTo?: string | null;
  references?: string[];
  attachments?: UploadRef[];
}

export interface SendResult {
  ok: boolean;
  duplicate?: boolean;
  messageId: string;
  size?: number;
  copy?: { stored: boolean; folderPath?: string; localId?: string; warning?: string };
  warning?: string;
}

export interface SendAttempt {
  clientKey: string;
  status: 'sending' | 'sent' | 'failed' | 'unknown';
  messageId: string | null;
  error: string | null;
  copy?: SendResult['copy'];
  warning?: string;
}

export interface SendHistoryItem extends SendAttempt {
  subject: string | null;
  createdAt: number;
}

export interface ContactHint {
  name: string | null;
  address: string;
  count: number;
}

export interface Attachment {
  id: string;
  messageId: string;
  filename: string | null;
  contentType: string | null;
  size: number | null;
}

export interface MessageDetail extends Message {
  attachments: Attachment[];
}

/** 搜索结果：match 是正文命中的上下文片段（仅主题/发件人命中时为 null） */
export interface SearchHit extends Message {
  match: string | null;
}

export interface SearchResult {
  q: string;
  total: number;
  page: number;
  pageSize: number;
  /** fts：全文索引；like：整句回退；mixed：索引 + 短词过滤 */
  mode: string;
  nextCursor?: string | null;
  coverage?: { total: number; loaded: number };
  items: SearchHit[];
}

export interface NewAccountInput {
  name?: string;
  protocol?: 'imap' | 'pop3';
  host: string;
  port?: number;
  secure?: boolean;
  acceptInvalidTls?: boolean;
  username: string;
  password: string;
  /** 发信参数：不填由后端按域名推断 */
  smtpHost?: string;
  smtpPort?: number;
  smtpSecure?: boolean;
  smtpUsername?: string;
  fromName?: string;
  /** 发件地址：留空由后端按「登录名 + 收信域名」推断 */
  fromAddr?: string;
  /** 邮件签名（纯文本）；空串表示不加签名 */
  signature?: string;
  /** 手动指定的归档文件夹 ID；传 null 或空串恢复自动识别 */
  archiveFolderId?: string | null;
  testSmtp?: boolean;
  /** 走中转时的 TLS 服务器名（真实服务商域名），直连不填 */
  imapServername?: string;
  smtpServername?: string;
}

/** 导出的账号配置文件（结构由后端 buildExport 生成） */
export interface AccountExport {
  app: string;
  kind: string;
  version: number;
  exportedAt: string;
  count: number;
  /** true 时 accounts 不存在，内容在 cipher 里 */
  encrypted: boolean;
  notice: string;
  accounts?: unknown[];
  cipher?: unknown;
  /** 导出时不宜中断整件事的问题，如某个账号授权码解不开 */
  warnings?: string[];
}

export interface ImportResult {
  ok: boolean;
  mode: 'skip' | 'overwrite';
  encrypted: boolean;
  total: number;
  added: string[];
  updated: string[];
  skipped: { name: string; reason: string }[];
  failed: { name: string; reason: string }[];
  accounts: Account[];
}

export interface NotificationSettings {
  enabled: boolean;
  desktopEnabled: boolean;
  barkUrl: string;
  webhookUrl: string;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  accountIds: string[] | null;
  mergeThreshold: number;
}

export interface NotifyEvent {
  seq: number;
  createdAt: number;
  title: string;
  body: string;
  count: number;
  messageId: string | null;
  accountId: string;
}

export interface LatestNotificationResponse {
  enabled: boolean;
  desktopEnabled: boolean;
  unreadTotal: number;
  event: NotifyEvent | null;
}

export interface MicrosoftDeviceFlowStart {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
  message: string;
}

export type MicrosoftDeviceFlowPoll =
  | { status: 'pending'; interval: number; slowDown?: boolean }
  | { status: 'authorized'; account: Account }
  | { status: 'failed'; error: string };

export interface GoogleOAuthStart {
  flowId: string;
  state: string;
  authUrl: string;
  redirectUri: string;
  expiresIn: number;
}

export type GoogleOAuthPoll =
  | { status: 'pending' }
  | { status: 'authorized'; account: Account }
  | { status: 'failed'; error: string };

export type BriefingMode = 'llm' | 'local';

export interface BriefingSettings {
  enabled: boolean;
  mode: BriefingMode;
  scheduleTime: string;
  windowHours: number;
  onlyUnread: boolean;
  accountIds: string[] | null;
  pushNotify: boolean;
  apiBaseUrl: string;
  model: string;
  customPrompt: string;
  hasApiKey: boolean;
  apiKeyMask: string | null;
}

export interface BriefingSettingsPatch extends Partial<Omit<BriefingSettings, 'hasApiKey' | 'apiKeyMask'>> {
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface BriefingHighlight {
  title: string;
  summary: string;
  priority: 'high' | 'medium' | 'low';
  action?: string | null;
  messageIds: string[];
}

export interface BriefingCategory {
  name: string;
  count: number;
  summary: string;
  messageIds: string[];
}

export interface BriefingRefMessage {
  id: string;
  accountId: string;
  accountName: string;
  subject: string;
  from: string;
  date: number | null;
  seen: boolean;
  starred: boolean;
}

export interface BriefingItem {
  id: string;
  dateKey: string;
  trigger: 'manual' | 'schedule';
  mode: BriefingMode;
  model: string | null;
  windowHours: number;
  sinceAt: number;
  untilAt: number;
  messageCount: number;
  unreadCount: number;
  headline: string;
  highlights: BriefingHighlight[];
  categories: BriefingCategory[];
  references: BriefingRefMessage[];
  warnings?: string[];
  markdown: string;
  pushed: boolean;
  createdAt: number;
}

export class ApiError extends Error {
  constructor(message: string, readonly sendClientKey?: string, readonly status?: number) {
    super(message);
  }
}

export class Api {
  readonly baseUrl: string;
  readonly token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  private async req<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(this.baseUrl + path, {
      method,
      signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const errObj = json as { error?: string; clientKey?: string } | null;
      throw new ApiError(errObj?.error || `HTTP ${res.status}`, errObj?.clientKey, res.status);
    }
    return json as T;
  }

  health(): Promise<{ ok: boolean }> {
    return this.req('GET', '/api/health');
  }

  stats(): Promise<{ accounts: number; messages: number; unread: number; indexed: number; drafts: number }> {
    return this.req('GET', '/api/stats');
  }

  accounts(signal?: AbortSignal): Promise<Account[]> {
    return this.req('GET', '/api/accounts', undefined, signal);
  }

  testAccount(input: NewAccountInput): Promise<{
    ok: boolean;
    protocol?: string;
    /** 后端实际使用的服务器地址（可能已纠正手误） */
    host?: string;
    /** 被自动纠正的地址，形如 imap.google.com → imap.gmail.com */
    corrected?: string[];
    folderCount?: number;
    messageCount?: number;
    error?: string;
    smtp?: {
      host?: string | null;
      port?: number | null;
      secure?: boolean | null;
      ok: boolean | null;
      /** 端口与加密方式不匹配时，后端自动换了一种方式才连通 */
      fellBack?: boolean;
      error?: string;
    };
  }> {
    return this.req('POST', '/api/accounts/test', input);
  }

  addAccount(input: NewAccountInput): Promise<Account> {
    return this.req('POST', '/api/accounts', input);
  }

  deleteAccount(id: string): Promise<{ ok: boolean }> {
    return this.req('DELETE', `/api/accounts/${id}`);
  }

  async syncAccount(id: string): Promise<{ ok: boolean; started?: boolean }> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    try {
      return await this.req('POST', `/api/accounts/${id}/sync`, undefined, controller.signal);
    } finally {
      clearTimeout(timeout);
    }
  }

  async syncStatus(signal: AbortSignal): Promise<SyncState[]> {
    try {
      return await this.req('GET', '/api/sync-status', undefined, signal);
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      const accounts = await this.accounts(signal);
      return accounts.map(({ id, status, lastError, lastSyncAt }) => ({
        id, status, lastError, lastSyncAt, lastSyncAttemptAt: lastSyncAt,
      }));
    }
  }

  messages(params: {
    accountId?: string;
    folderId?: string;
    unreadOnly?: boolean;
    starred?: boolean;
    view?: MailView;
    page?: number;
    pageSize?: number;
    cursor?: string;
  }): Promise<{
    total: number;
    page: number;
    pageSize: number;
    view?: MailView;
    nextCursor?: string | null;
    items: Message[];
  }> {
    const qs = new URLSearchParams();
    if (params.accountId) qs.set('accountId', params.accountId);
    if (params.folderId) qs.set('folderId', params.folderId);
    if (params.unreadOnly) qs.set('unreadOnly', '1');
    if (params.starred) qs.set('starred', '1');
    if (params.view) qs.set('view', params.view);
    qs.set('page', String(params.page ?? 0));
    qs.set('pageSize', String(params.pageSize ?? 50));
    if (params.cursor) qs.set('cursor', params.cursor);
    return this.req('GET', `/api/messages?${qs.toString()}`);
  }

  folders(): Promise<Folder[]> {
    return this.req('GET', '/api/folders');
  }

  /** 新建文件夹；parentId 传了就是子文件夹 */
  createFolder(input: { accountId: string; name: string; parentId?: string | null }): Promise<Folder> {
    return this.req('POST', '/api/folders', input);
  }

  renameFolder(id: string, name: string): Promise<Folder> {
    return this.req('PATCH', `/api/folders/${id}`, { name });
  }

  deleteFolder(id: string): Promise<{ ok: boolean; removed: number }> {
    return this.req('DELETE', `/api/folders/${id}`);
  }

  /** 批量：标记已读/未读、加/取消星标、移到垃圾箱、移动到指定文件夹 */
  batchMessages(input: { ids: string[]; action: BatchAction; folderId?: string }): Promise<BatchResult> {
    return this.req('POST', '/api/messages/batch', input);
  }

  /** 删单封（移到垃圾箱） */
  deleteMessage(id: string): Promise<{ ok: boolean; movedToTrash?: string; already?: boolean }> {
    return this.req('DELETE', `/api/messages/${id}`);
  }

  /** 归档单封（复用批量归档接口） */
  archiveMessage(id: string): Promise<BatchResult> {
    return this.batchMessages({ ids: [id], action: 'archive' });
  }

  message(id: string): Promise<MessageDetail> {
    return this.req('GET', `/api/messages/${id}`);
  }

  /** 全文搜索（主题 / 发件人 / 收件人 / 摘要 / 正文） */
  search(params: {
    q: string;
    accountId?: string;
    folderId?: string;
    unreadOnly?: boolean;
    starred?: boolean;
    sentOnly?: boolean;
    page?: number;
    pageSize?: number;
    cursor?: string;
  }): Promise<SearchResult> {
    const qs = new URLSearchParams({ q: params.q });
    if (params.accountId) qs.set('accountId', params.accountId);
    if (params.folderId) qs.set('folderId', params.folderId);
    if (params.unreadOnly) qs.set('unreadOnly', '1');
    if (params.starred) qs.set('starred', '1');
    if (params.sentOnly) qs.set('view', 'sent');
    qs.set('page', String(params.page ?? 0));
    qs.set('pageSize', String(params.pageSize ?? 30));
    if (params.cursor) qs.set('cursor', params.cursor);
    return this.req('GET', `/api/search?${qs.toString()}`);
  }

  patchMessage(id: string, patch: { seen?: boolean; starred?: boolean }): Promise<{ message: Message; warning?: string }> {
    return this.req('PATCH', `/api/messages/${id}`, patch);
  }

  // ---------- 发信（M6） ----------

  /** 发信：clientKey 由调用方生成，重试时复用同一个（服务端据此幂等，不会重复投递） */
  send(input: SendInput): Promise<SendResult> {
    return this.req('POST', '/api/messages/send', input);
  }

  async sendAttempt(clientKey: string): Promise<SendAttempt | null> {
    const result = await this.req<{ attempt: SendAttempt | null }>('GET', `/api/messages/send/${encodeURIComponent(clientKey)}`);
    return result.attempt;
  }

  async sendHistory(): Promise<SendHistoryItem[]> {
    const result = await this.req<{ items: SendHistoryItem[] }>('GET', '/api/send-attempts');
    return result.items;
  }

  /** 修改账号：名称 / 发件人显示名 / SMTP 参数 / 授权码（不传则沿用原值） */
  patchAccount(id: string, patch: Partial<Omit<NewAccountInput, 'host' | 'port' | 'secure'>>): Promise<Account> {
    return this.req('PATCH', `/api/accounts/${id}`, patch);
  }

  /** 导出账号配置。passphrase 非空则整份文件加密（文件里不含口令本身） */
  exportAccounts(passphrase?: string, ids?: string[]): Promise<AccountExport> {
    return this.req('POST', '/api/accounts/export', { passphrase, ids });
  }

  /**
   * 导入账号配置。data 可以是粘贴的字符串或已解析的对象；
   * mode=skip 只补新账号，overwrite 用文件里的配置覆盖同账号（保留本地 id，邮件不丢）。
   */
  importAccounts(input: { data: unknown; passphrase?: string; mode?: 'skip' | 'overwrite' }): Promise<ImportResult> {
    return this.req('POST', '/api/accounts/import', input);
  }

  /** 只验发信通道（可用还没保存的参数试） */
  smtpTest(
    id: string,
    payload: Partial<NewAccountInput> = {},
  ): Promise<{
    ok: boolean;
    error?: string;
    host?: string;
    port?: number;
    secure?: boolean;
    /** 端口与加密方式不匹配时，后端自动换了一种方式才连通 */
    fellBack?: boolean;
    username?: string;
  }> {
    return this.req('POST', `/api/accounts/${id}/smtp-test`, payload);
  }

  drafts(): Promise<Draft[]> {
    return this.req('GET', '/api/drafts');
  }

  draft(id: string): Promise<Draft> {
    return this.req('GET', `/api/drafts/${id}`);
  }

  saveDraft(input: Partial<Draft> & { accountId: string }): Promise<Draft> {
    return this.req('POST', '/api/drafts', input);
  }

  deleteDraft(id: string): Promise<{ ok: boolean }> {
    return this.req('DELETE', `/api/drafts/${id}`);
  }

  /** 收件人补全：从历史邮件里聚合常用地址 */
  contacts(q = ''): Promise<{ items: ContactHint[] }> {
    const qs = new URLSearchParams();
    if (q.trim()) qs.set('q', q.trim());
    return this.req('GET', `/api/contacts?${qs.toString()}`);
  }

  notificationSettings(): Promise<NotificationSettings> {
    return this.req('GET', '/api/settings/notifications');
  }

  saveNotificationSettings(patch: Partial<NotificationSettings>): Promise<NotificationSettings> {
    return this.req('PATCH', '/api/settings/notifications', patch);
  }

  testNotification(override: Partial<NotificationSettings> = {}): Promise<{
    ok: boolean;
    error?: string;
    channels?: { desktop?: string; bark?: { ok: boolean; error?: string }; webhook?: { ok: boolean; error?: string } };
  }> {
    return this.req('POST', '/api/settings/notifications/test', override);
  }

  latestNotification(signal?: AbortSignal): Promise<LatestNotificationResponse> {
    return this.req('GET', '/api/notifications/latest', undefined, signal);
  }

  startMicrosoftOAuth(input: {
    clientId?: string;
    tenant?: string;
    username?: string;
    name?: string;
    fromName?: string;
    accountId?: string;
  }): Promise<MicrosoftDeviceFlowStart> {
    return this.req('POST', '/api/oauth/microsoft/start', input);
  }

  pollMicrosoftOAuth(flowId: string): Promise<MicrosoftDeviceFlowPoll> {
    return this.req('GET', `/api/oauth/microsoft/poll/${encodeURIComponent(flowId)}`);
  }

  startGoogleOAuth(input: {
    clientId?: string;
    clientSecret?: string;
    redirectUri?: string;
    username?: string;
    name?: string;
    fromName?: string;
    accountId?: string;
    host?: string;
    port?: number;
    secure?: boolean;
    smtpHost?: string;
    smtpPort?: number;
    smtpSecure?: boolean;
    imapServername?: string;
    smtpServername?: string;
  }): Promise<GoogleOAuthStart> {
    return this.req('POST', '/api/oauth/google/start', input);
  }

  exchangeGoogleOAuth(input: { flowId?: string; callbackUrl?: string; code?: string }): Promise<GoogleOAuthPoll> {
    return this.req('POST', '/api/oauth/google/exchange', input);
  }

  pollGoogleOAuth(flowId: string): Promise<GoogleOAuthPoll> {
    return this.req('GET', `/api/oauth/google/poll/${encodeURIComponent(flowId)}`);
  }

  briefingSettings(): Promise<BriefingSettings> {
    return this.req('GET', '/api/settings/briefing');
  }

  saveBriefingSettings(patch: BriefingSettingsPatch): Promise<BriefingSettings> {
    return this.req('PATCH', '/api/settings/briefing', patch);
  }

  generateBriefing(input: {
    mode?: BriefingMode;
    windowHours?: number;
    onlyUnread?: boolean;
    accountIds?: string[] | null;
    pushNotify?: boolean;
  } = {}): Promise<BriefingItem> {
    return this.req('POST', '/api/briefings/generate', input);
  }

  async briefings(limit = 20): Promise<BriefingItem[]> {
    const res = await this.req<{ items: BriefingItem[] }>('GET', `/api/briefings?limit=${limit}`);
    return res.items;
  }

  briefing(id: string): Promise<BriefingItem> {
    return this.req('GET', `/api/briefings/${encodeURIComponent(id)}`);
  }

  deleteBriefing(id: string): Promise<{ ok: boolean }> {
    return this.req('DELETE', `/api/briefings/${encodeURIComponent(id)}`);
  }

  /**
   * 上传附件。Web 传 File/Blob，原生传 { uri, name, type }。
   * 不要手动设 Content-Type —— 交给 fetch 自己带 boundary。
   */
  async uploadAttachment(file: { name: string; type: string; blob?: Blob; uri?: string }): Promise<UploadRef> {
    const form = new FormData();
    if (file.blob) form.append('file', file.blob, file.name);
    else form.append('file', { uri: file.uri, name: file.name, type: file.type } as unknown as Blob);
    const res = await fetch(`${this.baseUrl}/api/uploads`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}` },
      body: form,
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) throw new Error((json as { error?: string } | null)?.error || `HTTP ${res.status}`);
    return json as UploadRef;
  }
}

const SETTINGS_KEY = 'mail-assistant-settings';

export async function loadSettings(): Promise<Settings | null> {
  try {
    const raw = await AsyncStorage.getItem(SETTINGS_KEY);
    return raw ? (JSON.parse(raw) as Settings) : null;
  } catch {
    return null;
  }
}

export async function saveSettings(s: Settings): Promise<void> {
  await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}
