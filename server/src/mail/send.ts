/**
 * 发信编排：投递 → 存一份到「已发送」。
 *
 * 顺序很重要：**先投递成功，再落本地记录**。反过来的话，SMTP 失败时列表里
 * 已经出现「已发送」，用户会以为发出去了。
 *
 * 已发送副本的两条路径：
 *  - IMAP 账号：APPEND 到服务器上 specialUse=\Sent 的文件夹，拿到 UID 后按同一
 *    UID 落库，后续同步拉回这封邮件时靠 `accountId__folderId__uid` 主键原地更新，
 *    不会出现两份；
 *  - POP3 账号（或 APPEND 失败）：只能存本地。POP3 账号用本地虚拟文件夹
 *    `__sent__`；IMAP 账号绝不建虚拟文件夹（同步发现服务器上没有该文件夹会连
 *    邮件一起清掉），这种情况只标记 warning。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { folders, messages } from '../db/schema';
import type { AccountRow, FolderRow } from '../db/schema';
import { config } from '../config';
import { resolveAccountServerConfig } from './account';
import { normalizeProtocol } from './types';
import { listMailboxes, withClient } from '../imap/client';
import type { ComposedMail } from './compose';
import { describeSmtpError, resolveSmtpConfig, sendRawMail, SmtpOutcomeUnknown } from './smtp';
import { parseMail } from './parse';
import { storeParsedMessage } from './body';

/** 组信/发信过程中的可预期错误（路由层转成 4xx 并原样展示给用户） */
export class SendError extends Error {}

/** POP3 账号的本地「已发送」文件夹路径（不会出现在服务器上，同步不碰） */
const LOCAL_SENT_PATH = '__sent__';

export interface SentCopyResult {
  /** 是否成功留下副本 */
  stored: boolean;
  /** 副本所在文件夹（服务器 Sent 或本地虚拟文件夹） */
  folderPath?: string;
  localId?: string;
  /** 存副本失败时的说明（发信本身已成功） */
  warning?: string;
}

function findServerSentFolder(accId: string): FolderRow | undefined {
  const rows = db.select().from(folders).where(eq(folders.accountId, accId)).all();
  return (
    rows.find((f) => /(^|\\)sent/i.test(f.specialUse || '')) ??
    rows.find((f) => /^(sent|已发送)/i.test(f.name)) ??
    undefined
  );
}

function ensureLocalSentFolder(acc: AccountRow): FolderRow {
  const existing = db
    .select()
    .from(folders)
    .where(and(eq(folders.accountId, acc.id), eq(folders.path, LOCAL_SENT_PATH)))
    .get();
  if (existing) return existing;
  const id = crypto.randomUUID();
  db.insert(folders)
    .values({ id, accountId: acc.id, path: LOCAL_SENT_PATH, name: '已发送', specialUse: '\\Sent' })
    .run();
  return db.select().from(folders).where(eq(folders.id, id)).get()!;
}

/** 服务器 Sent 文件夹可能还没被同步发现，这里直接问服务器一次并补进本地 */
async function resolveImapSentFolder(acc: AccountRow): Promise<string | null> {
  const cached = findServerSentFolder(acc.id);
  if (cached && cached.path !== LOCAL_SENT_PATH) return cached.path;
  try {
    const boxes = await withClient(await resolveAccountServerConfig(acc), (client) => listMailboxes(client));
    const hit =
      boxes.find((b) => /(^|\\)sent/i.test(b.specialUse || '')) ??
      boxes.find((b) => /^(sent|已发送|sent messages|sent items)/i.test(b.name || b.path));
    if (!hit) return null;
    const existing = db
      .select()
      .from(folders)
      .where(and(eq(folders.accountId, acc.id), eq(folders.path, hit.path)))
      .get();
    if (!existing) {
      db.insert(folders)
        .values({
          id: crypto.randomUUID(),
          accountId: acc.id,
          path: hit.path,
          name: hit.name || hit.path,
          specialUse: hit.specialUse || '\\Sent',
        })
        .run();
    }
    return hit.path;
  } catch {
    return null;
  }
}

/** APPEND 一份原文到服务器 Sent，返回 UID（服务器不支持 UIDPLUS 时按 Message-ID 回查） */
async function appendToSent(acc: AccountRow, folderPath: string, mail: ComposedMail): Promise<number | null> {
  return withClient(await resolveAccountServerConfig(acc), async (client) => {
    const res = await client.append(folderPath, mail.raw, ['\\Seen']);
    if (res && typeof res.uid === 'number' && res.uid > 0) return res.uid;
    const lock = await client.getMailboxLock(folderPath);
    try {
      const found = (await client.search({ header: { 'message-id': mail.messageId } }, { uid: true })) as unknown as
        | number[]
        | false;
      if (Array.isArray(found) && found.length > 0) return Number(found[found.length - 1]);
      return null;
    } finally {
      lock.release();
    }
  });
}

/** 把原始邮件解析后落库（正文、附件、FTS 索引一并生成），阅读体验与收到的邮件一致 */
async function recordSentCopy(acc: AccountRow, mail: ComposedMail, folder: FolderRow, serverUid?: number): Promise<string> {
  const parsed = await parseMail(mail.raw);
  const uid = serverUid ?? nextLocalUid(folder.id);
  const id = `${acc.id}__${folder.id}__${uid}`;
  const shared = {
    messageId: mail.messageId,
    subject: parsed.subject ?? mail.subject,
    fromName: acc.fromName || acc.name,
    fromAddr: mail.fromAddr,
    toAddrs: mail.toAddrs,
    date: parsed.date ?? Date.now(),
    size: mail.raw.length,
    flags: JSON.stringify(['\\Seen']),
    seen: true,
  };
  db.insert(messages)
    .values({ id, accountId: acc.id, folderId: folder.id, uid, ...shared })
    .onConflictDoUpdate({ target: messages.id, set: shared })
    .run();
  storeParsedMessage({ id }, parsed);
  return id;
}

function nextLocalUid(folderId: string): number {
  const row = db
    .select({ n: sql<number>`coalesce(max(${messages.uid}), 0)` })
    .from(messages)
    .where(eq(messages.folderId, folderId))
    .get();
  return Number(row?.n ?? 0) + 1;
}

/** 写入「已发送」；失败只返回 warning，不影响发信结果 */
export async function saveSentCopy(acc: AccountRow, mail: ComposedMail): Promise<SentCopyResult> {
  const isImap = normalizeProtocol(acc.protocol) === 'imap';

  if (isImap) {
    const folderPath = await resolveImapSentFolder(acc);
    if (!folderPath) {
      return { stored: false, warning: '服务器上没找到「已发送」文件夹，这封信只在发件服务器上留有记录' };
    }
    const folder = findServerSentFolder(acc.id);
    if (!folder) return { stored: false, warning: '本地还没记录「已发送」文件夹，副本未能入库' };
    try {
      const uid = await appendToSent(acc, folderPath, mail);
      if (uid === null) {
        // 部分服务器（实测 QQ）APPEND 既不回 UID，按 Message-ID 也查不到刚写进去的信。
        // 这种情况直接触发一次后台同步，把副本从服务器抓回来，用户切到「已发送」时基本就在了。
        void import('../sync/engine')
          .then(({ syncManager }) => syncManager.syncAccount(acc.id))
          .catch(() => {});
        return {
          stored: false,
          folderPath,
          warning: '邮件已发出，副本正在后台同步进「已发送」',
        };
      }
      const localId = await recordSentCopy(acc, mail, folder, uid);
      return { stored: true, folderPath, localId };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { stored: false, folderPath, warning: `邮件已发出，但写入服务器「已发送」失败：${msg}` };
    }
  }

  // POP3：协议没有 APPEND，只能存本地虚拟文件夹
  const folder = ensureLocalSentFolder(acc);
  const localId = await recordSentCopy(acc, mail, folder);
  return { stored: true, folderPath: LOCAL_SENT_PATH, localId };
}

/** 投递成功后，由调用方先持久化投递结果，再尝试保存副本。 */
export async function submitComposedMail(acc: AccountRow, mail: ComposedMail): Promise<void> {
  const cfg = await resolveSmtpConfig(acc);
  if (!cfg) throw new SendError('该账号还没有配置 SMTP 发信参数，请到设置里补上服务器地址与端口');

  try {
    await sendRawMail(cfg, mail.envelope, mail.raw);
  } catch (err) {
    if (err instanceof SmtpOutcomeUnknown) throw err;
    throw new SendError(describeSmtpError(err, cfg.servername || cfg.host, mail.envelope.from));
  }
}

// ---------- 附件暂存 ----------

/** 附件名过一遍白名单：去掉路径分隔符与控制字符，避免写出暂存目录 */
export function safeFilename(name: string): string {
  const cleaned = name.replace(/[/\\:*?"<>|\x00-\x1f]/g, '_').slice(0, 120).trim();
  return cleaned || 'file';
}

/** 上传的附件先落 `data/outbox/<uploadId>/`，发送成功或删除草稿时清理 */
export function outboxDir(uploadId: string): string {
  if (!isStagedUploadId(uploadId)) throw new SendError('附件标识非法');
  return path.join(config.dataDir, 'outbox', uploadId);
}

export function isStagedUploadId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

export function readStagedAttachment(uploadId: string, storedName: string): { storedPath: string; buf: Buffer } {
  const dir = outboxDir(uploadId);
  const resolved = path.resolve(dir, storedName);
  if (!resolved.startsWith(path.resolve(dir) + path.sep)) throw new SendError('附件路径非法');
  if (!fs.existsSync(resolved)) throw new SendError('附件已过期，请重新添加');
  return { storedPath: resolved, buf: fs.readFileSync(resolved) };
}

export function removeStagedUpload(uploadId: string): void {
  fs.rmSync(outboxDir(uploadId), { recursive: true, force: true });
}
