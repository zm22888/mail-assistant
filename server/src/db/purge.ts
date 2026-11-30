/**
 * 统一的邮件本地数据清理：数据库行（messages + attachments）与磁盘附件目录必须一起删，
 * 否则会出现"附件行还在但文件没了"或"文件还在但没人引用"的孤儿数据。
 *
 * 注意：文件系统操作无法参与 SQLite 事务，顺序统一为「先删文件、再删库」，
 * 即使中途失败，最坏结果也只是留下无人引用的目录，不会出现库里有记录但文件缺失。
 */
import fs from 'node:fs';
import path from 'node:path';
import { eq, inArray } from 'drizzle-orm';
import { db, sqlite } from './index';
import { attachments, messages } from './schema';
import { config } from '../config';

/** SQLite 单条语句的变量数有上限，批量删除时分片 */
const CHUNK = 400;

/** 删除某封邮件对应的附件目录（attachmentDir/<messageId>/） */
function removeAttachmentDirs(messageIds: string[]): void {
  for (const id of messageIds) {
    try {
      fs.rmSync(path.join(config.attachmentDir, id), { recursive: true, force: true });
    } catch {
      /* 目录不存在或文件被占用：忽略，不影响后续删库 */
    }
  }
}

/** 只删数据库记录（attachments + messages），事务内执行 */
export const purgeMessageRows = sqlite.transaction((ids: string[]): number => {
  if (ids.length === 0) return 0;
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    db.delete(attachments).where(inArray(attachments.messageId, chunk)).run();
    db.delete(messages).where(inArray(messages.id, chunk)).run();
  }
  return ids.length;
});

/** 删除邮件及其附件（文件 + 记录），返回删除的邮件数 */
export function purgeMessagesWithFiles(ids: string[]): number {
  removeAttachmentDirs(ids);
  return purgeMessageRows(ids);
}

/** 清空单个文件夹下的全部邮件（UIDVALIDITY 变化重建、远端文件夹被删时使用） */
export function purgeFolderMessages(folderId: string): number {
  const rows = db.select({ id: messages.id }).from(messages).where(eq(messages.folderId, folderId)).all();
  const ids = rows.map((r) => r.id);
  removeAttachmentDirs(ids);
  return purgeMessageRows(ids);
}

/** 清空整个账号的邮件（删除账号时使用） */
export function purgeAccountMessages(accountId: string): number {
  const rows = db.select({ id: messages.id }).from(messages).where(eq(messages.accountId, accountId)).all();
  const ids = rows.map((r) => r.id);
  removeAttachmentDirs(ids);
  return purgeMessageRows(ids);
}

/** 清空单封邮件的附件（重新解析正文前调用，避免重复累积） */
export function purgeMessageAttachments(messageId: string): void {
  try {
    fs.rmSync(path.join(config.attachmentDir, messageId), { recursive: true, force: true });
  } catch {
    /* 忽略 */
  }
  db.delete(attachments).where(eq(attachments.messageId, messageId)).run();
}
