/**
 * Outlook / Microsoft Entra OAuth2（Device Code Flow + 单飞令牌刷新）。
 *
 * 选择 Device Code Flow 的原因：
 *  - NAS 自部署通常位于局域网或无公网 HTTPS 回调域名，设备码流程不需要 Redirect URI，
 *    也不需要 Client Secret；
 *  - 微软支持个人账号（consumers / common）与企业账号的 IMAP/SMTP XOAUTH2，
 *    Refresh Token 只要持续使用可长期滚动刷新（无 7 天测试态过期限制）。
 */
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { accounts, type AccountRow } from '../db/schema';
import { decryptSecret, encryptSecret } from '../crypto';
import type { SyncErrorKind } from './netdiag';

export const MICROSOFT_DEFAULT_TENANT = 'consumers';
export const MICROSOFT_IMAP_HOST = 'outlook.office365.com';
export const MICROSOFT_IMAP_PORT = 993;
export const MICROSOFT_SMTP_HOST = 'smtp.office365.com';
export const MICROSOFT_SMTP_PORT = 587;
export const MICROSOFT_SCOPES = [
  'offline_access',
  'https://outlook.office.com/IMAP.AccessAsUser.All',
  'https://outlook.office.com/SMTP.Send',
].join(' ');

export const GOOGLE_IMAP_HOST = 'imap.gmail.com';
export const GOOGLE_IMAP_PORT = 993;
export const GOOGLE_SMTP_HOST = 'smtp.gmail.com';
export const GOOGLE_SMTP_PORT = 465;
export const GOOGLE_SMTP_SECURE = true;
export const GOOGLE_SCOPES = 'https://mail.google.com/';

export type OAuthAuthType = 'oauth_microsoft' | 'oauth_google';

export function isOAuthAuthType(authType?: string | null): authType is OAuthAuthType {
  return authType === 'oauth_microsoft' || authType === 'oauth_google';
}

const REFRESH_BUFFER_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;
const FLOW_MAX_TTL_MS = 15 * 60_000;

export class OAuthError extends Error {
  readonly kind: SyncErrorKind;
  readonly authenticationFailed: boolean;
  readonly code?: string;

  constructor(message: string, kind: SyncErrorKind, code?: string) {
    super(message);
    this.name = 'OAuthError';
    this.kind = kind;
    this.authenticationFailed = kind === 'auth';
    this.code = code;
  }
}

export interface MicrosoftDeviceFlowStartInput {
  clientId: string;
  tenant?: string;
  username: string;
  name?: string;
  fromName?: string;
  accountId?: string;
  imapServername?: string;
  smtpServername?: string;
  /** 允许高级/测试覆盖收发主机与端口 */
  host?: string;
  port?: number;
  secure?: boolean;
  acceptInvalidTls?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecure?: boolean;
}

export interface DeviceFlowSession {
  flowId: string;
  clientId: string;
  tenant: string;
  scope: string;
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresAt: number;
  username: string;
  name: string;
  fromName: string | null;
  accountId: string | null;
  imapServername: string | null;
  smtpServername: string | null;
  host: string;
  port: number;
  secure: boolean;
  acceptInvalidTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
}

export interface OAuthTokenBundle {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scope: string;
}

export type DeviceFlowPollResult =
  | { status: 'pending'; interval: number; slowDown?: boolean }
  | { status: 'authorized'; tokens: OAuthTokenBundle; session: DeviceFlowSession }
  | { status: 'failed'; error: string };

const flows = new Map<string, DeviceFlowSession>();
const refreshInFlight = new Map<string, Promise<string>>();

function authorityBase(): string {
  return (process.env.OAUTH_MICROSOFT_BASE_URL || 'https://login.microsoftonline.com').replace(/\/+$/, '');
}

function normalizeTenant(raw?: string | null): string {
  const t = (raw || MICROSOFT_DEFAULT_TENANT).trim();
  if (!/^[a-zA-Z0-9.-]{2,80}$/.test(t)) {
    throw new OAuthError('Tenant 格式无效，可使用 consumers、common、organizations 或目录 ID', 'other');
  }
  return t;
}

function normalizeClientId(raw?: string | null): string {
  const id = (raw || '').trim();
  if (!/^[a-zA-Z0-9._-]{8,128}$/.test(id)) {
    throw new OAuthError('请填写有效的 Microsoft Entra 应用程序（客户端）ID', 'other');
  }
  return id;
}

function pruneExpiredFlows(): void {
  const now = Date.now();
  for (const [id, s] of flows) {
    if (s.expiresAt <= now) flows.delete(id);
  }
}

async function postForm(url: string, params: Record<string, string>, fetchImpl: typeof fetch): Promise<{ status: number; json: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: controller.signal,
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = { error_description: text.slice(0, 200) };
    }
    return { status: res.status, json };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new OAuthError(`无法连接微软认证服务（${msg}），请检查网络后重试`, 'network');
  } finally {
    clearTimeout(timer);
  }
}

function describeOAuthError(code: string, desc: string): string {
  if (code === 'invalid_grant' || code === 'interaction_required') {
    return 'Outlook 授权已过期或被撤销，请在「设置 → 邮箱账号」点击「重新授权」。';
  }
  if (code === 'unauthorized_client' || code === 'invalid_client') {
    return 'Client ID 无效或未开启「允许公共客户端流」（请在 Azure Entra 应用的「身份验证」里开启）。';
  }
  if (code === 'authorization_declined') return '你已取消本次 Outlook 授权。';
  if (code === 'expired_token') return '设备码已过期，请重新获取设备码。';
  return desc ? `${code || 'OAuth 错误'}：${desc}` : code || 'OAuth 授权失败';
}

export async function startMicrosoftDeviceCode(
  input: MicrosoftDeviceFlowStartInput,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
  message: string;
}> {
  pruneExpiredFlows();
  const clientId = normalizeClientId(input.clientId);
  const tenant = normalizeTenant(input.tenant);
  const username = (input.username || '').trim();
  if (!username || !username.includes('@')) {
    throw new OAuthError('请填写完整的 Outlook 邮箱地址（例如 name@outlook.com）', 'other');
  }

  const url = `${authorityBase()}/${encodeURIComponent(tenant)}/oauth2/v2.0/devicecode`;
  const { status, json } = await postForm(url, { client_id: clientId, scope: MICROSOFT_SCOPES }, fetchImpl);
  if (status >= 400 || typeof json.device_code !== 'string' || typeof json.user_code !== 'string') {
    const errCode = String(json.error || '');
    const desc = String(json.error_description || '');
    const kind: SyncErrorKind = status >= 500 ? 'network' : 'other';
    throw new OAuthError(describeOAuthError(errCode, desc), kind, errCode);
  }

  const expiresIn = Math.min(Math.max(Number(json.expires_in) || 900, 60), 1800);
  const interval = Math.min(Math.max(Number(json.interval) || 5, 1), 30);
  const verificationUri = String(json.verification_uri || json.verification_url || 'https://microsoft.com/devicelogin');
  const flowId = crypto.randomUUID();
  const session: DeviceFlowSession = {
    flowId,
    clientId,
    tenant,
    scope: MICROSOFT_SCOPES,
    deviceCode: json.device_code,
    userCode: json.user_code,
    verificationUri,
    interval,
    expiresAt: Date.now() + Math.min(expiresIn * 1000, FLOW_MAX_TTL_MS),
    username,
    name: (input.name || '').trim().slice(0, 80) || username,
    fromName: (input.fromName || '').trim().slice(0, 80) || null,
    accountId: input.accountId || null,
    imapServername: (input.imapServername || '').trim() || null,
    smtpServername: (input.smtpServername || '').trim() || null,
    host: (input.host || '').trim() || MICROSOFT_IMAP_HOST,
    port: Number(input.port) || MICROSOFT_IMAP_PORT,
    secure: input.secure !== undefined ? Boolean(input.secure) : true,
    acceptInvalidTls: Boolean(input.acceptInvalidTls),
    smtpHost: (input.smtpHost || '').trim() || MICROSOFT_SMTP_HOST,
    smtpPort: Number(input.smtpPort) || MICROSOFT_SMTP_PORT,
    smtpSecure: input.smtpSecure !== undefined ? Boolean(input.smtpSecure) : false,
  };
  flows.set(flowId, session);

  return {
    flowId,
    userCode: session.userCode,
    verificationUri: session.verificationUri,
    expiresIn,
    interval,
    message: String(json.message || `请打开 ${verificationUri} 并输入设备码 ${session.userCode}`),
  };
}

export async function pollMicrosoftDeviceCode(
  flowId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<DeviceFlowPollResult> {
  pruneExpiredFlows();
  const session = flows.get(flowId);
  if (!session) {
    return { status: 'failed', error: '设备码会话不存在或已过期，请重新获取。' };
  }

  const url = `${authorityBase()}/${encodeURIComponent(session.tenant)}/oauth2/v2.0/token`;
  const { status, json } = await postForm(
    url,
    {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      client_id: session.clientId,
      device_code: session.deviceCode,
    },
    fetchImpl,
  );

  const errCode = typeof json.error === 'string' ? json.error : '';
  if (errCode === 'authorization_pending') {
    return { status: 'pending', interval: session.interval };
  }
  if (errCode === 'slow_down') {
    session.interval = Math.min(session.interval + 5, 30);
    return { status: 'pending', interval: session.interval, slowDown: true };
  }
  if (status >= 400 || typeof json.access_token !== 'string') {
    flows.delete(flowId);
    return { status: 'failed', error: describeOAuthError(errCode, String(json.error_description || '')) };
  }

  flows.delete(flowId);
  const expiresIn = Math.max(Number(json.expires_in) || 3600, 60);
  const tokens: OAuthTokenBundle = {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: typeof json.scope === 'string' && json.scope ? json.scope : session.scope,
  };
  return { status: 'authorized', tokens, session };
}

/** 构造可落库的 OAuth 密文字段 */
export function oauthTokenColumns(tokens: OAuthTokenBundle, existingRefreshEnc?: string | null) {
  return {
    oauthAccessTokenEnc: encryptSecret(tokens.accessToken),
    oauthRefreshTokenEnc: tokens.refreshToken ? encryptSecret(tokens.refreshToken) : (existingRefreshEnc ?? null),
    oauthExpiresAt: tokens.expiresAt,
    oauthScope: tokens.scope,
  };
}

/**
 * 获取账号有效的 Microsoft access_token：
 * - 未临近过期（距离过期 > 5 分钟）直接复用缓存；
 * - 临近或已过期时按 accountId 走单飞刷新锁，避免并发同步/发信同时轮换 refresh_token。
 */
export async function ensureMicrosoftAccessToken(
  acc: AccountRow,
  opts: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  const now = Date.now();
  if (!opts.force && acc.oauthAccessTokenEnc && acc.oauthExpiresAt && acc.oauthExpiresAt > now + REFRESH_BUFFER_MS) {
    try {
      return decryptSecret(acc.oauthAccessTokenEnc);
    } catch {
      /* 解密失败时继续走刷新 */
    }
  }

  const inflight = refreshInFlight.get(acc.id);
  if (inflight) return inflight;

  const task = (async () => {
    // 进入锁后再读一次最新行，可能刚被前一个并发请求刷好
    const fresh = db.select().from(accounts).where(eq(accounts.id, acc.id)).get() ?? acc;
    if (!opts.force && fresh.oauthAccessTokenEnc && fresh.oauthExpiresAt && fresh.oauthExpiresAt > Date.now() + REFRESH_BUFFER_MS) {
      try {
        return decryptSecret(fresh.oauthAccessTokenEnc);
      } catch {
        /* 继续刷新 */
      }
    }
    const clientId = (fresh.oauthClientId || '').trim();
    const tenant = normalizeTenant(fresh.oauthTenant);
    if (!clientId || !fresh.oauthRefreshTokenEnc) {
      throw new OAuthError('Outlook OAuth 缺少刷新令牌或 Client ID，请在设置里重新授权。', 'auth', 'missing_refresh_token');
    }
    let refreshToken: string;
    try {
      refreshToken = decryptSecret(fresh.oauthRefreshTokenEnc);
    } catch {
      throw new OAuthError('无法解密 Outlook 刷新令牌（ENCRYPTION_KEY 变更？），请重新授权。', 'auth', 'decrypt_failed');
    }

    const scope = fresh.oauthScope || MICROSOFT_SCOPES;
    const url = `${authorityBase()}/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
    const { status, json } = await postForm(
      url,
      {
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refreshToken,
        scope,
      },
      opts.fetchImpl ?? fetch,
    );

    if (status >= 400 || typeof json.access_token !== 'string') {
      const errCode = String(json.error || '');
      const desc = String(json.error_description || '');
      const isAuth =
        errCode === 'invalid_grant' ||
        errCode === 'interaction_required' ||
        errCode === 'invalid_client' ||
        errCode === 'unauthorized_client' ||
        status === 400 ||
        status === 401;
      const kind: SyncErrorKind = status >= 500 || status === 429 ? 'network' : isAuth ? 'auth' : 'other';
      throw new OAuthError(describeOAuthError(errCode, desc), kind, errCode);
    }

    const expiresIn = Math.max(Number(json.expires_in) || 3600, 60);
    const bundle: OAuthTokenBundle = {
      accessToken: json.access_token,
      refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
      expiresAt: Date.now() + expiresIn * 1000,
      scope: typeof json.scope === 'string' && json.scope ? json.scope : scope,
    };
    db.update(accounts)
      .set(oauthTokenColumns(bundle, fresh.oauthRefreshTokenEnc))
      .where(eq(accounts.id, fresh.id))
      .run();
    return bundle.accessToken;
  })();

  refreshInFlight.set(acc.id, task);
  try {
    return await task;
  } finally {
    refreshInFlight.delete(acc.id);
  }
}

// ---------------------------------------------------------------------------
// Google / Gmail OAuth2（Authorization Code + PKCE S256 + 单飞刷新）
// ---------------------------------------------------------------------------

export interface GoogleOAuthStartInput {
  clientId: string;
  clientSecret?: string | null;
  username: string;
  name?: string;
  fromName?: string;
  accountId?: string;
  redirectUri?: string;
  imapServername?: string;
  smtpServername?: string;
  host?: string;
  port?: number;
  secure?: boolean;
  acceptInvalidTls?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpSecure?: boolean;
}

export interface GoogleOAuthSession {
  flowId: string;
  state: string;
  codeVerifier: string;
  clientId: string;
  clientSecret: string | null;
  redirectUri: string;
  scope: string;
  expiresAt: number;
  username: string;
  name: string;
  fromName: string | null;
  accountId: string | null;
  imapServername: string | null;
  smtpServername: string | null;
  host: string;
  port: number;
  secure: boolean;
  acceptInvalidTls: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  status: 'pending' | 'authorized' | 'failed';
  account?: unknown;
  error?: string;
}

const googleFlows = new Map<string, GoogleOAuthSession>();
const googleStateIndex = new Map<string, string>();

function googleAuthUrlBase(): string {
  return (process.env.OAUTH_GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth').trim();
}

function googleTokenUrl(): string {
  return (process.env.OAUTH_GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token').trim();
}

function pruneExpiredGoogleFlows(): void {
  const now = Date.now();
  for (const [id, s] of googleFlows) {
    if (s.expiresAt <= now) {
      googleFlows.delete(id);
      googleStateIndex.delete(s.state);
    }
  }
}

function normalizeGoogleClientId(raw?: string | null): string {
  const id = (raw || '').trim();
  if (!id || id.length < 8 || id.length > 200 || /\s/.test(id)) {
    throw new OAuthError('请填写有效的 Google OAuth Client ID（通常以 .apps.googleusercontent.com 结尾）', 'other');
  }
  return id;
}

function normalizeRedirectUri(raw?: string | null): string {
  const s = (raw || '').trim() || 'http://localhost:3000/api/oauth/google/callback';
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new OAuthError(`Redirect URI 格式不正确：${s}`, 'other');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new OAuthError('Redirect URI 只支持 http:// 或 https://', 'other');
  }
  return u.toString();
}

function describeGoogleOAuthError(code: string, desc: string): string {
  if (code === 'invalid_grant') {
    return 'Gmail 授权已过期或被撤销（若 Google 应用处于「测试」状态，刷新令牌 7 天后会失效），请在「设置 → 邮箱账号」点击「重新授权」。';
  }
  if (code === 'invalid_client' || code === 'unauthorized_client') {
    return 'Google Client ID 或 Client Secret 无效，请核对 Google Cloud Console 的 OAuth 客户端凭据。';
  }
  if (code === 'redirect_uri_mismatch') {
    return '回调地址不匹配：请在 Google Cloud Console 凭据的「已获授权的重定向 URI」中添加当前填写的回调地址。';
  }
  if (code === 'access_denied') {
    return '你已取消本次 Gmail 授权，或当前账号未加入 Google 测试用户白名单。';
  }
  return desc ? `${code || 'Google OAuth 错误'}：${desc}` : code || 'Google OAuth 授权失败';
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function startGoogleOAuth(input: GoogleOAuthStartInput): {
  flowId: string;
  state: string;
  authUrl: string;
  redirectUri: string;
  expiresIn: number;
} {
  pruneExpiredGoogleFlows();
  const clientId = normalizeGoogleClientId(input.clientId);
  const clientSecret = (input.clientSecret || '').trim() || null;
  const username = (input.username || '').trim();
  if (!username || !username.includes('@')) {
    throw new OAuthError('请填写完整的 Gmail / Google Workspace 邮箱地址', 'other');
  }
  const redirectUri = normalizeRedirectUri(input.redirectUri);
  const flowId = crypto.randomUUID();
  const state = base64Url(crypto.randomBytes(24));
  const codeVerifier = base64Url(crypto.randomBytes(48));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());

  const session: GoogleOAuthSession = {
    flowId,
    state,
    codeVerifier,
    clientId,
    clientSecret,
    redirectUri,
    scope: GOOGLE_SCOPES,
    expiresAt: Date.now() + FLOW_MAX_TTL_MS,
    username,
    name: (input.name || '').trim().slice(0, 80) || username,
    fromName: (input.fromName || '').trim().slice(0, 80) || null,
    accountId: input.accountId || null,
    imapServername: (input.imapServername || '').trim() || null,
    smtpServername: (input.smtpServername || '').trim() || null,
    host: (input.host || '').trim() || GOOGLE_IMAP_HOST,
    port: Number(input.port) || GOOGLE_IMAP_PORT,
    secure: input.secure !== undefined ? Boolean(input.secure) : true,
    acceptInvalidTls: Boolean(input.acceptInvalidTls),
    smtpHost: (input.smtpHost || '').trim() || GOOGLE_SMTP_HOST,
    smtpPort: Number(input.smtpPort) || GOOGLE_SMTP_PORT,
    smtpSecure: input.smtpSecure !== undefined ? Boolean(input.smtpSecure) : GOOGLE_SMTP_SECURE,
    status: 'pending',
  };
  googleFlows.set(flowId, session);
  googleStateIndex.set(state, flowId);

  const authUrl = new URL(googleAuthUrlBase());
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', GOOGLE_SCOPES);
  authUrl.searchParams.set('access_type', 'offline');
  authUrl.searchParams.set('prompt', 'consent');
  authUrl.searchParams.set('include_granted_scopes', 'true');
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('login_hint', username);

  return {
    flowId,
    state,
    authUrl: authUrl.toString(),
    redirectUri,
    expiresIn: Math.trunc(FLOW_MAX_TTL_MS / 1000),
  };
}

export function getGoogleFlow(flowId: string): GoogleOAuthSession | null {
  pruneExpiredGoogleFlows();
  return googleFlows.get(flowId) ?? null;
}

export function getGoogleFlowByState(state: string): GoogleOAuthSession | null {
  pruneExpiredGoogleFlows();
  const id = googleStateIndex.get(state);
  return id ? (googleFlows.get(id) ?? null) : null;
}

export function markGoogleFlowCompleted(flowId: string, result: { status: 'authorized'; account: unknown } | { status: 'failed'; error: string }): void {
  const s = googleFlows.get(flowId);
  if (!s) return;
  if (result.status === 'authorized') {
    s.status = 'authorized';
    s.account = result.account;
    s.error = undefined;
  } else {
    s.status = 'failed';
    s.error = result.error;
  }
  // 结果保留 3 分钟供前端轮询读取后自动清理
  s.expiresAt = Math.min(s.expiresAt, Date.now() + 3 * 60_000);
}

export function pollGoogleOAuth(flowId: string):
  | { status: 'pending' }
  | { status: 'authorized'; account: unknown }
  | { status: 'failed'; error: string } {
  pruneExpiredGoogleFlows();
  const s = googleFlows.get(flowId);
  if (!s) return { status: 'failed', error: 'Google 授权会话不存在或已过期，请重新获取授权链接。' };
  if (s.status === 'authorized') {
    googleFlows.delete(flowId);
    googleStateIndex.delete(s.state);
    return { status: 'authorized', account: s.account };
  }
  if (s.status === 'failed') {
    const err = s.error || '授权失败';
    googleFlows.delete(flowId);
    googleStateIndex.delete(s.state);
    return { status: 'failed', error: err };
  }
  return { status: 'pending' };
}

/** 解析用户手动粘贴的回调 URL 或裸授权码 */
export function extractGoogleCodeAndState(input: string): { code: string | null; state: string | null; error: string | null } {
  const trimmed = (input || '').trim();
  if (!trimmed) return { code: null, state: null, error: null };
  if (/^https?:\/\//i.test(trimmed) || trimmed.includes('code=') || trimmed.includes('error=')) {
    try {
      const normalized = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : `http://localhost/?${trimmed.replace(/^[?#]+/, '')}`;
      const u = new URL(normalized);
      return {
        code: u.searchParams.get('code')?.trim() || null,
        state: u.searchParams.get('state')?.trim() || null,
        error: u.searchParams.get('error')?.trim() || null,
      };
    } catch {
      /* 回退按纯授权码处理 */
    }
  }
  return { code: trimmed, state: null, error: null };
}

export async function exchangeGoogleOAuthCode(
  params: { flowId?: string; state?: string; codeOrUrl: string },
  fetchImpl: typeof fetch = fetch,
): Promise<{ tokens: OAuthTokenBundle; session: GoogleOAuthSession }> {
  pruneExpiredGoogleFlows();
  const extracted = extractGoogleCodeAndState(params.codeOrUrl);
  const state = params.state || extracted.state || undefined;
  const session = params.flowId
    ? googleFlows.get(params.flowId)
    : state
      ? getGoogleFlowByState(state)
      : undefined;
  if (!session) {
    throw new OAuthError('Google 授权会话不存在或已过期，请重新生成授权链接。', 'other', 'invalid_flow');
  }
  if (extracted.error) {
    throw new OAuthError(describeGoogleOAuthError(extracted.error, ''), 'auth', extracted.error);
  }
  if (state && state !== session.state) {
    throw new OAuthError('授权回调 state 校验失败（可能来自旧授权页），请重新生成链接后再试。', 'other', 'state_mismatch');
  }
  if (!extracted.code) {
    throw new OAuthError('未找到授权码（code），请粘贴完整的回调地址或 Google 返回的授权码。', 'other', 'missing_code');
  }

  const form: Record<string, string> = {
    grant_type: 'authorization_code',
    client_id: session.clientId,
    code: extracted.code,
    redirect_uri: session.redirectUri,
    code_verifier: session.codeVerifier,
  };
  if (session.clientSecret) form.client_secret = session.clientSecret;

  const { status, json } = await postForm(googleTokenUrl(), form, fetchImpl);
  if (status >= 400 || typeof json.access_token !== 'string') {
    const errCode = String(json.error || '');
    const desc = String(json.error_description || '');
    const kind: SyncErrorKind = status >= 500 ? 'network' : 'auth';
    throw new OAuthError(describeGoogleOAuthError(errCode, desc), kind, errCode);
  }

  const expiresIn = Math.max(Number(json.expires_in) || 3600, 60);
  const tokens: OAuthTokenBundle = {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: typeof json.scope === 'string' && json.scope ? json.scope : session.scope,
  };
  return { tokens, session };
}

/** 获取账号有效的 Google access_token（按 accountId 单飞刷新锁） */
export async function ensureGoogleAccessToken(
  acc: AccountRow,
  opts: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  const now = Date.now();
  if (!opts.force && acc.oauthAccessTokenEnc && acc.oauthExpiresAt && acc.oauthExpiresAt > now + REFRESH_BUFFER_MS) {
    try {
      return decryptSecret(acc.oauthAccessTokenEnc);
    } catch {
      /* 解密失败时继续走刷新 */
    }
  }

  const inflight = refreshInFlight.get(acc.id);
  if (inflight) return inflight;

  const task = (async () => {
    const fresh = db.select().from(accounts).where(eq(accounts.id, acc.id)).get() ?? acc;
    if (!opts.force && fresh.oauthAccessTokenEnc && fresh.oauthExpiresAt && fresh.oauthExpiresAt > Date.now() + REFRESH_BUFFER_MS) {
      try {
        return decryptSecret(fresh.oauthAccessTokenEnc);
      } catch {
        /* 继续刷新 */
      }
    }
    const clientId = (fresh.oauthClientId || '').trim();
    if (!clientId || !fresh.oauthRefreshTokenEnc) {
      throw new OAuthError('Gmail OAuth 缺少刷新令牌或 Client ID，请在设置里重新授权。', 'auth', 'missing_refresh_token');
    }
    let refreshToken: string;
    try {
      refreshToken = decryptSecret(fresh.oauthRefreshTokenEnc);
    } catch {
      throw new OAuthError('无法解密 Gmail 刷新令牌（ENCRYPTION_KEY 变更？），请重新授权。', 'auth', 'decrypt_failed');
    }
    let clientSecret: string | null = null;
    if (fresh.oauthClientSecretEnc) {
      try {
        clientSecret = decryptSecret(fresh.oauthClientSecretEnc);
      } catch {
        throw new OAuthError('无法解密 Gmail Client Secret（ENCRYPTION_KEY 变更？），请重新授权。', 'auth', 'decrypt_failed');
      }
    }

    const form: Record<string, string> = {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: refreshToken,
    };
    if (clientSecret) form.client_secret = clientSecret;

    const { status, json } = await postForm(googleTokenUrl(), form, opts.fetchImpl ?? fetch);
    if (status >= 400 || typeof json.access_token !== 'string') {
      const errCode = String(json.error || '');
      const desc = String(json.error_description || '');
      const isAuth =
        errCode === 'invalid_grant' ||
        errCode === 'invalid_client' ||
        errCode === 'unauthorized_client' ||
        status === 400 ||
        status === 401;
      const kind: SyncErrorKind = status >= 500 || status === 429 ? 'network' : isAuth ? 'auth' : 'other';
      throw new OAuthError(describeGoogleOAuthError(errCode, desc), kind, errCode);
    }

    const expiresIn = Math.max(Number(json.expires_in) || 3600, 60);
    const bundle: OAuthTokenBundle = {
      accessToken: json.access_token,
      refreshToken: typeof json.refresh_token === 'string' && json.refresh_token ? json.refresh_token : null,
      expiresAt: Date.now() + expiresIn * 1000,
      scope: typeof json.scope === 'string' && json.scope ? json.scope : (fresh.oauthScope || GOOGLE_SCOPES),
    };
    db.update(accounts)
      .set(oauthTokenColumns(bundle, fresh.oauthRefreshTokenEnc))
      .where(eq(accounts.id, fresh.id))
      .run();
    return bundle.accessToken;
  })();

  refreshInFlight.set(acc.id, task);
  try {
    return await task;
  } finally {
    refreshInFlight.delete(acc.id);
  }
}

/** 统一刷新任意 OAuth 账号（Outlook / Gmail）的 access_token */
export async function ensureOAuthAccessToken(
  acc: AccountRow,
  opts: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<string> {
  if (acc.authType === 'oauth_google') return ensureGoogleAccessToken(acc, opts);
  return ensureMicrosoftAccessToken(acc, opts);
}
