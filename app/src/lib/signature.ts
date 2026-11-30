/**
 * 邮件签名：把「纯文本签名」变成正文里的一个可识别区块。
 *
 * 存的是纯文本（用户在设置里用多行输入框编辑，见 server/src/mail/signature.ts），
 * 渲染时转成一个带 `data-mail-sig` 标记的 <div>，好处是：
 *  - 换发件账号时能把旧签名**原地替换**掉，而不是越叠越多；
 *  - 用户照样可以在正文里直接改签名（改完就以正文为准，不再受设置约束）；
 *  - 纯文本客户端靠 htmlToPlain 把它转成标准的 `-- ` 分隔行。
 *
 * 用内联样式而不是 class：这段 HTML 会原样进 MIME，收件端没有我们的 CSS。
 */

/** 标记属性：只用来定位，不会显示。属性值用 1 便于正则宽松匹配 */
export const SIG_ATTR = 'data-mail-sig';

const SIG_RE = new RegExp(`<div[^>]*${SIG_ATTR}[^>]*>([\\s\\S]*?)<\\/div>`, 'i');
const SIG_RE_G = new RegExp(`<div[^>]*${SIG_ATTR}[^>]*>([\\s\\S]*?)<\\/div>`, 'gi');

/** 留白：文案里统一用不到两行的空行 */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 签名块。分隔线用 rgba 灰而不是固定 #ddd：
 * 编辑器有深色模式，固定浅灰在深底上要么看不见要么刺眼。
 */
export function signatureHtml(signature: string | null | undefined): string {
  const text = (signature ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return '';
  const lines = text.split('\n').map((line) => escapeHtml(line));
  return (
    `<div ${SIG_ATTR}="1" style="margin:14px 0 12px;padding-top:10px;` +
    `border-top:1px solid rgba(128,128,128,.4);font-size:13px;line-height:1.65;opacity:.85">` +
    `${lines.join('<br>')}</div>`
  );
}

/**
 * 可写落点：签名前面必须留一个能让光标落下的空段落。
 *
 * 新邮件、回复都从空正文开始，若正文里只有签名块，整个编辑区就是那一个 div：
 * 用户点不到签名上方，视觉上就成了「没地方写内容」。所以签名前面补一个空段落，
 * 邮件源码里也就是多一行空白，不影响观感。
 */
export const WRITE_SLOT = '<div><br></div>';

/** 去掉标签、实体与空白后是不是什么都没有 */
function isBlank(html: string): boolean {
  return !(html || '')
    .replace(/<br\s*\/?>/gi, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .trim();
}

/** 签名前面没有正文时补一个空段落，让用户有地方下笔 */
export function ensureWriteSlot(prefix: string): string {
  return isBlank(prefix) ? WRITE_SLOT : prefix;
}

/** 正文里是否已经有签名块 */
export function hasSignature(html: string): boolean {
  return SIG_RE.test(html || '');
}

/** 取出正文里的签名（纯文本形式），没有则返回 null */
export function readSignature(html: string): string | null {
  const m = (html || '').match(SIG_RE);
  if (!m) return null;
  return m[1]
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .trim();
}

/**
 * 引文起点：回复的「在 … 写道：」、转发的「---------- 转发的邮件 ----------」。
 * 这两行都由写作器自己生成（plainTextToHtml 包在一个 pre-wrap 的 div 里），
 * 所以按「div 开头紧跟这两句」去找，比满篇搜“写道”要稳。
 */
const QUOTE_START =
  /<div[^>]*>(?:\s|<br\s*\/?>)*(在[^<]{0,160}?写道：|-{2,}\s*转发的邮件\s*-{2,})/i;

/** 插到引文之前；认不出引文就退回末尾（宁可在下面，也不要盖住别人的原文） */
function insertBefore(src: string, block: string): string {
  const m = src.match(QUOTE_START);
  if (!m || m.index === undefined) return `${src}${block}`;
  return `${ensureWriteSlot(src.slice(0, m.index))}${block}${src.slice(m.index)}`;
}

/**
 * 换签名：有旧块就原地换掉（位置不变，回复时仍停在引文上方），没有就插到引文之前。
 * 新签名为空 = 删掉旧块。正文里找不到旧块且新签名非空时**也插入**——
 * 旧草稿（签名功能上线前写的）、或者「用错账号回了别人的信又切回来」都是这种情况。
 *
 * 任何一条路径都保证签名前面有可写落点，否则用户只能往签名里打字。
 */
export function swapSignature(html: string, signature: string | null | undefined): string {
  const src = html || '';
  const next = signatureHtml(signature);
  const m = src.match(SIG_RE);
  if (m) {
    const at = m.index ?? 0;
    const before = src.slice(0, at);
    const after = src.slice(at + m[0].length);
    if (!next) {
      // 连签名带它前面那个落点一起收掉，否则正文里留一个打不掉的空行
      const left = isBlank(before) ? '' : before;
      return (left + after).replace(/^(?:\s|<br\s*\/?>)+/i, '').replace(/\s+$/, '');
    }
    return `${ensureWriteSlot(before)}${next}${after}`;
  }
  if (!next) return src;
  if (isBlank(src)) return `${WRITE_SLOT}${next}`;
  return insertBefore(src, next);
}

/**
 * 正文是否为空（签名不算正文）。
 * 没这个判断的话，「正文空 + 有签名」会被当成有内容，一封只有签名的空信就发出去了。
 */
export function isBodyEmpty(html: string): boolean {
  const s = (html || '')
    .replace(SIG_RE_G, '')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .trim();
  return !s;
}

/**
 * HTML → 纯文本（用于 multipart/alternative 的 text 部分）。
 * 签名块额外补一行 `-- `：纯文本客户端的签名惯例，也让签名和正文有明确分界。
 */
export function htmlToPlain(html: string): string {
  let s = (html || '').replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(SIG_RE_G, (_all, inner: string) => `\n-- \n${inner.replace(/<[^>]+>/g, '')}\n`);
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|blockquote|ul|ol)>/gi, '\n').replace(/<[^>]+>/g, '');
  s = s
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
  return s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
