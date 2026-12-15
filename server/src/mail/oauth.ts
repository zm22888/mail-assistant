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
