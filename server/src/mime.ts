/**
 * 解码 MIME 编码词（=?charset?B/Q?...?=），很多老邮件服务器 ENVELOPE 里的
 * subject / name 是原始编码形式，imapflow 不会代为解码，需要自己处理。
 */
const ENC_WORD_RE = /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g;

function decodeBytes(bytes: number[], charset: string): string {
  try {
    return new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(new Uint8Array(bytes));
  } catch {
    // 不认识的 charset（如 gb18030 之外的冷门编码）退回 utf-8
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
    } catch {
      return Buffer.from(bytes).toString('latin1');
    }
  }
}

function decodeOneWord(charset: string, type: string, data: string): string {
  const bytes: number[] = [];
  if (type.toLowerCase() === 'b') {
    const buf = Buffer.from(data, 'base64');
    for (const b of buf) bytes.push(b);
  } else {
    // Q 编码：_ 代表空格，=XX 十六进制转义
    const s = data.replace(/_/g, ' ');
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) {
        bytes.push(parseInt(s.slice(i + 1, i + 3), 16));
        i += 2;
      } else {
        bytes.push(s.charCodeAt(i) & 0xff);
      }
    }
  }
  return decodeBytes(bytes, charset);
}

export function decodeMimeWords(input?: string | null): string | null {
  if (!input) return null;
  const decoded = input.replace(ENC_WORD_RE, (_m, cs, type, data) => decodeOneWord(cs, type, data));
  // 相邻编码词解码后中间不应残留空格（RFC 2047 折叠规则）
  return decoded.replace(/\?=\s+=\?/g, '').trim() || decoded.trim();
}

/** 极简 HTML 去标签，用于没有纯文本版本时的摘要兜底 */export function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * 附件下载用的 Content-Type。
 *
 * 现实里有不少邮件（如 QQ 邮箱的电子票据）把 xls / zip 附件错误地声明成
 * `text/html`。直接透传会让浏览器有机会把它们当页面处理，所以对被声明为
 * 可渲染类型的附件按扩展名纠正，识别不出时统一降级为 octet-stream。
 */
const RENDERABLE_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
]);

const EXT_TYPES: Record<string, string> = {
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pdf: 'application/pdf',
  zip: 'application/zip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
  txt: 'text/plain',
  csv: 'text/csv',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mp3: 'audio/mpeg',
};

export function attachmentContentType(filename: string | null, declared: string | null): string {
  const declaredBase = (declared || '').split(';')[0].trim().toLowerCase();
  if (declaredBase && !RENDERABLE_TYPES.has(declaredBase)) return declaredBase;

  const ext = (filename || '').split('.').pop()?.toLowerCase() || '';
  return EXT_TYPES[ext] || 'application/octet-stream';
}
