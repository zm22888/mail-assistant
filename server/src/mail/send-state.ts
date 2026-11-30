import fs from 'node:fs';
import path from 'node:path';
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { config } from '../config';
import { db } from '../db';
import { drafts, sends, type SendRow } from '../db/schema';
import { isStagedUploadId, removeStagedUpload, type SentCopyResult } from './send';

const UPLOAD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const interruptedSendMessage = '服务重启前未能确认邮件服务器是否已接收。请检查「已发送」或向收件人确认。';
const cleanupWarning = '邮件服务器已接收，草稿或暂存附件清理稍后重试。';

function jsonArray(value: string | null): unknown[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function attachmentUploadIds(refs: unknown[]): string[] {
  return [...new Set(refs.map((ref) => (ref as { uploadId?: unknown } | null)?.uploadId).filter(isStagedUploadId))];
}

function protectedUploads(): Set<string> {
  const ids = new Set<string>();
  for (const row of db.select({ attachments: drafts.attachments }).from(drafts).all()) {
    for (const id of attachmentUploadIds(jsonArray(row.attachments))) ids.add(id);
  }
  const active = db.select({ uploadIds: sends.uploadIds }).from(sends)
    .where(inArray(sends.status, ['sending', 'unknown'])).all();
  for (const row of active) {
    for (const id of jsonArray(row.uploadIds).filter(isStagedUploadId)) ids.add(id);
  }
  return ids;
}

export function draftSend(draftId: string, includeFailed = false): SendRow | undefined {
  return db.select().from(sends)
    .where(and(eq(sends.draftId, draftId), includeFailed ? undefined : ne(sends.status, 'failed')))
    .orderBy(desc(sends.createdAt)).get();
}

function finishSendCleanup(row: SendRow): string | undefined {
  if (row.status !== 'sent' || !row.cleanupPending) return;
  try {
    if (row.draftId) db.delete(drafts).where(and(eq(drafts.id, row.draftId), eq(drafts.accountId, row.accountId))).run();
    const ids = jsonArray(row.uploadIds).filter(isStagedUploadId);
    if (ids.length) {
      const keep = protectedUploads();
      for (const id of ids) {
        if (!keep.has(id)) removeStagedUpload(id);
      }
    }
    db.update(sends).set({ cleanupPending: false, uploadIds: null }).where(eq(sends.id, row.id)).run();
  } catch (err) {
    console.warn('[send] 邮件已投递，暂存清理待重试', err);
    return cleanupWarning;
  }
}

export function sendStatus(row: SendRow, retryCleanup = false) {
  return {
    clientKey: row.id,
    subject: row.subject,
    createdAt: row.createdAt,
    status: row.status,
    messageId: row.messageId,
    error: row.error,
    copy: row.copy ? JSON.parse(row.copy) as SentCopyResult : undefined,
    warning: retryCleanup ? finishSendCleanup(row) : row.cleanupPending ? cleanupWarning : undefined,
  };
}

export function collectOutbox(now = Date.now()): void {
  const root = path.join(config.dataDir, 'outbox');
  if (!fs.existsSync(root)) return;
  const keep = protectedUploads();
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isStagedUploadId(entry.name) || keep.has(entry.name)) continue;
    try {
      if (fs.statSync(path.join(root, entry.name)).mtimeMs <= now - UPLOAD_RETENTION_MS) {
        removeStagedUpload(entry.name);
      }
    } catch (err) {
      console.warn('[send] 暂存附件清理失败', err);
    }
  }
}

export function maintainSendState(): void {
  for (const row of db.select().from(sends).where(and(eq(sends.status, 'sent'), eq(sends.cleanupPending, true))).all()) {
    finishSendCleanup(row);
  }
  collectOutbox();
}

/** 单实例启动时，旧进程留下的发送无法再确认结果。 */
export function restoreInterruptedSends(): void {
  db.update(sends)
    .set({ status: 'unknown', error: interruptedSendMessage, finishedAt: Date.now() })
    .where(eq(sends.status, 'sending')).run();
}
