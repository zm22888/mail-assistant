/** 把原始邮件（或仅信头）解析成入库所需的扁平结构，IMAP 与 POP3 共用 */
import { simpleParser } from 'mailparser';
import type { AddressObject } from 'mailparser';
import { decodeMimeWords, htmlToText } from '../mime';

export interface ParsedAttachment {
  filename: string | null;
  contentType: string;
  content: Buffer;
}

export interface ParsedMail {
  messageId: string | null;
  subject: string | null;
  fromName: string | null;
  fromAddr: string | null;
  toAddrs: string | null;
  date: number | null;
  bodyText: string | null;
  bodyHtml: string | null;
  snippet: string | null;
  attachments: ParsedAttachment[];
}

function flatten(addrs: AddressObject | AddressObject[] | undefined): { name: string | null; address: string | null }[] {
  if (!addrs) return [];
  const list = Array.isArray(addrs) ? addrs : [addrs];
  const out: { name: string | null; address: string | null }[] = [];
  for (const obj of list) {
    for (const v of obj.value ?? []) out.push({ name: v.name || null, address: v.address || null });
  }
  return out;
}

/**
 * @param raw 完整邮件原文，或 POP3 `TOP n 0` 取到的「信头 + 空行」。
 *            对信头-only 的输入，`text`/`html` 为空，正文留给懒加载。
 */
export async function parseMail(raw: Buffer): Promise<ParsedMail> {
  const mail = await simpleParser(raw);
  const htmlStr = typeof mail.html === 'string' && mail.html ? mail.html : null;
  const textStr = typeof mail.text === 'string' && mail.text ? mail.text : htmlStr ? htmlToText(htmlStr) : null;
  const from = flatten(mail.from)[0];
  const toList = flatten(mail.to)
    .map((a) => a.address)
    .filter((v): v is string => !!v);
  const dateMs = mail.date ? mail.date.getTime() : null;

  return {
    messageId: mail.messageId || null,
    subject: decodeMimeWords(mail.subject) ?? null,
    fromName: decodeMimeWords(from?.name) ?? null,
    fromAddr: from?.address ?? null,
    toAddrs: toList.length ? toList.join(', ') : null,
    date: dateMs && Number.isFinite(dateMs) ? dateMs : null,
    bodyText: textStr,
    bodyHtml: htmlStr,
    snippet: textStr ? textStr.replace(/\s+/g, ' ').trim().slice(0, 160) || null : null,
    attachments: (mail.attachments ?? [])
      .filter((a) => a.content)
      .map((a) => ({
        filename: a.filename || null,
        contentType: a.contentType || 'application/octet-stream',
        content: Buffer.isBuffer(a.content) ? a.content : Buffer.from(String(a.content), 'utf8'),
      })),
  };
}
