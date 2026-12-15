/**
 * 新邮件通知引擎（Stage 2）。
 *
 * 负责四件事：
 *  1. 持久化通知配置（app_settings，AES-256-GCM 加密存储 Bark/Webhook 地址）；
 *  2. 按 RFC Message-ID 或本地 ID 去重（notify_log），防止 UIDVALIDITY 重建或重启重推；
 *  3. 按账号过滤、免打扰时段与超阈值合并；
 *  4. 派发到 Bark（iOS 零成本锁屏推送）、通用 JSON Webhook，并更新桌面/浏览器轮询事件。
 */
import { eq, inArray, lt } from 'drizzle-orm';
import { db, sqlite } from '../db';
import { appSettings, notifyLog } from '../db/schema';
import { decryptSecret, encryptSecret } from '../crypto';

const SETTINGS_KEY = 'notifications';
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const HTTP_TIMEOUT_MS = 10_000;

export interface NotificationSettings {
  enabled: boolean;
  desktopEnabled: boolean;
  barkUrl: string;
  webhookUrl: string;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  /** null 表示全部账号参与通知；数组表示仅指定账号 ID */
  accountIds: string[] | null;
  /** 单轮新信超过该数量时合并成一条汇总通知 */
  mergeThreshold: number;
}

export interface NewInboxMessage {
  id: string;
  messageId: string | null;
  accountId: string;
  accountName: string;
  subject: string | null;
  fromName: string | null;
  fromAddr: string | null;
  date: number | null;
}

export interface LatestNotifyEvent {
  seq: number;
  createdAt: number;
  title: string;
  body: string;
  count: number;
  messageId: string | null;
  accountId: string;
}

export interface NotifyDispatchResult {
  dispatched: number;
  merged: boolean;
  skipped?: 'disabled' | 'quiet_hours' | 'filtered' | 'duplicate';
  errors: string[];
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  enabled: true,
  desktopEnabled: true,
  barkUrl: '',
  webhookUrl: '',
  quietEnabled: false,
  quietStart: '23:00',
  quietEnd: '07:30',
  accountIds: null,
  mergeThreshold: 5,
};

let eventSeq = 0;
let latestEvent: LatestNotifyEvent | null = null;

function isValidClock(v: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

function normalizeUrl(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`推送地址格式不正确：${s}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('推送地址只支持 http:// 或 https://');
  }
  return u.toString();
}

function sanitizeSettings(raw: Partial<NotificationSettings>, base: NotificationSettings): NotificationSettings {
  const quietStart = raw.quietStart !== undefined ? String(raw.quietStart).trim() : base.quietStart;
  const quietEnd = raw.quietEnd !== undefined ? String(raw.quietEnd).trim() : base.quietEnd;
  if (!isValidClock(quietStart) || !isValidClock(quietEnd)) {
    throw new Error('免打扰时间格式需为 HH:MM（例如 23:00）');
  }
  const mergeRaw = raw.mergeThreshold !== undefined ? Number(raw.mergeThreshold) : base.mergeThreshold;
  const mergeThreshold = Number.isFinite(mergeRaw) ? Math.min(Math.max(Math.trunc(mergeRaw), 1), 50) : base.mergeThreshold;
  const accountIds =
    raw.accountIds === undefined
      ? base.accountIds
      : raw.accountIds === null
        ? null
        : [...new Set(raw.accountIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0))];
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    desktopEnabled: raw.desktopEnabled !== undefined ? Boolean(raw.desktopEnabled) : base.desktopEnabled,
    barkUrl: raw.barkUrl !== undefined ? normalizeUrl(raw.barkUrl) : base.barkUrl,
    webhookUrl: raw.webhookUrl !== undefined ? normalizeUrl(raw.webhookUrl) : base.webhookUrl,
    quietEnabled: raw.quietEnabled !== undefined ? Boolean(raw.quietEnabled) : base.quietEnabled,
    quietStart,
    quietEnd,
    accountIds: accountIds && accountIds.length === 0 ? null : accountIds,
    mergeThreshold,
  };
}

export function getNotificationSettings(): NotificationSettings {
  const row = db.select().from(appSettings).where(eq(appSettings.key, SETTINGS_KEY)).get();
  if (!row) return { ...DEFAULT_NOTIFICATION_SETTINGS };
  try {
    const parsed = JSON.parse(decryptSecret(row.value)) as Partial<NotificationSettings>;
    return sanitizeSettings(parsed, DEFAULT_NOTIFICATION_SETTINGS);
  } catch {
    return { ...DEFAULT_NOTIFICATION_SETTINGS };
  }
}

export function saveNotificationSettings(patch: Partial<NotificationSettings>): NotificationSettings {
  const next = sanitizeSettings(patch, getNotificationSettings());
  const encrypted = encryptSecret(JSON.stringify(next));
  const now = Date.now();
  db.insert(appSettings)
    .values({ key: SETTINGS_KEY, value: encrypted, updatedAt: now })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: encrypted, updatedAt: now } })
    .run();
  return next;
}

export function getLatestNotifyEvent(): LatestNotifyEvent | null {
  return latestEvent;
}

/** 测试或清理用：重置内存态最新事件 */
export function resetLatestNotifyEvent(): void {
  latestEvent = null;
}

export function clearAccountNotifyLog(accountId: string): void {
  db.delete(notifyLog).where(eq(notifyLog.accountId, accountId)).run();
}

export function isInQuietHours(cfg: Pick<NotificationSettings, 'quietEnabled' | 'quietStart' | 'quietEnd'>, now = new Date()): boolean {
  if (!cfg.quietEnabled) return false;
  const parseMin = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h * 60 + m;
  };
  const start = parseMin(cfg.quietStart);
  const end = parseMin(cfg.quietEnd);
  if (start === end) return false;
  const cur = now.getHours() * 60 + now.getMinutes();
  // 跨午夜区间（如 23:00 -> 07:30）
  if (start > end) return cur >= start || cur < end;
  return cur >= start && cur < end;
}

function dedupeKeyOf(m: NewInboxMessage): string {
  const mid = (m.messageId || '').trim().toLowerCase();
  return mid ? `mid:${mid}` : `id:${m.id}`;
}

function senderLabel(m: Pick<NewInboxMessage, 'fromName' | 'fromAddr'>): string {
  return (m.fromName || '').trim() || (m.fromAddr || '').trim() || '未知发件人';
}

function subjectLabel(subject: string | null): string {
  return (subject || '').trim() || '（无主题）';
}

async function postJson(url: string, payload: unknown, fetchImpl: typeof fetch): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}${text ? ` ${text.slice(0, 120)}` : ''}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function sendBark(barkUrl: string, title: string, body: string, fetchImpl: typeof fetch): Promise<void> {
  const clean = barkUrl.replace(/\/+$/, '');
  await postJson(clean, { title, body, group: 'MailAssistant' }, fetchImpl);
}

async function sendWebhook(
  webhookUrl: string,
  payload: {
    event: 'new_mail' | 'briefing' | 'test';
    title: string;
    body: string;
    count: number;
    accountId: string;
    accountName: string;
    messageId: string | null;
    messages: { id: string; subject: string; from: string; date: number | null }[];
    timestamp: number;
  },
  fetchImpl: typeof fetch,
): Promise<void> {
  await postJson(webhookUrl, payload, fetchImpl);
}

export async function dispatchNewInboxMessages(
  items: NewInboxMessage[],
  opts: { now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<NotifyDispatchResult> {
  if (items.length === 0) return { dispatched: 0, merged: false, skipped: 'filtered', errors: [] };
  const cfg = getNotificationSettings();
  if (!cfg.enabled) return { dispatched: 0, merged: false, skipped: 'disabled', errors: [] };

  const allowed = cfg.accountIds ? new Set(cfg.accountIds) : null;
  const scoped = allowed ? items.filter((m) => allowed.has(m.accountId)) : items;
  if (scoped.length === 0) return { dispatched: 0, merged: false, skipped: 'filtered', errors: [] };

  // 先按批次内去重，再查 notify_log 过滤历史已推邮件
  const uniqueMap = new Map<string, NewInboxMessage>();
  for (const m of scoped) {
    const k = dedupeKeyOf(m);
    if (!uniqueMap.has(k)) uniqueMap.set(k, m);
  }
  const keys = [...uniqueMap.keys()];
  const existing = new Set(
    db
      .select({ dedupeKey: notifyLog.dedupeKey })
      .from(notifyLog)
      .where(inArray(notifyLog.dedupeKey, keys))
      .all()
      .map((r) => r.dedupeKey),
  );
  const freshEntries = [...uniqueMap.entries()].filter(([k]) => !existing.has(k));
  if (freshEntries.length === 0) return { dispatched: 0, merged: false, skipped: 'duplicate', errors: [] };

  const nowDate = opts.now ?? new Date();
  const nowMs = nowDate.getTime();
  const quiet = isInQuietHours(cfg, nowDate);

  // 写入去重记录（免打扰时段也落库，避免天亮时一次性补发夜间积累的通知）
  sqlite.transaction(() => {
    for (const [key, m] of freshEntries) {
      db.insert(notifyLog)
        .values({
          dedupeKey: key,
          accountId: m.accountId,
          messageId: m.id,
          title: senderLabel(m),
          body: subjectLabel(m.subject),
          createdAt: nowMs,
        })
        .onConflictDoNothing()
        .run();
    }
    db.delete(notifyLog).where(lt(notifyLog.createdAt, nowMs - RETENTION_MS)).run();
  })();

  if (quiet) return { dispatched: 0, merged: false, skipped: 'quiet_hours', errors: [] };

  const fresh = freshEntries.map(([, m]) => m).sort((a, b) => (b.date ?? 0) - (a.date ?? 0));
  const merged = fresh.length > cfg.mergeThreshold;
  const first = fresh[0];

  const desktopTitle =
    fresh.length === 1 ? `${senderLabel(first)} · ${first.accountName}` : `${first.accountName} 收到 ${fresh.length} 封新邮件`;
  const desktopBody =
    fresh.length === 1
      ? subjectLabel(first.subject)
      : fresh
          .slice(0, 3)
          .map((m) => `${senderLabel(m)}: ${subjectLabel(m.subject)}`)
          .join(' / ');

  if (cfg.desktopEnabled) {
    eventSeq += 1;
    latestEvent = {
      seq: eventSeq,
      createdAt: nowMs,
      title: desktopTitle,
      body: desktopBody,
      count: fresh.length,
      messageId: first.id,
      accountId: first.accountId,
    };
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const errors: string[] = [];
  const payloads = merged
    ? [{ title: desktopTitle, body: desktopBody, msgs: fresh }]
    : fresh.map((m) => ({
        title: `${senderLabel(m)} · ${m.accountName}`,
        body: subjectLabel(m.subject),
        msgs: [m],
      }));

  for (const p of payloads) {
    if (cfg.barkUrl) {
      try {
        await sendBark(cfg.barkUrl, p.title, p.body, fetchImpl);
      } catch (err) {
        const msg = `Bark 推送失败: ${err instanceof Error ? err.message : String(err)}`;
        errors.push(msg);
        console.warn(`[notify] ${msg}`);
      }
    }
    if (cfg.webhookUrl) {
      try {
        await sendWebhook(
          cfg.webhookUrl,
          {
            event: 'new_mail',
            title: p.title,
            body: p.body,
            count: p.msgs.length,
            accountId: p.msgs[0].accountId,
            accountName: p.msgs[0].accountName,
            messageId: p.msgs[0].id,
            messages: p.msgs.map((m) => ({
              id: m.id,
              subject: subjectLabel(m.subject),
              from: senderLabel(m),
              date: m.date,
            })),
            timestamp: nowMs,
          },
          fetchImpl,
        );
      } catch (err) {
        const msg = `Webhook 推送失败: ${err instanceof Error ? err.message : String(err)}`;
        errors.push(msg);
        console.warn(`[notify] ${msg}`);
      }
    }
  }

  return { dispatched: payloads.length, merged, errors };
}

export async function sendTestNotification(
  override: Partial<NotificationSettings> = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{
  ok: boolean;
  channels: { desktop?: string; bark?: { ok: boolean; error?: string }; webhook?: { ok: boolean; error?: string } };
}> {
  const cfg = sanitizeSettings(override, getNotificationSettings());
  const nowMs = Date.now();
  const title = '邮件助理 · 测试通知';
  const body = '推送通道工作正常，新收件箱邮件到达时会按此通道提醒。';
  const channels: {
    desktop?: string;
    bark?: { ok: boolean; error?: string };
    webhook?: { ok: boolean; error?: string };
  } = {};

  if (cfg.desktopEnabled) {
    eventSeq += 1;
    latestEvent = { seq: eventSeq, createdAt: nowMs, title, body, count: 1, messageId: null, accountId: '' };
    channels.desktop = '已生成桌面通知事件';
  }
  if (cfg.barkUrl) {
    try {
      await sendBark(cfg.barkUrl, title, body, fetchImpl);
      channels.bark = { ok: true };
    } catch (err) {
      channels.bark = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
  if (cfg.webhookUrl) {
    try {
      await sendWebhook(
        cfg.webhookUrl,
        {
          event: 'test',
          title,
          body,
          count: 1,
          accountId: '',
          accountName: '测试',
          messageId: null,
          messages: [],
          timestamp: nowMs,
        },
        fetchImpl,
      );
      channels.webhook = { ok: true };
    } catch (err) {
      channels.webhook = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const externalFailed = (channels.bark && !channels.bark.ok) || (channels.webhook && !channels.webhook.ok);
  return { ok: !externalFailed, channels };
}

/** 将生成的每日晨报复用到已配置的推送通道（Bark / Webhook / 桌面事件） */
export async function dispatchBriefingNotification(
  payload: {
    title: string;
    body: string;
    count: number;
    messages?: { id: string; subject: string; from: string; date: number | null }[];
  },
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<{ pushed: boolean; errors: string[] }> {
  const cfg = getNotificationSettings();
  const nowMs = Date.now();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const errors: string[] = [];
  let pushed = false;

  if (cfg.desktopEnabled) {
    eventSeq += 1;
    latestEvent = {
      seq: eventSeq,
      createdAt: nowMs,
      title: payload.title,
      body: payload.body,
      count: payload.count,
      messageId: payload.messages?.[0]?.id ?? null,
      accountId: '',
    };
    pushed = true;
  }

  if (cfg.barkUrl) {
    try {
      await sendBark(cfg.barkUrl, payload.title, payload.body, fetchImpl);
      pushed = true;
    } catch (err) {
      const msg = `Bark 推送晨报失败: ${err instanceof Error ? err.message : String(err)}`;
      errors.push(msg);
      console.warn(`[briefing] ${msg}`);
    }
  }

  if (cfg.webhookUrl) {
    try {
      await sendWebhook(
        cfg.webhookUrl,
        {
          event: 'briefing',
          title: payload.title,
          body: payload.body,
          count: payload.count,
          accountId: '',
          accountName: '每日晨报',
          messageId: payload.messages?.[0]?.id ?? null,
          messages: payload.messages ?? [],
          timestamp: nowMs,
        },
        fetchImpl,
      );
      pushed = true;
    } catch (err) {
      const msg = `Webhook 推送晨报失败: ${err instanceof Error ? err.message : String(err)}`;
      errors.push(msg);
      console.warn(`[briefing] ${msg}`);
    }
  }

  return { pushed, errors };
}
