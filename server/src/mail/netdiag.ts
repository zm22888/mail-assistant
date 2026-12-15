/**
 * 收信链路（IMAP / POP3）的连接错误翻译。
 *
 * 底层报错全是英文加 OpenSSL 术语，用户看不懂，也分不清是「主机名写错」「端口写错」
 * 还是「网络被掐」。这里把几类高频情况翻成人话，并尽量给出下一步该改哪一格。
 * SMTP 的报错由 mail/smtp.ts 的 describeSmtpError 负责，两边分工一致。
 */
import dns from 'node:dns/promises';
import { cleanHost, isGmailHost } from './hostfix';

function codeOf(err: unknown): string {
  return String((err as { code?: string } | null)?.code ?? '');
}

function msgOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export type SyncErrorKind = 'auth' | 'network' | 'other';

export function classifySyncError(err: unknown): SyncErrorKind {
  const info = err as { kind?: SyncErrorKind; authenticationFailed?: boolean; serverResponseCode?: string; cause?: unknown } | null;
  if (info?.kind === 'auth' || info?.kind === 'network') return info.kind;
  const text = `${msgOf(err)} ${codeOf(err)} ${info?.serverResponseCode ?? ''}`;
  if (info?.authenticationFailed ||
      /AUTHENTICATIONFAILED|Authorization failed|Invalid credentials|LOGIN failed|authentication failed|auth fail|invalid_grant|登录失败|认证失败|授权码.*失效|重新授权/i.test(text)) {
    return 'auth';
  }
  if (/ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|ETIMEOUT|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|EPIPE|NoConnection|SocketTimeout|timed? ?out|timeout|connection (?:closed|lost)|socket (?:hang up|closed)|超时|连接.*断开/i.test(text)) {
    return 'network';
  }
  return info?.cause && info.cause !== err ? classifySyncError(info.cause) : 'other';
}

/** 198.18.0.0/15 是 Clash / Mihomo 一类代理的 fake-ip 默认段 */
function isFakeIp(ip: string): boolean {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return false;
  return p[0] === 198 && (p[1] === 18 || p[1] === 19);
}

export interface HostDiagnosis {
  /** 解析到的地址（便于用户自查） */
  addresses: string[];
  /** 额外的中文提示，没问题时为 null */
  note: string | null;
}

/**
 * 连接失败时补一次 DNS 诊断：域名解析不到、或者被代理接管成 fake-ip，
 * 都会表现成「连不上」，但处理方式完全不同，值得单独点名。
 */
export async function diagnoseHost(host: string): Promise<HostDiagnosis> {
  const h = cleanHost(host);
  if (!h) return { addresses: [], note: null };
  let addresses: string[] = [];
  try {
    const list = await dns.lookup(h, { all: true });
    addresses = list.map((x) => x.address);
  } catch {
    return { addresses: [], note: `域名 ${h} 在本机解析不到，请检查是否拼错。` };
  }
  const fake = addresses.filter(isFakeIp);
  if (fake.length > 0) {
    return {
      addresses,
      note:
        `注意：${h} 被解析到 ${fake[0]}，这是代理软件（Clash / Mihomo 等）的 fake-ip 保留段，` +
        '说明本机 DNS 已被代理接管。若代理没有放行这个域名，连接会在 TLS 握手阶段被直接断开。' +
        '可先退出代理或把该域名加入直连规则再试。',
    };
  }
  return { addresses, note: null };
}

/**
 * 把 Node/OpenSSL 的底层错误翻成可操作的中文。
 * 保留原始信息在末尾，便于用户复制反馈。
 */
export function describeConnectError(err: unknown, host?: string | null): string {
  const code = codeOf(err);
  const msg = msgOf(err);
  const h = cleanHost(host || '');
  const raw = msg && !msg.includes(code) ? `（原始错误：${msg}）` : '';

  if (/disconnected before secure TLS|ECONNRESET.*TLS|socket hang up/i.test(`${msg} ${code}`)) {
    if (isGmailHost(h)) {
      return (
        '服务器在 TLS 握手阶段就断开了连接。Gmail 的收信地址是 imap.gmail.com（POP3 是 pop.gmail.com），' +
        '不是 imap.google.com；端口 IMAP 填 993、POP3 填 995。' +
        '若地址和端口都对，则多半是网络把连接掐断了（境外 993 端口常见）。' +
        raw
      );
    }
    return (
      '服务器在 TLS 握手阶段断开了连接。通常是服务器地址或端口写错：' +
      'IMAP 加密端口 993（明文 143）、POP3 加密端口 995（明文 110），' +
      '也可能是网络/代理中途拦截。' + raw
    );
  }
  if (/ECONNREFUSED/i.test(`${msg} ${code}`)) {
    return `对方端口没有开放（连接被拒绝）。请核对端口：IMAP 993、POP3 995，并确认服务器地址是收信服务器而不是网页地址。${raw}`;
  }
  if (/ENOTFOUND|EAI_AGAIN/i.test(`${msg} ${code}`)) {
    return `域名${h ? ` ${h} ` : ''}解析失败，请检查拼写（例如 Gmail 是 imap.gmail.com）。${raw}`;
  }
  if (/ETIMEDOUT|connect-timeout|timeout/i.test(`${msg} ${code}`)) {
    return (
      `连接${h ? ` ${h} ` : ''}超时，服务器没有响应。可能是网络不通、端口被阻断，` +
      '或者该地址在当前网络下不可达。' + raw
    );
  }
  if (/self[- ]signed|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER|CERT_/i.test(`${msg} ${code}`)) {
    return (
      '服务器证书校验失败。若这是你自己的自建服务器，可勾选「允许自签名证书」；' +
      '若走的是中转，需要在「TLS 服务器名」里填真实域名（如 imap.gmail.com），否则证书对不上中转机。' + raw
    );
  }
  if (/wrong version number|WRONG_VERSION_NUMBER|EPROTO/i.test(`${msg} ${code}`)) {
    return `这个端口没有直接说 TLS：应确认端口与加密开关配套（IMAP 993 加密 / 143 明文，POP3 995 加密 / 110 明文）。${raw}`;
  }
  if (/AUTHENTICATIONFAILED|Invalid credentials|LOGIN failed|authentication/i.test(msg)) {
    if (isGmailHost(h)) {
      return '认证失败。Gmail 不接受账号登录密码，密码栏要填 16 位「应用专用密码」（需先开启两步验证）。' + raw;
    }
    return '认证失败。多数邮箱要用「授权码」而不是登录密码，并先在邮箱设置里开启 IMAP/POP3 服务。' + raw;
  }
  return msg || code || '未知错误';
}
