import crypto from 'node:crypto';
import { and, desc, eq, isNull } from 'drizzle-orm';
import type { ImapFlow } from 'imapflow';
import { db, sqlite } from '../db';
import { accounts, folders, messages } from '../db/schema';
import type { AccountRow, FolderRow } from '../db/schema';
import { config } from '../config';
import { decodeMimeWords } from '../mime';
import { withClient, listMailboxes, fetchRawMessage } from '../imap/client';
import { connectPop3 } from '../pop3/client';
import type { Pop3Client, Pop3MessageRef } from '../pop3/client';
import { parseMail } from '../mail/parse';
import { storeParsedMessage } from '../mail/body';
import { accountServerConfig, resolveAccountServerConfig } from '../mail/account';
import { isOAuthAuthType } from '../mail/oauth';
import { OAuthError } from '../mail/oauth';
import { normalizeProtocol } from '../mail/types';
import type { MailServerConfig } from '../mail/types';
import { purgeFolderMessages, purgeMessagesWithFiles } from '../db/purge';
import { classifySyncError, describeConnectError, type SyncErrorKind } from '../mail/netdiag';
import { dispatchNewInboxMessages, type NewInboxMessage } from '../notify/dispatcher';

function isInboxFolder(folder: Pick<FolderRow, 'path' | 'specialUse'>): boolean {
  const su = (folder.specialUse || '').trim().toLowerCase();
  return su === '\\inbox' || su === 'inbox' || folder.path.trim().toUpperCase() === 'INBOX';
}

const NOSELECT_FLAG = '\\noselect'; // 含前导反斜杠，统一转小写后比较（QQ 返回 \NoSelect，RFC 写法 \Noselect）
const MIN_RETRY_MS = 30_000;
const MAX_RETRY_MS = 60 * 60_000;

type SyncOutcome =
  | { status: 'ok' }
  | { status: 'partial' | 'error'; error: string; kind: SyncErrorKind };

function syncIntervalMs(): number {
  return config.syncIntervalMin * 60_000;
}

function failureDelay(consecutiveFailures: number): number {
  const interval = syncIntervalMs();
  return Math.min(Math.max(interval, MAX_RETRY_MS), Math.min(interval, MIN_RETRY_MS) * 2 ** Math.min(consecutiveFailures - 1, 20));
}

function syncFailure(err: unknown, host: string) {
  if (err instanceof OAuthError) {
    return { kind: err.kind, error: err.message.slice(0, 500) };
  }
  const kind = classifySyncError(err);
  const detail = describeConnectError(err, host);
  const hint = kind === 'auth'
    ? '邮箱认证失败。请在账号设置中更新授权码或应用专用密码，并确认邮箱已开启收信服务。'
    : kind === 'network'
      ? `收信网络暂时不可用。请检查部署服务的设备能否访问邮箱服务器，或等候自动重试。 ${detail}`
      : detail;
  return { kind, error: hint.slice(0, 500) };
}

/** syncFolder 里 fetch 读取到的信头结构（imapflow 返回值的相关子集） */
interface SyncHeaderMessage {
  uid: number;
  flags: Set<string> | undefined;
  size: number | undefined;
  internalDate: Date | undefined;
  envelope: {
    subject?: string | null;
    messageId?: string | null;
    date?: Date | string | null;
    from?: { name?: string | null; address?: string | null }[] | null;
    to?: { name?: string | null; address?: string | null }[] | null;
  } | null;
}

/** 同步管理器：每个账号一个定时器，进程内实现（个人规模无需外部队列） */
export class SyncManager {
  private running = new Map<string, Promise<{ ok: boolean; error?: string }>>();
  private timers = new Map<string, NodeJS.Timeout>();
  private configRetries = new Map<string, number>();
  private stopping = false;

  constructor(private readonly openImap = withClient) {}

  /** 服务启动时为所有账号恢复定时同步 */
  start(): void {
    this.stopping = false;
    const rows = db.select().from(accounts).all();
    for (const row of rows) {
      if (row.status === 'syncing') {
        db.update(accounts).set({
          status: 'error', lastError: '上次同步因服务重启而中断，正在安排重试。', syncErrorKind: 'network',
        }).where(eq(accounts.id, row.id)).run();
        this.schedule(row.id, 0);
      } else if (row.status === 'error' && (row.syncErrorKind ?? classifySyncError(row.lastError)) === 'auth') {
        db.update(accounts).set({ syncErrorKind: 'auth', nextSyncAt: null }).where(eq(accounts.id, row.id)).run();
      } else {
        const delay = row.nextSyncAt !== null ? Math.max(0, row.nextSyncAt - Date.now()) :
          row.status === 'pending' ? 0 : undefined;
        this.schedule(row.id, delay);
      }
    }
    console.log(`[sync] 已为 ${rows.length} 个账号安排定时同步（每 ${config.syncIntervalMin} 分钟）`);
  }

  private schedule(accountId: string, delay: number = syncIntervalMs()): void {
    if (this.stopping) return;
    this.clearTimer(accountId);
    db.update(accounts).set({ nextSyncAt: Date.now() + delay }).where(eq(accounts.id, accountId)).run();
    const timer = setTimeout(() => {
      void this.syncAccount(accountId).catch(() => {});
    }, delay);
    timer.unref(); // 定时器不阻止进程退出
    this.timers.set(accountId, timer);
  }

  private clearTimer(accountId: string): void {
    const t = this.timers.get(accountId);
    if (t) clearTimeout(t);
    this.timers.delete(accountId);
  }

  stopOne(accountId: string): void {
    this.clearTimer(accountId);
    this.configRetries.delete(accountId);
  }

  stopAll(): void {
    this.stopping = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.configRetries.clear();
  }

  isSyncing(accountId: string): boolean {
    return this.running.has(accountId);
  }

  /** 更新收信配置时安排一轮新同步，即使旧凭据的一轮尚未结束。 */
  retryAfterConfigChange(accountId: string, delay = 0): void {
    if (this.isSyncing(accountId)) this.configRetries.set(accountId, delay);
    else {
      db.update(accounts).set({ syncFailureCount: 0 }).where(eq(accounts.id, accountId)).run();
      this.schedule(accountId, delay);
    }
  }

  /** 同一账号正在同步时，所有调用等待同一轮结果。 */
  syncAccount(accountId: string): Promise<{ ok: boolean; error?: string }> {
    const existing = this.running.get(accountId);
    if (existing) return existing;
    const acc = db.select().from(accounts).where(eq(accounts.id, accountId)).get();
    if (!acc || this.stopping) return Promise.resolve({ ok: false, error: acc ? '服务正在关闭' : '账号不存在' });

    this.clearTimer(accountId);
    db.update(accounts).set({
      status: 'syncing', lastError: null, syncErrorKind: null, nextSyncAt: null,
      lastSyncAttemptAt: Math.max(Date.now(), (acc.lastSyncAttemptAt ?? 0) + 1),
    }).where(eq(accounts.id, accountId)).run();

    const attempt = this.run(acc).finally(() => {
      this.running.delete(accountId);
      const delay = this.configRetries.get(accountId);
      this.configRetries.delete(accountId);
      if (delay !== undefined && db.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, accountId)).get()) {
        this.retryAfterConfigChange(accountId, delay);
      }
    });
    this.running.set(accountId, attempt);
    return attempt;
  }

  private async run(acc: AccountRow): Promise<{ ok: boolean; error?: string }> {
    let outcome: SyncOutcome;
    try {
      const cfg = isOAuthAuthType(acc.authType) ? await resolveAccountServerConfig(acc) : accountServerConfig(acc);
      if (normalizeProtocol(acc.protocol) === 'pop3') {
        await this.syncPop3Account(acc, cfg);
        outcome = { status: 'ok' };
      } else {
        outcome = await this.syncImapAccount(acc, cfg);
      }
    } catch (err) {
      db.update(folders).set({ lastError: null }).where(eq(folders.accountId, acc.id)).run();
      outcome = { status: 'error', ...syncFailure(err, acc.host) };
    }
    const failure = outcome.status === 'ok' ? null : outcome;
    const kind = failure?.kind ?? null;
    const error = failure?.error ?? null;
    const failures = kind === 'network' ? acc.syncFailureCount + 1 : 0;
    const update = db.update(accounts).set({
      status: outcome.status, lastError: error, syncErrorKind: kind, syncFailureCount: failures,
      ...(!failure ? { lastSyncAt: Date.now() } : {}),
    }).where(eq(accounts.id, acc.id)).run();
    if (update.changes > 0 && !(outcome.status === 'error' && kind === 'auth')) {
      this.schedule(acc.id, failures ? failureDelay(failures) : undefined);
    }
    if (!failure) console.log(`[sync] ${acc.name} 同步完成`);
    else console.warn(`[sync] ${acc.name} ${error}`);
    return failure ? { ok: failure.status === 'partial', error: failure.error } : { ok: true };
  }

  /** IMAP：文件夹发现 → 逐文件夹增量与状态对齐 → 正文预取 */
  private async syncImapAccount(acc: AccountRow, cfg: MailServerConfig): Promise<SyncOutcome> {
    return this.openImap(cfg, async (client) => {
      await this.discoverFolders(client, acc);
      const localFolders = db.select().from(folders).where(eq(folders.accountId, acc.id)).all();
      const failures: { kind: SyncErrorKind; error: string }[] = [];
      const newInbox: NewInboxMessage[] = [];
      for (const f of localFolders) {
        try {
          const added = await this.syncFolder(client, acc, f);
          if (added.length > 0) newInbox.push(...added);
          db.update(folders).set({ lastError: null }).where(eq(folders.id, f.id)).run();
        } catch (err) {
          // 单个文件夹失败不中断账号同步（如服务器未正确标注 \Noselect 的占位文件夹）
          const failure = syncFailure(err, acc.host);
          failures.push(failure);
          console.warn(`[sync] ${acc.name} 文件夹 ${f.path} 同步失败: ${failure.error}`);
          db.update(folders)
            .set({ lastError: failure.error })
            .where(eq(folders.id, f.id))
            .run();
        }
      }
      if (newInbox.length > 0) {
        void dispatchNewInboxMessages(newInbox).catch((err) => console.warn('[notify] 派发异常', err));
      }
      const allFailed = failures.length > 0 && failures.length === localFolders.length;
      if (!allFailed) await this.prefetchImapBodies(client, acc);
      if (failures.length === 0) return { status: 'ok' };
      if (allFailed) {
        const failure = failures.find((f) => f.kind === 'auth') ?? failures.find((f) => f.kind === 'network') ?? failures[0];
        return { status: 'error', kind: failure.kind, error: `全部 ${failures.length} 个文件夹同步失败。 ${failure.error}` };
      }
      return {
        status: 'partial',
        kind: failures.some((f) => f.kind === 'network') ? 'network' : 'other',
        error: `${failures.length} 个文件夹同步失败，其余文件夹已同步。`,
      };
    });
  }

  // ---------- POP3 ----------

  /** POP3：单一收件箱，按 UIDL 去重增量，UIDL 集合比对清理幽灵邮件 */
  private async syncPop3Account(acc: AccountRow, cfg: MailServerConfig): Promise<void> {
    const client = await connectPop3(cfg);
    try {
      const refs = await client.uidl();
      const sizes = await client.list();
      const folder = this.ensurePop3Folder(acc);
      await this.syncPop3Folder(client, acc, folder, refs, sizes);
      await this.prefetchPop3Bodies(client, acc, refs);
    } finally {
      await client.quit();
    }
  }

  /** POP3 只有一个收件箱，本地建一条固定记录承载邮件（IMAP 侧由 discoverFolders 建） */
  private ensurePop3Folder(acc: AccountRow): FolderRow {
    const path = 'INBOX';
    const existing = db
      .select()
      .from(folders)
      .where(and(eq(folders.accountId, acc.id), eq(folders.path, path)))
      .get();
    if (existing) return existing;
    const id = crypto.randomUUID();
    db.insert(folders)
      .values({ id, accountId: acc.id, path, name: '收件箱', specialUse: 'inbox' })
      .run();
    return db.select().from(folders).where(eq(folders.id, id)).get()!;
  }

  /**
   * POP3 单文件夹同步。
   *
   * POP3 的邮件序号（num）在删信后会整体前移，不能作为身份，因此：
   * - 身份用服务器 UIDL（存 messages.remote_id）；
   * - 本地 uid 只是自增占位，仅用于拼 id 与兼容原有索引；
   * - 删除检测可以把整份 UIDL 列表和本地集合做全量比对，比 IMAP 的 flags 抓取更准。
   */
  private async syncPop3Folder(
    client: Pop3Client,
    acc: AccountRow,
    folder: FolderRow,
    refs: Pop3MessageRef[],
    sizes: Map<number, number>,
  ): Promise<void> {
    const localRows = db
      .select({ id: messages.id, uid: messages.uid, remoteId: messages.remoteId })
      .from(messages)
      .where(eq(messages.folderId, folder.id))
      .all();
    const localByRemote = new Map<string, (typeof localRows)[number]>();
    for (const r of localRows) if (r.remoteId) localByRemote.set(r.remoteId, r);

    // 服务器上已不存在的邮件（在网页版/其它客户端删掉了）
    const serverSet = new Set(refs.map((r) => r.uidl));
    const ghosts = localRows.filter((r) => r.remoteId && !serverSet.has(r.remoteId)).map((r) => r.id);
    if (ghosts.length > 0) {
      const n = purgeMessagesWithFiles(ghosts);
      console.log(`[sync] ${acc.name} POP3 清理 ${n} 封服务器已删除的邮件`);
    }

    const fresh = refs.filter((r) => !localByRemote.has(r.uidl));
    if (fresh.length === 0) {
      db.update(folders).set({ syncedAt: Date.now() }).where(eq(folders.id, folder.id)).run();
      return;
    }

    // 序号越大越新：先补最新邮件，存量特别大时按轮次往前追
    const newest = [...fresh].sort((a, b) => b.num - a.num).slice(0, config.popFetchBatch);
    // 入库时按序号正序，让本地 uid 与邮件的先后顺序一致（uid 仅在本账号内有意义）
    const batch = newest.sort((a, b) => a.num - b.num);
    let nextUid = localRows.reduce((max, r) => Math.max(max, r.uid), 0) + 1;

    const rows: (typeof messages.$inferInsert)[] = [];
    for (const ref of batch) {
      const headerOnly = await client.top(ref.num, 0);
      // 服务器不支持 TOP 时只能整封取：顺手把正文也存了，省一次 RETR
      const raw = headerOnly ?? (await client.retr(ref.num));
      const parsed = await parseMail(raw);
      const bodyReady = headerOnly === null && parsed.bodyText !== null;
      rows.push({
        id: `${acc.id}__${folder.id}__${nextUid}`,
        accountId: acc.id,
        folderId: folder.id,
        uid: nextUid,
        remoteId: ref.uidl,
        messageId: parsed.messageId,
        subject: parsed.subject,
        fromName: parsed.fromName,
        fromAddr: parsed.fromAddr,
        toAddrs: parsed.toAddrs,
        date: parsed.date,
        size: sizes.get(ref.num) ?? null,
        flags: '[]',
        seen: false,
        starred: false,
        hasAttachments: parsed.attachments.length > 0,
        snippet: parsed.snippet,
        bodyText: bodyReady ? parsed.bodyText : null,
        bodyHtml: bodyReady ? parsed.bodyHtml : null,
        fetchedAt: bodyReady ? Date.now() : null,
      });
      nextUid += 1;
    }

    const isInitial = folder.syncedAt === null;
    sqlite.transaction(() => {
      for (const row of rows) db.insert(messages).values(row).run();
    })();
    db.update(folders).set({ syncedAt: Date.now() }).where(eq(folders.id, folder.id)).run();

    if (!isInitial && rows.length > 0) {
      const items: NewInboxMessage[] = rows.map((r) => ({
        id: r.id,
        messageId: r.messageId ?? null,
        accountId: acc.id,
        accountName: acc.name,
        subject: r.subject ?? null,
        fromName: r.fromName ?? null,
        fromAddr: r.fromAddr ?? null,
        date: r.date ?? null,
      }));
      void dispatchNewInboxMessages(items).catch((err) => console.warn('[notify] POP3 派发异常', err));
    }

    if (fresh.length > batch.length) {
      console.log(
        `[sync] ${acc.name} POP3 还有 ${fresh.length - batch.length} 封待拉取，将在后续轮次补齐（每轮上限 ${config.popFetchBatch}）`,
      );
    }
    if (rows.length > 0) console.log(`[sync] ${acc.name} POP3 新增 ${rows.length} 封`);
  }

  /**
   * 正文预取：全文索引只覆盖已加载的正文，纯懒加载会让搜索长期只命中主题。
   * 每轮同步补 config.bodyPrefetchPerSync 封（最新优先），单封失败静默跳过。
   */
  private async prefetchImapBodies(client: ImapFlow, acc: AccountRow): Promise<void> {
    const limit = config.bodyPrefetchPerSync;
    if (limit <= 0) return;
    const rows = db
      .select()
      .from(messages)
      .where(and(eq(messages.accountId, acc.id), isNull(messages.fetchedAt)))
      .orderBy(desc(messages.date))
      .limit(limit)
      .all();
    if (rows.length === 0) return;

    const pathById = new Map(
      db.select({ id: folders.id, path: folders.path }).from(folders).where(eq(folders.accountId, acc.id)).all().map((f) => [f.id, f.path]),
    );
    let ok = 0;
    for (const row of rows) {
      const mailboxPath = pathById.get(row.folderId);
      if (!mailboxPath) continue;
      try {
        const raw = await fetchRawMessage(client, mailboxPath, row.uid);
        if (!raw || raw.length === 0) continue;
        storeParsedMessage(row, await parseMail(raw));
        ok += 1;
      } catch {
        /* 单封失败（邮件已被移动/删除）跳过 */
      }
    }
    if (ok > 0) console.log(`[sync] ${acc.name} 预取正文 ${ok}/${rows.length} 封`);
  }

  /** POP3 版正文预取：复用本轮会话的 UIDL 表定位序号 */
  private async prefetchPop3Bodies(client: Pop3Client, acc: AccountRow, refs: Pop3MessageRef[]): Promise<void> {
    const limit = config.bodyPrefetchPerSync;
    if (limit <= 0) return;
    const rows = db
      .select()
      .from(messages)
      .where(and(eq(messages.accountId, acc.id), isNull(messages.fetchedAt)))
      .orderBy(desc(messages.date))
      .limit(limit)
      .all();
    if (rows.length === 0) return;

    const numByUidl = new Map(refs.map((r) => [r.uidl, r.num]));
    let ok = 0;
    for (const row of rows) {
      const num = row.remoteId ? numByUidl.get(row.remoteId) : undefined;
      if (!num) continue;
      try {
        storeParsedMessage(row, await parseMail(await client.retr(num)));
        ok += 1;
      } catch {
        /* 单封失败跳过 */
      }
    }
    if (ok > 0) console.log(`[sync] ${acc.name} 预取正文 ${ok}/${rows.length} 封`);
  }

  /** 与服务器对齐文件夹列表：新增、更新 specialUse、删除服务器上已不存在的 */
  private async discoverFolders(client: ImapFlow, acc: AccountRow): Promise<void> {
    const remote = await listMailboxes(client);
    const remotePaths = new Set<string>();
    for (const box of remote) {
      if ([...(box.flags ?? [])].some((f) => f.toLowerCase() === NOSELECT_FLAG)) continue;
      remotePaths.add(box.path);
      const existing = db
        .select()
        .from(folders)
        .where(and(eq(folders.accountId, acc.id), eq(folders.path, box.path)))
        .get();
      if (!existing) {
        db.insert(folders)
          .values({
            id: crypto.randomUUID(),
            accountId: acc.id,
            path: box.path,
            name: box.name || box.path,
            specialUse: box.specialUse || null,
            delimiter: box.delimiter || null,
          })
          .run();
      } else if (
        (box.specialUse || null) !== existing.specialUse ||
        (box.name || box.path) !== existing.name ||
        (box.delimiter || null) !== (existing.delimiter ?? null)
      ) {
        db.update(folders)
          .set({
            specialUse: box.specialUse || null,
            name: box.name || box.path,
            delimiter: box.delimiter || null,
          })
          .where(eq(folders.id, existing.id))
          .run();
      }
    }
    const localRows = db.select().from(folders).where(eq(folders.accountId, acc.id)).all();
    for (const f of localRows) {
      if (!remotePaths.has(f.path)) {
        // 远端已删除该文件夹：本地邮件与附件一并清理
        purgeFolderMessages(f.id);
        db.delete(folders).where(eq(folders.id, f.id)).run();
      }
    }
  }

  /** 单文件夹增量同步：UIDVALIDITY 变化时全量重建，否则只拉 uid > lastUid 的新邮件 */
  private async syncFolder(client: ImapFlow, acc: AccountRow, folder: FolderRow): Promise<NewInboxMessage[]> {
    const lock = await client.getMailboxLock(folder.path);
    const isInitial = folder.syncedAt === null;
    const trackNotify = !isInitial && isInboxFolder(folder);
    const newUnread: NewInboxMessage[] = [];
    try {
      const mb = client.mailbox as unknown as { uidValidity?: number | bigint } | boolean | undefined;
      if (!mb || typeof mb === 'boolean') throw new Error(`无法打开文件夹 ${folder.path}`);
      const uidValidity = Number(mb.uidValidity ?? 0);
      if (uidValidity !== folder.uidValidity) {
        // UIDVALIDITY 变了，旧 UID 全部作废：邮件与附件一起清空后重建
        const purged = purgeFolderMessages(folder.id);
        if (purged > 0) {
          console.log(`[sync] ${folder.path} UIDVALIDITY 变化，已清空 ${purged} 封本地邮件`);
        }
        db.update(folders).set({ uidValidity, lastUid: 0 }).where(eq(folders.id, folder.id)).run();
        folder.lastUid = 0;
      }
      let lastUid = folder.lastUid;
      const query = { uid: true, envelope: true, flags: true, size: true, internalDate: true };
      for await (const m of client.fetch({ uid: `${lastUid + 1}:*` }, query, { uid: true }) as AsyncIterable<SyncHeaderMessage>) {
        if (m.uid <= lastUid) continue; // 无新邮件时 `${lastUid+1}:*` 会回最后一封
        const env = m.envelope;
        const flagsArr = m.flags ? Array.from(m.flags) : [];
        const from = env?.from?.[0];
        const toList = (env?.to ?? []).map((a) => a?.address).filter((v): v is string => !!v);
        const dateMs = m.internalDate
          ? m.internalDate.getTime()
          : env?.date
            ? new Date(env.date).getTime()
            : null;
        const shared = {
          messageId: env?.messageId || null,
          subject: decodeMimeWords(env?.subject),
          fromName: decodeMimeWords(from?.name),
          fromAddr: from?.address || null,
          toAddrs: toList.length ? toList.join(', ') : null,
          date: dateMs && Number.isFinite(dateMs) ? dateMs : null,
          size: m.size ?? null,
          flags: JSON.stringify(flagsArr),
          seen: flagsArr.includes('\\Seen'),
          starred: flagsArr.includes('\\Flagged'),
        };
        const msgId = `${acc.id}__${folder.id}__${m.uid}`;
        db.insert(messages)
          .values({ id: msgId, accountId: acc.id, folderId: folder.id, uid: m.uid, ...shared })
          .onConflictDoUpdate({ target: messages.id, set: shared })
          .run();
        if (trackNotify && !shared.seen) {
          newUnread.push({
            id: msgId,
            messageId: shared.messageId,
            accountId: acc.id,
            accountName: acc.name,
            subject: shared.subject,
            fromName: shared.fromName,
            fromAddr: shared.fromAddr,
            date: shared.date,
          });
        }
        if (m.uid > lastUid) lastUid = m.uid;
      }
      db.update(folders).set({ lastUid }).where(eq(folders.id, folder.id)).run();
      // 信头同步完成后，对齐已有邮件的已读/星标，并清理服务器端已删除的邮件
      await this.reconcileFolder(client, folder);
      db.update(folders).set({ syncedAt: Date.now() }).where(eq(folders.id, folder.id)).run();
      return newUnread;
    } finally {
      lock.release();
    }
  }

  /**
   * 对齐已有邮件的状态：
   * 1. 拉取服务器 flags，覆盖本地 seen/starred（解决"在别的客户端标已读，本地不更新"）；
   * 2. 删除本地存在但服务器已不存在的邮件（幽灵邮件）。
   *
   * 对齐失败由外层记为文件夹错误，已写入的信头保留。
   * 为避免大邮箱拖慢同步，超过 config.flagsSyncMax 时只对齐最新 N 封，并跳过删除检测。
   */
  private async reconcileFolder(client: ImapFlow, folder: FolderRow): Promise<void> {
    try {
      const localRows = db
        .select({
          id: messages.id,
          uid: messages.uid,
          seen: messages.seen,
          starred: messages.starred,
          flags: messages.flags,
        })
        .from(messages)
        .where(eq(messages.folderId, folder.id))
        .all();
      if (localRows.length === 0) return;

      const mb = client.mailbox as unknown as { exists?: number } | boolean | undefined;
      const exists = !mb || typeof mb === 'boolean' ? undefined : mb.exists;
      const serverCount = typeof exists === 'number' ? exists : undefined;

      // 服务器端文件夹已空：本地全部视为幽灵邮件清理
      if (serverCount === 0) {
        const n = purgeMessagesWithFiles(localRows.map((r) => r.id));
        console.log(`[sync] ${folder.path} 服务器已无邮件，清理本地 ${n} 封`);
        return;
      }

      const truncated = localRows.length > config.flagsSyncMax;
      const ordered = [...localRows].sort((a, b) => a.uid - b.uid);
      const targets = truncated ? ordered.slice(-config.flagsSyncMax) : ordered;
      const localByUid = new Map(targets.map((r) => [r.uid, r]));
      const serverUids = new Set<number>();

      // flags-only 拉取，不取信封和正文，代价很低
      const changes: { id: string; seen: boolean; starred: boolean; flags: string }[] = [];
      const query = { uid: true, flags: true };
      for await (const m of client.fetch({ uid: `${targets[0].uid}:*` }, query, { uid: true }) as AsyncIterable<{
        uid: number;
        flags?: Set<string>;
      }>) {
        if (!m.uid) continue;
        serverUids.add(m.uid);
        const local = localByUid.get(m.uid);
        if (!local) continue;
        const flagsArr = m.flags ? Array.from(m.flags) : [];
        const seen = flagsArr.includes('\\Seen');
        const starred = flagsArr.includes('\\Flagged');
        const flagsJson = JSON.stringify(flagsArr);
        if (local.seen !== seen || local.starred !== starred || local.flags !== flagsJson) {
          changes.push({ id: local.id, seen, starred, flags: flagsJson });
        }
      }

      // 批量写入，避免大邮箱同步时逐条提交
      if (changes.length > 0) {
        sqlite.transaction(() => {
          for (const c of changes) {
            db.update(messages).set({ seen: c.seen, starred: c.starred, flags: c.flags }).where(eq(messages.id, c.id)).run();
          }
        })();
      }

      if (!truncated) {
        const ghosts = targets.filter((r) => !serverUids.has(r.uid)).map((r) => r.id);
        if (ghosts.length > 0) {
          const n = purgeMessagesWithFiles(ghosts);
          console.log(`[sync] ${folder.path} 清理 ${n} 封服务器已删除的邮件`);
        }
      } else {
        console.log(
          `[sync] ${folder.path} 本地 ${localRows.length} 封超过上限 ${config.flagsSyncMax}，仅对齐最新 ${config.flagsSyncMax} 封且跳过删除检测`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[sync] ${folder.path} 状态对齐失败（不影响新邮件同步）: ${msg}`);
      throw err;
    }
  }
}

export const syncManager = new SyncManager();
