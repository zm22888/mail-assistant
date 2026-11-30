/**
 * 组信：把写作器的字段变成一封完整的 RFC822 原文。
 *
 * 为什么要自己编原文（而不是直接 transport.sendMail(fields)）：
 *  1. 发完要 APPEND 一份到服务器「已发送」，必须拿到同一份字节，Message-ID 才会一致；
 *  2. Bcc 只允许进 SMTP 信封，不能写进头部（否则收件人能看到密送名单）。
 * 所以统一走 MailComposer 编出 raw，再用 raw + envelope 投递。
 */
import crypto from 'node:crypto';
import MailComposer from 'nodemailer/lib/mail-composer';

export interface MailAddress {
  name: string | null;
  address: string;
}

export interface MailAttachment {
  filename: string;
  contentType: string | null;
  content: Buffer;
}

export interface ComposeInput {
  fromName: string | null;
  fromAddr: string;
  to: MailAddress[];
  cc: MailAddress[];
  bcc: MailAddress[];
  subject: string;
  text: string;
  html?: string | null;
  inReplyTo?: string | null;
  references?: string[];
  attachments?: MailAttachment[];
  date?: Date;
}

export interface ComposedMail {
  raw: Buffer;
  messageId: string;
  envelope: { from: string; to: string[] };
  /** 实际用于 From / 信封的地址（已清洗过） */
  fromAddr: string;
  subject: string;
  toAddrs: string;
  ccAddrs: string | null;
  bccCount: number;
}

/** 组信阶段的错误：路由层直接把它变成 400，不做重试 */
export class ComposeError extends Error {}

/** 只接受最常见的邮箱写法，够用且避免把奇怪的东西塞进 SMTP 命令 */
const ADDR_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/** 头部字段里出现 CR/LF 就是 header injection，一律抹掉 */
function oneLine(s: string): string {
  return s.replace(/[\r\n]+/g, ' ').trim();
}

/** 是不是一个能直接拿去当 From 的邮箱地址 */
export function isEmailAddress(s: string): boolean {
  return ADDR_RE.test((s || '').trim());
}

/**
 * 把用户手输的地址洗成 SMTP 能吃的纯地址。
 *
 * 为什么需要：`MAIL FROM` 这一步服务器只认纯地址，任何多余字节都会被判
 * 「501 5.1.7 Invalid address」——而从网页/输入法复制粘贴来的地址里经常藏着
 * 零宽字符、全角符号、不换行空格，肉眼看完全正常，排查起来极费劲。
 * 这里顺手把 `名字 <a@b>` 这种写法里的地址提出来。
 */
export function cleanAddress(raw: string): string {
  let s = (raw || '')
    // 零宽字符、BOM、不换行空格、全角空格：肉眼不可见，但会让服务器判非法
    .replace(/[\u200b-\u200f\u2028\u2029\u2060\ufeff]/g, '')
    .replace(/[\u00a0\u3000]/g, ' ')
    // 全角＠全角．全角－：中文输入法下极易打出来
    .replace(/\uff20/g, '@')
    .replace(/\uff0e/g, '.')
    .replace(/\uff0d/g, '-')
    .trim();
  const m = s.match(/<([^<>]+)>/);
  if (m) s = m[1].trim();
  // 去掉地址内部残留的空白（"a @ b.com"）
  s = s.replace(/\s+/g, '');
  const at = s.lastIndexOf('@');
  if (at > 0) s = s.slice(0, at) + '@' + s.slice(at + 1).toLowerCase();
  // 结尾的点是常见手误（a@b.com.）
  return s.replace(/\.+$/, '');
}

/** 清洗后仍是合法地址就返回它，否则返回 null */
export function normalizeFromAddr(raw: string | null | undefined): string | null {
  const s = cleanAddress(String(raw ?? ''));
  return s && isEmailAddress(s) ? s : null;
}

/**
 * 把「发件地址」这一格补成完整地址。
 *
 * 企业邮箱的登录名常常是短名（alice），用户照着账号名填进发件地址也顺手，
 * 但服务器只认完整地址：`MAIL FROM:<alice>` 会直接被判 501 5.1.7 Invalid address。
 * 地址不完整就按收信域名补齐（mail.example.com → alice@example.com），
 * 这样用户填短名也能发出去，而不是对着 501 猜。
 */
export function completeFromAddr(
  raw: string | null | undefined,
  username?: string | null,
  host?: string | null,
): string | null {
  const s = cleanAddress(String(raw ?? ''));
  if (!s) return null;
  if (s.includes('@')) return isEmailAddress(s) ? s : null;
  if (!username && !host) return null;
  return normalizeFromAddr(guessFromAddr(s, host));
}

/**
 * 推断发件地址：企业邮箱的登录名常是短名（alice），真正的地址要从收信主机补域名
 * （mail.example.com → alice@example.com）。登录名本身是邮箱时原样返回。
 */
export function guessFromAddr(username: string, host?: string | null): string {
  const u = cleanAddress(username);
  if (!u) return '';
  if (u.includes('@')) return u;
  const h = (host || '').trim().toLowerCase();
  if (!h) return u;
  const domain = h.replace(/^(mail|smtp|imap|pop3?|mx|webmail)[.-]/, '');
  return cleanAddress(`${u}@${domain}`);
}

export function parseAddressOne(raw: string): MailAddress | null {
  const s = raw.trim();
  if (!s) return null;
  // "张三 <a@b.com>" / "\"张三\" <a@b.com>" / "a@b.com"
  const m = s.match(/^(.{0,200}?)<([^<>]+)>$/);
  let name: string | null = null;
  let addr = s;
  if (m) {
    name = oneLine(m[1].replace(/^["']|["']$/g, '')).slice(0, 120) || null;
    addr = m[2].trim();
  }
  // 收件人统一小写：各家邮箱对大小写都不敏感，全小写才能正确去重
  addr = cleanAddress(oneLine(addr)).toLowerCase();
  if (!ADDR_RE.test(addr)) return null;
  return { name, address: addr };
}

/**
 * 解析收件人输入：支持逗号 / 分号 / 换行分隔，也支持 "张三 <a@b.com>"。
 * 有一个解析不了就整体报错（避免"以为发给了三个人，其实只发给两个"）。
 */
export function parseRecipients(input: unknown, field: string): MailAddress[] {
  const rawList: string[] = Array.isArray(input)
    ? input.map((v) => String(v))
    : typeof input === 'string'
      ? input.split(/[,;\n]/)
      : [];
  const out: MailAddress[] = [];
  const bad: string[] = [];
  for (const item of rawList) {
    const s = item.trim();
    if (!s) continue;
    const parsed = parseAddressOne(s);
    if (parsed) out.push(parsed);
    else bad.push(s);
  }
  if (bad.length > 0) {
    throw new ComposeError(`${field} 里有 ${bad.length} 个地址格式不对：${bad.slice(0, 3).join('、')}`);
  }
  // 去掉重复地址（同名不同大小写也算重复）
  const seen = new Set<string>();
  return out.filter((a) => {
    if (seen.has(a.address)) return false;
    seen.add(a.address);
    return true;
  });
}

/**
 * 轻量 HTML 清洗：写作器生成的内容本身可控，这里主要防两类问题——
 * 把脚本标签一起发出去（对方客户端可能执行）、以及 javascript: 链接。
 */
export function sanitizeHtml(html: string): string {
  return html
    .replace(/<\s*(script|iframe|object|embed|link|meta)[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*(script|iframe|object|embed|link|meta)[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*("|')\s*javascript:[^"']*\2/gi, '$1="#"');
}

/** 纯文本正文转 HTML（保留换行），用于只有文本时的回落 */
export function textToHtml(text: string): string {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<div style="white-space:pre-wrap;font-size:15px;line-height:1.7">${esc}</div>`;
}

function formatAddr(a: MailAddress): { name?: string; address: string } {
  return a.name ? { name: a.name, address: a.address } : { address: a.address };
}

/** 编出原文与信封 */
export async function composeMail(input: ComposeInput): Promise<ComposedMail> {
  if (input.to.length === 0) throw new ComposeError('至少需要一个收件人');
  const total = input.to.length + input.cc.length + input.bcc.length;
  if (total > 100) throw new ComposeError('收件人（含抄送密送）超过 100 个，请分开发送');

  // 发件地址是 SMTP 信封里最容易被服务器挑错的一格：不合法会在 MAIL FROM
  // 阶段被拒（501 5.1.7），所以宁可在这里拦下来，也不要让它带着脏字节去撞服务器
  const fromAddr = normalizeFromAddr(input.fromAddr);
  if (!fromAddr) {
    throw new ComposeError(
      `发件地址「${(input.fromAddr || '').trim() || '空'}」不是一个合法邮箱地址，请到账号设置里修改（例如 name@example.com）`,
    );
  }

  const subject = oneLine(input.subject).slice(0, 300);
  const text = input.text ?? '';
  if (!text.trim() && !input.html) throw new ComposeError('正文是空的');

  const domain = fromAddr.split('@')[1] || 'localhost';
  const messageId = `<${crypto.randomUUID()}@${domain}>`;

  const attachments = (input.attachments ?? []).map((a) => ({
    filename: a.filename,
    contentType: a.contentType || undefined,
    content: a.content,
  }));

  const composer = new MailComposer({
    from: formatAddr({ name: input.fromName, address: fromAddr }),
    to: input.to.map(formatAddr),
    cc: input.cc.length ? input.cc.map(formatAddr) : undefined,
    subject,
    text,
    html: input.html ? sanitizeHtml(input.html) : undefined,
    messageId,
    date: input.date ?? new Date(),
    inReplyTo: input.inReplyTo || undefined,
    references: input.references && input.references.length ? input.references : undefined,
    attachments: attachments.length ? attachments : undefined,
    // 只应用自己的标识别，不泄露客户端细节
    headers: { 'X-Mailer': 'MailAssistant' },
  });

  const raw = await new Promise<Buffer>((resolve, reject) => {
    composer.compile().build((err: Error | null, message: Buffer) => {
      if (err) reject(err);
      else resolve(message);
    });
  });

  return {
    raw,
    messageId,
    // Bcc 只在这里出现，不写进头部
    envelope: { from: fromAddr, to: [...input.to, ...input.cc, ...input.bcc].map((a) => a.address) },
    subject,
    toAddrs: input.to.map((a) => a.address).join(', '),
    ccAddrs: input.cc.length ? input.cc.map((a) => a.address).join(', ') : null,
    bccCount: input.bcc.length,
    fromAddr,
  };
}
