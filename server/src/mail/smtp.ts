/**
 * SMTP 发信通道（M6）。
 *
 * 收信走 IMAP / POP3，发信是独立的一条链路：绝大多数邮箱的 SMTP 主机名与 IMAP
 * 同域（imap.qq.com → smtp.qq.com），授权码两边通用，但端口/加密方式不同
 * （465 implicit TLS、587 STARTTLS），所以账号表单独存一套 smtp_* 配置。
 */
import { Readable } from 'node:stream';
import { createTransport } from 'nodemailer';
import type { AccountRow } from '../db/schema';
import { decryptSecret } from '../crypto';
import { normalizeAuthSecret } from './hostfix';
import { ensureOAuthAccessToken, isOAuthAuthType } from './oauth';

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string;
  /** OAuth2（如 Outlook 现代认证）时填入最新 accessToken，走 XOAUTH2 */
  accessToken?: string;
  acceptInvalidTls: boolean;
  /** 非 465 端口是否强制 STARTTLS；本地假服务器测试时置 false */
  requireTls?: boolean;
  /**
   * 走中转时的真实服务器名：host 指向中转机，TLS 的 SNI 与证书校验仍用
   * smtp.gmail.com 这类真实域名，否则证书对不上。
   */
  servername?: string | null;
}

export interface SmtpDefaults {
  host: string;
  port: number;
  secure: boolean;
  /** 是否命中内置域名表（命中才敢在迁移里自动填进账号） */
  known: boolean;
}

/** 常见邮箱的 SMTP 默认值；不认识的域名按 imap. → smtp. 推导 */
const KNOWN: Record<string, Omit<SmtpDefaults, 'known'>> = {
  'qq.com': { host: 'smtp.qq.com', port: 465, secure: true },
  'vip.qq.com': { host: 'smtp.qq.com', port: 465, secure: true },
  'foxmail.com': { host: 'smtp.qq.com', port: 465, secure: true },
  '163.com': { host: 'smtp.163.com', port: 465, secure: true },
  '126.com': { host: 'smtp.126.com', port: 465, secure: true },
  'yeah.net': { host: 'smtp.yeah.net', port: 465, secure: true },
  'sina.com': { host: 'smtp.sina.com', port: 465, secure: true },
  'sohu.com': { host: 'smtp.sohu.com', port: 465, secure: true },
  'aliyun.com': { host: 'smtp.aliyun.com', port: 465, secure: true },
  'gmail.com': { host: 'smtp.gmail.com', port: 465, secure: true },
  'outlook.com': { host: 'smtp-mail.outlook.com', port: 587, secure: false },
  'hotmail.com': { host: 'smtp-mail.outlook.com', port: 587, secure: false },
  'live.com': { host: 'smtp-mail.outlook.com', port: 587, secure: false },
  'icloud.com': { host: 'smtp.mail.me.com', port: 587, secure: false },
  'me.com': { host: 'smtp.mail.me.com', port: 587, secure: false },
};

export function guessSmtp(email: string, imapHost?: string | null): SmtpDefaults {
  const domain = (email.split('@')[1] || '').toLowerCase().trim();
  const hit = KNOWN[domain];
  if (hit) return { ...hit, known: true };
  const host = imapHost && imapHost.trim() ? imapHost.trim() : null;
  // 收信主机可能是 imap.* / pop.* / pop3.*，都要换回 smtp.*；否则 POP3 账号会拿收信主机当发信主机
  if (host && /^(imap|pop3?)[.-]/i.test(host)) {
    return { host: host.replace(/^(imap|pop3?)[.-]/i, 'smtp.'), port: 587, secure: false, known: false };
  }
  // 企业邮箱常把收发都放在 mail.*，主机名照用
  if (host) return { host, port: 587, secure: false, known: false };
  // 认不出的域名：587 + STARTTLS 是提交端口的标准做法，比猜 465 更可能对
  return { host: domain ? `smtp.${domain}` : '', port: 587, secure: false, known: false };
}

/**
 * 端口决定默认加密方式：465 = 隐式 TLS，587/25 = STARTTLS（secure:false + 必须升级）。
 * 用户显式给了 smtpSecure 就尊重用户。
 */
export function normalizeSmtpPort(port: number | null | undefined, secure: boolean | null | undefined): { port: number; secure: boolean } {
  const p = Number(port) || 465;
  const s = secure === null || secure === undefined ? p === 465 : !!secure;
  return { port: p, secure: s };
}

/** 从账号记录还原 SMTP 配置；未配置过发信返回 null */
export function smtpConfigOf(acc: AccountRow): SmtpConfig | null {
  if (!acc.smtpHost) return null;
  const { port, secure } = normalizeSmtpPort(acc.smtpPort, acc.smtpSecure);
  return {
    host: acc.smtpHost,
    port,
    secure,
    username: acc.smtpUsername || acc.username,
    password: acc.passwordEnc ? normalizeAuthSecret(decryptSecret(acc.passwordEnc), acc.smtpServername || acc.smtpHost || acc.host) : '',
    acceptInvalidTls: acc.acceptInvalidTls,
    servername: acc.smtpServername,
    // 默认强制 STARTTLS；只有显式设置 SMTP_REQUIRE_TLS=0（本地中转/回归测试）才允许明文
    requireTls: process.env.SMTP_REQUIRE_TLS === '0' ? false : undefined,
  };
}

/** 异步还原 SMTP 配置：OAuth 账号自动确保 access_token 有效 */
export async function resolveSmtpConfig(acc: AccountRow): Promise<SmtpConfig | null> {
  const base = smtpConfigOf(acc);
  if (!base) return null;
  if (isOAuthAuthType(acc.authType)) {
    const accessToken = await ensureOAuthAccessToken(acc);
    return { ...base, password: '', accessToken };
  }
  return base;
}

function transportOf(cfg: SmtpConfig) {
  return createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.accessToken
      ? { type: 'OAuth2', user: cfg.username, accessToken: cfg.accessToken }
      : { user: cfg.username, pass: cfg.password },
    // 587 / 25 走 STARTTLS：服务器必须支持并把连接升级，否则宁可不发
    requireTLS: cfg.requireTls ?? !cfg.secure,
    tls: {
      rejectUnauthorized: !cfg.acceptInvalidTls,
      // 走中转时 SNI 与证书校验仍指向真实服务商
      ...(cfg.servername ? { servername: cfg.servername } : {}),
    },
    // Gmail / Outlook 等主机名同时有 A 与 AAAA 时优先尝试 IPv6：
    // 国内不少网络的 IPv4 到海外邮件端口被阻断，而 IPv6 通路往往还能用。
    // 两者都不通时会由 Node 的 happy-eyeballs 自动回落。
    ...(process.env.SMTP_FORCE_IPV4 === '1' ? { family: 4 } : {}),
    connectionTimeout: 20000,
    greetingTimeout: 20000,
    socketTimeout: 45000,
    logger: false,
    debug: false,
  });
}

/**
 * 「wrong version number」= 客户端按 SSL 直连去握手，服务器却回了明文（或反过来）。
 * 典型原因是端口和加密方式配错了：465 才是 SSL 直连，587/25 要关掉 SSL 走 STARTTLS。
 * 改端口比改开关更常见，所以这里先自动换一种方式重试，别让用户对着 OpenSSL 报错猜。
 */
export function isTlsVersionError(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code ?? '';
  const msg = err instanceof Error ? err.message : String(err);
  return /WRONG_VERSION_NUMBER|wrong version number|EPROTO/i.test(`${code} ${msg}`);
}

export interface SmtpAttemptResult {
  host: string;
  port: number;
  /** 实际连通的加密方式；可能与配置值不同（自动回退过） */
  secure: boolean;
  fellBack: boolean;
}

export class SmtpOutcomeUnknown extends Error {
  constructor(cause: unknown) {
    super('邮件服务器的接收结果待确认。请先检查「已发送」或向收件人确认，避免重复投递。', { cause });
  }
}

/** 先按配置试，TLS 版本不匹配就换一种加密方式再试一次 */
async function attemptWithFallback<T>(cfg: SmtpConfig, run: (t: ReturnType<typeof transportOf>) => Promise<T>): Promise<SmtpAttemptResult> {
  const first = transportOf(cfg);
  try {
    await run(first);
    return { host: cfg.host, port: cfg.port, secure: cfg.secure, fellBack: false };
  } catch (err) {
    if (err instanceof SmtpOutcomeUnknown || !isTlsVersionError(err)) throw err;
    const alt: SmtpConfig = { ...cfg, secure: !cfg.secure };
    const second = transportOf(alt);
    try {
      await run(second);
      return { host: alt.host, port: alt.port, secure: alt.secure, fellBack: true };
    } finally {
      second.close();
    }
  } finally {
    first.close();
  }
}

/** 认证 + 连通性测试（设置页「测试发信」用） */
export async function verifySmtp(cfg: SmtpConfig): Promise<SmtpAttemptResult> {
  return attemptWithFallback(cfg, (t) => t.verify());
}

/** 投递一封已经组装好的原文（envelope 与头部解耦，Bcc 只出现在信封里） */
export async function sendRawMail(
  cfg: SmtpConfig,
  envelope: { from: string; to: string[] },
  raw: Buffer,
): Promise<SmtpAttemptResult> {
  return attemptWithFallback(cfg, async (transport) => {
    let readingMessage = false;
    const stream = Readable.from((function* () {
      readingMessage = true;
      yield raw;
    })());
    try {
      await transport.sendMail({ envelope, raw: stream });
    } catch (err) {
      const { command, responseCode } = (err ?? {}) as { command?: string; responseCode?: number };
      const rejected = (responseCode ?? 0) >= 400 && (responseCode ?? 0) < 600 &&
        /^(MAIL FROM|RCPT TO|DATA)$/.test(command ?? '');
      // Nodemailer 会提前读取少量原文。开始读取后若连接断开且没有明确拒绝，保留待确认状态。
      if (readingMessage && !rejected) throw new SmtpOutcomeUnknown(err);
      throw err;
    } finally {
      stream.destroy();
    }
  });
}

/** SMTP 的报错信息经常只有一行状态码，补一点可读性 */
export function describeSmtpError(err: unknown, host?: string | null, fromAddr?: string | null): string {
  const msg = err instanceof Error ? err.message : String(err);
  const h = (host || '').trim().toLowerCase();
  const looksGmail = /(^|\.)gmail\.com$/.test(h) || /^smtp\.google(mail)?\.com$/.test(h);
  if (isTlsVersionError(err)) {
    return `${msg}（这个端口没有直接说 TLS：465 才是 SSL 直连，587 或 25 需要关掉「发信 SSL/TLS 加密」走 STARTTLS。程序已自动换一种方式试过仍失败，请核对端口）`;
  }
  // 5.1.7 / Invalid address / Sender address rejected 都发生在 MAIL FROM 这一步：
  // 服务器认下了账号，但不认这个「发件人地址」。收件人写错不会报这个。
  if (/5\.1\.7|Invalid address|Invalid sender|Sender address rejected|must be same as authorization|not own the address/i.test(msg)) {
    const who = fromAddr ? `「${fromAddr}」` : '这一格';
    return `${msg}（服务器拒收的是「发件地址」${who}，不是收件人。请到账号设置里检查这一格：必须是这个邮箱真实拥有的地址，多数邮箱（QQ/163/腾讯企业邮/Exchange）还要求它与登录账号完全一致，别名要先在网页端添加并验证。常见坑是地址里混了全角＠或零宽字符，重新手打一遍即可）`;
  }
  if (/Invalid login|535|authentication/i.test(msg)) {
    if (looksGmail) {
      return `${msg}（Gmail 不能用账号登录密码：先在 Google 账号里开启两步验证，再生成「应用专用密码」，填到授权码一栏）`;
    }
    return `${msg}（多数邮箱要求用「授权码」而不是登录密码，并先在邮箱设置里开启 SMTP 服务）`;
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(msg)) return `${msg}（SMTP 主机名解析失败，检查设置里的服务器地址）`;
  if (/ETIMEDOUT|timeout|ESOCKET|ECONNRESET/i.test(msg)) {
    if (looksGmail) {
      return `${msg}（Gmail 的 465 / 587 / 25 三个发信端口在国内网络都被阻断，这不是填错了。要么改用其他账号发信，要么给这个账号配一台海外中转机：服务器填中转机地址，TLS 服务器名填 smtp.gmail.com）`;
    }
    return `${msg}（连接超时：多半是这个端口没开。常见两种配置——465 + 打开 SSL 直连，或 587 + 关闭 SSL 走 STARTTLS，可以两个都试一下）`;
  }
  if (/certificate|self.signed/i.test(msg)) return `${msg}（证书校验失败，自建服务器可在账号里允许自签名证书；走中转时请把「TLS 服务器名」填成真实域名）`;
  return msg;
}
