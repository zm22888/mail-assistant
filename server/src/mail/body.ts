/**
 * 正文懒加载与解析结果入库。
 *
 * IMAP 用 UID 取原文，POP3 不能直接用序号（删信后会漂移），要先 UIDL 找到当前序号再 RETR。
 * 解析与落库逻辑两条链路完全共用，避免出现「IMAP 能搜到、POP3 搜不到」这类分叉。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db, sqlite } from '../db';
import { accounts, attachments, folders, messages } from '../db/schema';
import type { MessageRow } from '../db/schema';
import { config } from '../config';
import { resolveAccountServerConfig } from './account';
import { normalizeProtocol } from './types';
import type { ParsedMail } from './parse';
import { parseMail } from './parse';
import { fetchRawMessage, withClient } from '../imap/client';
import { connectPop3 } from '../pop3/client';
import { purgeMessageAttachments } from '../db/purge';

function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[/\\:*?"<>|\x00-\x1f]/g, '_').slice(0, 120).trim();
  return cleaned || 'file';
}

/** POP3：按 UIDL 定位当前序号后 RETR 整封原文 */
async function fetchRawPop3(msg: MessageRow): Promise<Buffer> {
  if (!msg.remoteId) throw new Error('该邮件缺少 UIDL，无法定位');
  const acc = db.select().from(accounts).where(eq(accounts.id, msg.accountId)).get();
  if (!acc) throw new Error('账号不存在');
  const client = await connectPop3(await resolveAccountServerConfig(acc));
  try {
    const refs = await client.uidl();
    const hit = refs.find((r) => r.uidl === msg.remoteId);
    if (!hit) throw new Error('服务器上已找不到该邮件（可能已在其它客户端删除）');
    return await client.retr(hit.num);
  } finally {
    await client.quit();
  }
}

/** 附件先落盘（文件系统不参与事务），再一次性写库；fetchedAt 落库即表示已加载 */
export function storeParsedMessage(msg: { id: string }, parsed: ParsedMail): void {
  // 重新解析前先清掉上一次的附件记录与文件，避免重复累积
  purgeMessageAttachments(msg.id);

  const attRows: (typeof attachments.$inferInsert)[] = [];
  let idx = 0;
  for (const att of parsed.attachments) {
    idx += 1;
    const safeName = sanitizeFilename(att.filename || `attachment-${idx}`);
    const relPath = `${msg.id}/${String(idx).padStart(3, '0')}__${safeName}`;
    const absPath = path.join(config.attachmentDir, ...relPath.split('/'));
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, att.content);
    attRows.push({
      id: crypto.randomUUID(),
      messageId: msg.id,
      filename: att.filename || null,
      contentType: att.contentType,
      size: att.content.length,
      path: relPath,
    });
  }

  // 正文与附件记录同一事务写入：失败则不写 fetchedAt，下次访问可重试
  sqlite.transaction(() => {
    db.update(messages)
      .set({
        bodyText: parsed.bodyText,
        bodyHtml: parsed.bodyHtml,
        snippet: parsed.snippet,
        hasAttachments: attRows.length > 0,
        fetchedAt: Date.now(),
      })
      .where(eq(messages.id, msg.id))
      .run();
    if (attRows.length > 0) db.insert(attachments).values(attRows).run();
  })();
}

/** 拉取正文并入库（GET /api/messages/:id 首次访问时触发） */
export async function loadMessageBody(msg: MessageRow): Promise<void> {
  const folder = db.select().from(folders).where(eq(folders.id, msg.folderId)).get();
  const acc = db.select().from(accounts).where(eq(accounts.id, msg.accountId)).get();
  if (!folder || !acc) throw new Error('账号或文件夹不存在');

  const raw =
    normalizeProtocol(acc.protocol) === 'pop3'
      ? await fetchRawPop3(msg)
      : await withClient(await resolveAccountServerConfig(acc), (client) => fetchRawMessage(client, folder.path, msg.uid));
  if (!raw || raw.length === 0) throw new Error('服务器未返回邮件内容');

  storeParsedMessage(msg, await parseMail(raw));
}
