/**
 * 账号配置的导出 / 导入（换电脑时搬家）。
 *
 * 两个绕不开的事实决定了实现方式：
 *  1. 授权码是 AES-256-GCM 加密落盘的，密钥来自本机的 ENCRYPTION_KEY。
 *     换一台机器密钥就不同，密文搬过去解不开 —— 所以导出必须还原成明文，
 *     导入时再用「目标机器」的密钥重新加密。
 *  2. 明文授权码写在文件里等于把邮箱交出去，因此支持用口令再加一层（scrypt + AES-256-GCM）。
 *     口令由用户自己记，不进文件。
 *
 * 另外一个坑：企业邮箱的登录名可能是短名（alice），直接当 From 会被 501 拒收，
 * 所以导入时统一走 completeFromAddr 补齐，和新建账号的路径保持一致。
 */
import crypto from 'node:crypto';
import type { AccountRow } from '../db/schema';
import { decryptSecret } from '../crypto';
import { fixMailHost, normalizeAuthSecret } from './hostfix';
import { completeFromAddr } from './compose';
import { sanitizeSignature } from './signature';
import { guessSmtp } from './smtp';
import { normalizeProtocol } from './types';
import type { MailProtocol } from './types';

/** 文件头标记：导入时据此判断「这是不是我们导出的东西」 */
export const TRANSFER_APP = 'mail-assistant';
export const TRANSFER_KIND = 'accounts';
export const TRANSFER_VERSION = 1;

/** 导出/导入用的账号结构（password 是明文，只在内存与加密体里存在） */
export interface TransferAccount {
  name: string;
  protocol: MailProtocol;
  host: string;
  port: number;
  secure: boolean;
  acceptInvalidTls: boolean;
  username: string;
  password: string;
  authType?: 'password' | 'oauth_microsoft' | 'oauth_google';
  oauthClientId?: string | null;
  oauthClientSecret?: string | null;
  oauthTenant?: string | null;
  oauthScope?: string | null;
  oauthRefreshToken?: string | null;
  smtpHost: string | null;
  smtpPort: number | null;
  smtpSecure: boolean | null;
  smtpUsername: string | null;
  fromName: string | null;
  fromAddr: string | null;
  /** 邮件签名（纯文本，按账号各一份） */
  signature: string | null;
  imapServername: string | null;
  smtpServername: string | null;
}

export interface ExportedPayload {
  app: string;
  kind: string;
  version: number;
  exportedAt: string;
  count: number;
  /** 是否用口令加密过；true 时 accounts 不出现，内容在 cipher 里 */
  encrypted: boolean;
  notice: string;
  accounts?: TransferAccount[];
  cipher?: {
    kdf: string;
    alg: string;
    salt: string;
    iv: string;
    tag: string;
    data: string;
  };
  /** 导出过程中不值得中断整件事的问题（如某个账号的授权码解不开） */
  warnings?: string[];
}

export class TransferError extends Error {}

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

function keyFromPassphrase(passphrase: string, salt: Buffer): Buffer {
  return crypto.scryptSync(passphrase.normalize('NFKC'), salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
}

function encryptBody(plain: Buffer, passphrase: string) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFromPassphrase(passphrase, salt), iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    kdf: 'scrypt',
    alg: 'aes-256-gcm',
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptBody(cipher: ExportedPayload['cipher'], passphrase: string): Buffer {
  if (!cipher || !cipher.salt || !cipher.iv || !cipher.tag || !cipher.data) {
    throw new TransferError('文件里的加密段不完整，可能是复制时被截断了');
  }
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      keyFromPassphrase(passphrase, Buffer.from(cipher.salt, 'base64')),
      Buffer.from(cipher.iv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(cipher.tag, 'base64'));
    // GCM 的 tag 校验在 final()：口令不对会在这里抛
    return Buffer.concat([decipher.update(Buffer.from(cipher.data, 'base64')), decipher.final()]);
  } catch {
    throw new TransferError('口令不对，解不开这份文件');
  }
}

/** 行 → 可导出的结构；解不开密码的账号不中断导出，交给 warnings 说明 */
export function rowToTransfer(r: AccountRow, warnings: string[]): TransferAccount {
  const authType =
    r.authType === 'oauth_microsoft' || r.authType === 'oauth_google' ? r.authType : 'password';
  let password = '';
  let oauthRefreshToken: string | null = null;
  let oauthClientSecret: string | null = null;
  if (authType !== 'password') {
    if (r.oauthRefreshTokenEnc) {
      try {
        oauthRefreshToken = decryptSecret(r.oauthRefreshTokenEnc);
      } catch {
        warnings.push(`「${r.name}」的 OAuth 刷新令牌在本机解不开，导入后需重新授权`);
      }
    }
    if (r.oauthClientSecretEnc) {
      try {
        oauthClientSecret = decryptSecret(r.oauthClientSecretEnc);
      } catch {
        warnings.push(`「${r.name}」的 OAuth Client Secret 在本机解不开，导入后需重新授权`);
      }
    }
  } else {
    try {
      password = decryptSecret(r.passwordEnc);
    } catch {
      warnings.push(`「${r.name}」的授权码在本机解不开（ENCRYPTION_KEY 换过？），已按「需重新填授权码」导出`);
    }
  }
  return {
    name: r.name,
    protocol: normalizeProtocol(r.protocol),
    host: r.host,
    port: r.port,
    secure: !!r.secure,
    acceptInvalidTls: !!r.acceptInvalidTls,
    username: r.username,
    password,
    ...(authType !== 'password'
      ? {
          authType,
          oauthClientId: r.oauthClientId ?? null,
          ...(oauthClientSecret ? { oauthClientSecret } : {}),
          oauthTenant: r.oauthTenant ?? null,
          oauthScope: r.oauthScope ?? null,
          oauthRefreshToken,
        }
      : {}),
    smtpHost: r.smtpHost ?? null,
    smtpPort: r.smtpPort ?? null,
    smtpSecure: r.smtpSecure ?? null,
    smtpUsername: r.smtpUsername ?? null,
    fromName: r.fromName ?? null,
    fromAddr: r.fromAddr ?? null,
    signature: r.signature ?? null,
    imapServername: r.imapServername ?? null,
    smtpServername: r.smtpServername ?? null,
  };
}

export function buildExport(rows: AccountRow[], passphrase?: string): ExportedPayload {
  const warnings: string[] = [];
  const accounts = rows.map((r) => rowToTransfer(r, warnings));
  const base = {
    app: TRANSFER_APP,
    kind: TRANSFER_KIND,
    version: TRANSFER_VERSION,
    exportedAt: new Date().toISOString(),
    count: accounts.length,
    notice: '由邮件助理导出，含邮箱授权码，请按密码同等对待，导入后建议删除文件',
    ...(warnings.length ? { warnings } : {}),
  };
  const pw = (passphrase || '').trim();
  if (!pw) {
    return { ...base, encrypted: false, accounts };
  }
  return {
    ...base,
    // 明文形态不进文件
    encrypted: true,
    cipher: encryptBody(Buffer.from(JSON.stringify(accounts), 'utf8'), pw),
  };
}

/** 粘贴进来的东西可能是字符串，也可能是已经解析好的对象 */
function coercePayload(raw: unknown): ExportedPayload {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) throw new TransferError('导入内容为空：请粘贴导出的 JSON，或选择一个 .json 文件');
    try {
      obj = JSON.parse(text);
    } catch {
      throw new TransferError('这段内容不是合法的 JSON，确认复制完整（以 { 开头、以 } 结尾）');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TransferError('导入内容格式不对：应该是导出时生成的 JSON 对象');
  }
  return obj as ExportedPayload;
}

/** 解开导出文件，拿到账号列表（不做落库） */
export function parseExport(raw: unknown, passphrase?: string): { accounts: TransferAccount[]; encrypted: boolean } {
  const payload = coercePayload(raw);
  if (payload.app !== TRANSFER_APP || payload.kind !== TRANSFER_KIND) {
    throw new TransferError('这不是邮件助理的账号配置文件（文件头缺少 app/kind 标记）');
  }
  if (typeof payload.version === 'number' && payload.version > TRANSFER_VERSION) {
    throw new TransferError(`文件版本 ${payload.version} 比当前后端支持的新，请先升级后端`);
  }
  if (payload.encrypted) {
    const pw = (passphrase || '').trim();
    if (!pw) throw new TransferError('这份文件加过口令，请填写导出时设置的口令');
    const plain = decryptBody(payload.cipher, pw);
    let list: unknown;
    try {
      list = JSON.parse(plain.toString('utf8'));
    } catch {
      throw new TransferError('文件解密后不是合法的账号列表，文件可能损坏');
    }
    if (!Array.isArray(list)) throw new TransferError('文件解密后不是账号数组');
    return { accounts: list.map((a, i) => normalizeImported(a, i)), encrypted: true };
  }
  const list = payload.accounts;
  if (!Array.isArray(list)) throw new TransferError('文件里没有 accounts 数组');
  if (list.length === 0) throw new TransferError('文件里一个账号都没有');
  return { accounts: list.map((a, i) => normalizeImported(a, i)), encrypted: false };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

function nullableStr(v: unknown): string | null {
  const s = str(v);
  return s ? s : null;
}

/** 单条校验 + 归一：脏字段在这里就地修掉，修不掉就报出是第几条 */
export function normalizeImported(input: unknown, index: number): TransferAccount {
  const o = (input ?? {}) as Record<string, unknown>;
  const at = `第 ${index + 1} 个账号`;
  const username = str(o.username);
  const host = str(o.host);
  if (!username) throw new TransferError(`${at}缺少登录名（username）`);
  if (!host) throw new TransferError(`${at}（${username}）缺少服务器地址（host）`);

  const protocol = normalizeProtocol(str(o.protocol) || 'imap');
  const fixedHost = fixMailHost(host, protocol === 'pop3' ? 'pop3' : 'imap').host;
  // 端口缺失时按协议取标准加密端口；只给了端口没给 secure 时按端口反推（993/995/465 都是直连 TLS）
  const rawPort = Number(o.port);
  const hasPort = Number.isFinite(rawPort) && rawPort > 0 && rawPort < 65536;
  const port = hasPort ? Math.trunc(rawPort) : protocol === 'pop3' ? 995 : 993;
  const secure = bool(o.secure, port === 993 || port === 995 || port === 465);
  const password = normalizeAuthSecret(str(o.password), fixedHost);

  const smtpHostRaw = str(o.smtpHost);
  const smtpHost = smtpHostRaw ? fixMailHost(smtpHostRaw, 'smtp').host : null;
  const guess = guessSmtp(username, fixedHost);
  const rawSmtpPort = Number(o.smtpPort);
  const smtpPort = smtpHost
    ? Number.isFinite(rawSmtpPort) && rawSmtpPort > 0 && rawSmtpPort < 65536
      ? Math.trunc(rawSmtpPort)
      : guess.port
    : null;
  const smtpSecure = smtpHost ? bool(o.smtpSecure, smtpPort === 465) : null;

  // 短名补全（alice → alice@example.com），补不出来就置空交给发送时报错，
  // 不要把一个必然 501 的地址写进库
  const typedFrom = str(o.fromAddr);
  const fromAddr = typedFrom ? completeFromAddr(typedFrom, username, fixedHost) : null;

  const authType =
    o.authType === 'oauth_microsoft' || o.authType === 'oauth_google' ? o.authType : 'password';
  return {
    name: (str(o.name) || username).slice(0, 80),
    protocol,
    host: fixedHost,
    port,
    secure,
    acceptInvalidTls: bool(o.acceptInvalidTls, false),
    username,
    password,
    ...(authType !== 'password'
      ? {
          authType,
          oauthClientId: nullableStr(o.oauthClientId),
          oauthClientSecret: nullableStr(o.oauthClientSecret),
          oauthTenant: nullableStr(o.oauthTenant),
          oauthScope: nullableStr(o.oauthScope),
          oauthRefreshToken: nullableStr(o.oauthRefreshToken),
        }
      : {}),
    smtpHost,
    smtpPort,
    smtpSecure,
    smtpUsername: nullableStr(o.smtpUsername),
    fromName: nullableStr(o.fromName)?.slice(0, 80) ?? null,
    fromAddr,
    signature: sanitizeSignature(o.signature),
    imapServername: nullableStr(o.imapServername),
    smtpServername: nullableStr(o.smtpServername),
  };
}

/** 判断「是不是同一个账号」：协议 + 服务器 + 登录名，够用了 */
export function transferKey(a: { protocol: string; host: string; username: string }): string {
  return `${normalizeProtocol(a.protocol)}|${a.host.trim().toLowerCase()}|${a.username.trim().toLowerCase()}`;
}

/** 库里的行 → 落库字段（不含 id / 密码密文，密码单独加密） */
export function insertValuesOf(a: TransferAccount) {
  return {
    name: a.name,
    protocol: a.protocol,
    host: a.host,
    port: a.port,
    secure: a.secure,
    acceptInvalidTls: a.acceptInvalidTls,
    username: a.username,
    authType: a.authType === 'oauth_microsoft' || a.authType === 'oauth_google' ? a.authType : 'password',
    oauthClientId: a.oauthClientId ?? null,
    oauthTenant: a.oauthTenant ?? null,
    oauthScope: a.oauthScope ?? null,
    smtpHost: a.smtpHost,
    smtpPort: a.smtpPort,
    smtpSecure: a.smtpSecure,
    smtpUsername: a.smtpUsername,
    fromName: a.fromName,
    fromAddr: a.fromAddr,
    signature: a.signature,
    imapServername: a.imapServername,
    smtpServername: a.smtpServername,
  };
}
