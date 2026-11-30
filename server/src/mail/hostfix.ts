/**
 * 主机名与授权码的入口清洗。
 *
 * 用户手填服务器地址时最常见的两类错误，报错都极其难懂：
 *   1. 把 Gmail 写成 imap.google.com —— google.com 不是邮箱域名，993 上没有服务，
 *      表现为「Client network socket disconnected before secure TLS connection was established」；
 *   2. 从 Google 账号页复制应用密码时带上了 4 个空格（xxxx xxxx xxxx xxxx），
 *      部分服务端会判定凭据错误，表现为 535 认证失败。
 * 两种都能在落库前确定性地纠正，所以直接在这里改掉，只把纠正结果回给前端提示。
 */

export type MailHostRole = 'imap' | 'pop3' | 'smtp';

/** Google 邮箱的真实域名。google.com 只有网页版，不是 IMAP/SMTP 服务器 */
const GOOGLE_MAIL_DOMAIN = 'gmail.com';

const ROLE_PREFIX: Record<MailHostRole, string> = {
  imap: 'imap',
  pop3: 'pop',
  smtp: 'smtp',
};

/** 去掉 scheme、路径、首尾空白与结尾的点，统一小写 */
export function cleanHost(raw: string): string {
  let h = String(raw || '').trim();
  h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const slash = h.indexOf('/');
  if (slash >= 0) h = h.slice(0, slash);
  h = h.replace(/\s+/g, '');
  return h.replace(/\.+$/, '').toLowerCase();
}

/**
 * 纠正已知写错的邮件服务器域名。
 * correctedFrom 非空表示改过，前端可以提示一句「已自动改为 xxx」。
 */
export function fixMailHost(raw: string, role: MailHostRole): { host: string; correctedFrom: string | null } {
  const host = cleanHost(raw);
  if (!host) return { host, correctedFrom: null };
  const prefix = ROLE_PREFIX[role];

  // 只给域名：gmail.com / google.com
  if (host === GOOGLE_MAIL_DOMAIN || host === 'googlemail.com') {
    return { host: `${prefix}.${host}`, correctedFrom: host };
  }
  if (host === 'google.com') {
    return { host: `${prefix}.${GOOGLE_MAIL_DOMAIN}`, correctedFrom: host };
  }

  // imap.google.com / smtp.google.com / pop.google.com / mail.google.com
  const m = /^(imap|smtp|pop3?|mail)\.google\.com$/.exec(host);
  if (m) {
    // mail.google.com 是网页版入口，按用途映射到对应的真实服务
    const want = m[1] === 'mail' ? prefix : m[1] === 'pop3' ? 'pop' : m[1];
    return { host: `${want}.${GOOGLE_MAIL_DOMAIN}`, correctedFrom: host };
  }

  // xxx.gmail.com 但前缀写错（如 mail.gmail.com 之外的自造前缀）
  const g = /^([a-z0-9-]+)\.gmail\.com$/.exec(host);
  if (g && !['imap', 'smtp', 'pop', 'pop3'].includes(g[1])) {
    return { host: `${prefix}.${GOOGLE_MAIL_DOMAIN}`, correctedFrom: host };
  }

  return { host, correctedFrom: null };
}

/**
 * 规范授权码：Google 应用密码是 16 位字母数字，页面上按 4 组展示。
 * 只在「确实像应用密码」时才去掉空格，避免误伤真含空格的普通密码。
 */
export function normalizeAuthSecret(raw: string, host?: string | null): string {
  const secret = String(raw ?? '');
  const h = cleanHost(host || '');
  const gmailish = /(^|\.)(gmail|googlemail)\.com$/.test(h) || /(^|\.)google\.com$/.test(h);

  // 零宽字符/全角空格一律清掉，肉眼看不见但会让认证失败
  const detangled = secret.replace(/[\u200b-\u200d\ufeff\u3000]/g, '');

  // 形如 "xslm axeb mkvc aqqi"：4 组 4 位，无论主机是哪家都按应用密码处理
  if (/^\s*(?:[A-Za-z0-9]{4}\s+){3}[A-Za-z0-9]{4}\s*$/.test(detangled)) {
    return detangled.replace(/\s+/g, '');
  }

  // Gmail 主机上，任何 16 位字母数字（允许夹空格）都当成应用密码
  if (gmailish) {
    const squeezed = detangled.replace(/\s+/g, '');
    if (/^[A-Za-z0-9]{16}$/.test(squeezed)) return squeezed;
  }

  return detangled.trim();
}

/** 命中 Google 邮箱域名（用于按服务商给专门的提示） */
export function isGmailHost(host?: string | null): boolean {
  const h = cleanHost(host || '');
  return /(^|\.)(gmail|googlemail)\.com$/.test(h) || /\.google\.com$/.test(h);
}
