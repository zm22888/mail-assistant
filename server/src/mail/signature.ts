/**
 * 邮件签名（纯文本，按账号各存一份）。
 *
 * 为什么是纯文本而不是 HTML：
 *  1. 设置页里用一个多行输入框编辑最自然，用户不需要懂标签；
 *  2. 用户填的 HTML 最后会被原样拼进 MIME，等于给自己开一个注入口子；
 *  3. 纯文本换行在收件端最稳，各家客户端对 <div>/<br> 的折叠规则还不一样。
 * 落库前统一把 CRLF 折成 LF、去掉首尾空行，避免同一段签名在不同系统上多出空行。
 */

/** 上限：够放公司抬头 + 联系方式，又不至于让一封信凭空胖几十 KB */
export const SIGNATURE_MAX = 4000;

/** 任意输入 → 可落库的签名；全是空白时返回 null（表示「这个账号没有签名」） */
export function sanitizeSignature(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw)
    .replace(/\r\n?/g, '\n')
    // 零宽字符与不换行空格：从网页/文档里复制签名经常夹带，肉眼完全看不出来
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!s) return null;
  return s.slice(0, SIGNATURE_MAX);
}
