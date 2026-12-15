/**
 * 晨报 AI 汇总引擎（Daily Briefing）。
 *
 * 支持两种模式：
 *  1. AI 模式（llm）：直连任意 OpenAI 兼容 `/chat/completions` 接口（DeepSeek / OpenAI / Gemini 兼容端点 / Ollama 等），
 *     用结构化提示词提取今日重点、待办行动与分类概览，并将引用精确映射回本地邮件 ID；
 *  2. 本地规则模式（local）：无需 API Key，离线按星标、关键词优先级与账号自动分组生成结构化晨报。
 *
 * API Key 使用本机 AES-256-GCM 密钥加密存于 app_settings，接口不返回明文。
 */
import crypto from 'node:crypto';
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { db } from '../db';
import { accounts, appSettings, briefings, messages, type BriefingRow } from '../db/schema';
import { decryptSecret, encryptSecret } from '../crypto';
import { dispatchBriefingNotification } from '../notify/dispatcher';

const SETTINGS_KEY = 'briefing';
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_EMAILS_FOR_BRIEFING = 40;
const MAX_EXCERPT_CHARS = 360;
const LLM_TIMEOUT_MS = 45_000;
const SCHEDULER_TICK_MS = 60_000;

export type BriefingMode = 'llm' | 'local';

export interface BriefingSettingsStored {
  enabled: boolean;
  mode: BriefingMode;
  scheduleTime: string;
  windowHours: number;
  onlyUnread: boolean;
  accountIds: string[] | null;
  pushNotify: boolean;
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  customPrompt: string;
}

export interface BriefingSettingsPublic extends Omit<BriefingSettingsStored, 'apiKey'> {
  hasApiKey: boolean;
  apiKeyMask: string | null;
}

export interface BriefingSettingsPatch extends Partial<BriefingSettingsStored> {
  clearApiKey?: boolean;
}

export interface BriefingHighlight {
  title: string;
  summary: string;
  priority: 'high' | 'medium' | 'low';
  action?: string | null;
  messageIds: string[];
}

export interface BriefingCategory {
  name: string;
  count: number;
  summary: string;
  messageIds: string[];
}

export interface BriefingRefMessage {
  id: string;
  accountId: string;
  accountName: string;
  subject: string;
  from: string;
  date: number | null;
  seen: boolean;
  starred: boolean;
}

export interface BriefingContent {
  highlights: BriefingHighlight[];
  categories: BriefingCategory[];
  references: BriefingRefMessage[];
  warnings?: string[];
}

export interface BriefingDTO {
  id: string;
  dateKey: string;
  trigger: 'manual' | 'schedule';
  mode: BriefingMode;
  model: string | null;
  windowHours: number;
  sinceAt: number;
  untilAt: number;
  messageCount: number;
  unreadCount: number;
  headline: string;
  highlights: BriefingHighlight[];
  categories: BriefingCategory[];
  references: BriefingRefMessage[];
  warnings?: string[];
  markdown: string;
  pushed: boolean;
  createdAt: number;
}

export const DEFAULT_BRIEFING_SETTINGS: BriefingSettingsStored = {
  enabled: false,
  mode: 'llm',
  scheduleTime: '08:00',
  windowHours: 24,
  onlyUnread: false,
  accountIds: null,
  pushNotify: true,
  apiBaseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-chat',
  customPrompt: '',
};

function isValidClock(v: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

function normalizeBaseUrl(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`API Base URL 格式不正确：${s}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('API Base URL 只支持 http:// 或 https://');
  }
  return u.toString().replace(/\/+$/, '');
}

function maskApiKey(key: string): string | null {
  const k = key.trim();
  if (!k) return null;
  if (k.length <= 8) return `${k.slice(0, 2)}****`;
  return `${k.slice(0, 4)}…${k.slice(-4)}`;
}

function sanitizeSettings(patch: BriefingSettingsPatch, base: BriefingSettingsStored): BriefingSettingsStored {
  const mode: BriefingMode =
    patch.mode !== undefined ? (patch.mode === 'local' ? 'local' : 'llm') : base.mode;
  const scheduleTime = patch.scheduleTime !== undefined ? String(patch.scheduleTime).trim() : base.scheduleTime;
  if (!isValidClock(scheduleTime)) {
    throw new Error('每日生成时间格式需为 HH:MM（例如 08:00）');
  }
  const whRaw = patch.windowHours !== undefined ? Number(patch.windowHours) : base.windowHours;
  const windowHours = Number.isFinite(whRaw) ? Math.min(Math.max(Math.trunc(whRaw), 1), 168) : base.windowHours;
  const accountIds =
    patch.accountIds === undefined
      ? base.accountIds
      : patch.accountIds === null
        ? null
        : [...new Set(patch.accountIds.filter((x): x is string => typeof x === 'string' && x.trim().length > 0))];
  const apiBaseUrl = patch.apiBaseUrl !== undefined ? normalizeBaseUrl(patch.apiBaseUrl) : base.apiBaseUrl;
  const model = (patch.model !== undefined ? String(patch.model) : base.model).trim().slice(0, 120);
  const customPrompt = (patch.customPrompt !== undefined ? String(patch.customPrompt) : base.customPrompt).trim().slice(0, 1000);

  let apiKey = base.apiKey;
  if (patch.clearApiKey) {
    apiKey = '';
  } else if (patch.apiKey !== undefined) {
    const trimmed = String(patch.apiKey).trim();
    // 编辑框留空时不覆盖旧密钥；需要清空时传 clearApiKey: true
    if (trimmed) apiKey = trimmed;
  }

  return {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : base.enabled,
    mode,
    scheduleTime,
    windowHours,
    onlyUnread: patch.onlyUnread !== undefined ? Boolean(patch.onlyUnread) : base.onlyUnread,
    accountIds: accountIds && accountIds.length === 0 ? null : accountIds,
    pushNotify: patch.pushNotify !== undefined ? Boolean(patch.pushNotify) : base.pushNotify,
    apiBaseUrl,
    apiKey,
    model,
    customPrompt,
  };
}

export function getBriefingSettingsStored(): BriefingSettingsStored {
  const row = db.select().from(appSettings).where(eq(appSettings.key, SETTINGS_KEY)).get();
  if (!row) return { ...DEFAULT_BRIEFING_SETTINGS };
  try {
    const parsed = JSON.parse(decryptSecret(row.value)) as BriefingSettingsPatch;
    return sanitizeSettings(parsed, DEFAULT_BRIEFING_SETTINGS);
  } catch {
    return { ...DEFAULT_BRIEFING_SETTINGS };
  }
}

export function toPublicBriefingSettings(s: BriefingSettingsStored): BriefingSettingsPublic {
  const { apiKey, ...rest } = s;
  return {
    ...rest,
    hasApiKey: Boolean(apiKey),
    apiKeyMask: maskApiKey(apiKey),
  };
}

export function getBriefingSettings(): BriefingSettingsPublic {
  return toPublicBriefingSettings(getBriefingSettingsStored());
}

export function saveBriefingSettings(patch: BriefingSettingsPatch): BriefingSettingsPublic {
  const next = sanitizeSettings(patch, getBriefingSettingsStored());
  const encrypted = encryptSecret(JSON.stringify(next));
  const now = Date.now();
  db.insert(appSettings)
    .values({ key: SETTINGS_KEY, value: encrypted, updatedAt: now })
    .onConflictDoUpdate({ target: appSettings.key, set: { value: encrypted, updatedAt: now } })
    .run();
  return toPublicBriefingSettings(next);
}

export function localDateKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

interface CandidateEmail {
  index: number;
  id: string;
  accountId: string;
  accountName: string;
  subject: string;
  from: string;
  date: number | null;
  seen: boolean;
  starred: boolean;
  excerpt: string;
}

function cleanExcerpt(text: string | null | undefined, snippet: string | null | undefined): string {
  const raw = (text || snippet || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  return raw.length > MAX_EXCERPT_CHARS ? raw.slice(0, MAX_EXCERPT_CHARS) + '…' : raw;
}

function collectCandidateEmails(opts: {
  sinceAt: number;
  onlyUnread: boolean;
  accountIds: string[] | null;
}): { items: CandidateEmail[]; totalCount: number; unreadCount: number } {
  const accRows = db.select({ id: accounts.id, name: accounts.name }).from(accounts).all();
  const accNameMap = new Map(accRows.map((a) => [a.id, a.name]));

  const conditions = [
    gte(messages.date, opts.sinceAt),
    sql`${messages.folderId} NOT IN (SELECT id FROM folders WHERE lower(coalesce(special_use,'')) IN ('\\sent','\\drafts','\\trash','\\junk','\\spam','\\archive','\\all'))`,
    sql`${messages.folderId} NOT IN (SELECT archive_folder_id FROM accounts WHERE archive_folder_id IS NOT NULL)`,
  ];
  if (opts.onlyUnread) conditions.push(eq(messages.seen, false));
  if (opts.accountIds && opts.accountIds.length > 0) {
    conditions.push(inArray(messages.accountId, opts.accountIds));
  }

  const whereClause = and(...conditions);
  const countRow = db
    .select({
      total: sql<number>`count(*)`,
      unread: sql<number>`sum(case when ${messages.seen} = 0 then 1 else 0 end)`,
    })
    .from(messages)
    .where(whereClause)
    .get();

  const rows = db
    .select({
      id: messages.id,
      accountId: messages.accountId,
      subject: messages.subject,
      fromName: messages.fromName,
      fromAddr: messages.fromAddr,
      date: messages.date,
      seen: messages.seen,
      starred: messages.starred,
      snippet: messages.snippet,
      bodyText: messages.bodyText,
    })
    .from(messages)
    .where(whereClause)
    .orderBy(desc(messages.date), desc(messages.id))
    .limit(MAX_EMAILS_FOR_BRIEFING)
    .all();

  const items: CandidateEmail[] = rows.map((r, i) => ({
    index: i + 1,
    id: r.id,
    accountId: r.accountId,
    accountName: accNameMap.get(r.accountId) || '未知账号',
    subject: (r.subject || '').trim() || '（无主题）',
    from: (r.fromName || '').trim() || (r.fromAddr || '').trim() || '未知发件人',
    date: r.date ?? null,
    seen: Boolean(r.seen),
    starred: Boolean(r.starred),
    excerpt: cleanExcerpt(r.bodyText, r.snippet),
  }));

  return {
    items,
    totalCount: Number(countRow?.total ?? items.length),
    unreadCount: Number(countRow?.unread ?? 0),
  };
}

function toRefMessages(items: CandidateEmail[]): BriefingRefMessage[] {
  return items.map((m) => ({
    id: m.id,
    accountId: m.accountId,
    accountName: m.accountName,
    subject: m.subject,
    from: m.from,
    date: m.date,
    seen: m.seen,
    starred: m.starred,
  }));
}

function buildMarkdown(
  dateKey: string,
  windowHours: number,
  totalCount: number,
  unreadCount: number,
  headline: string,
  highlights: BriefingHighlight[],
  categories: BriefingCategory[],
  refsById: Map<string, BriefingRefMessage>,
): string {
  const lines: string[] = [];
  lines.push(`# 邮件晨报 · ${dateKey}`);
  lines.push(`> 覆盖近 ${windowHours} 小时共 ${totalCount} 封收件箱邮件（未读 ${unreadCount} 封）`);
  lines.push('');
  lines.push(`**今日总览**：${headline}`);
  if (highlights.length > 0) {
    lines.push('');
    lines.push('## 重点与待办');
    const prioLabel: Record<BriefingHighlight['priority'], string> = {
      high: '高优先',
      medium: '待关注',
      low: '常规',
    };
    for (const h of highlights) {
      lines.push(`- **[${prioLabel[h.priority]}] ${h.title}**：${h.summary}`);
      if (h.action) lines.push(`  - 建议动作：${h.action}`);
      const titles = h.messageIds
        .map((id) => refsById.get(id))
        .filter((x): x is BriefingRefMessage => Boolean(x))
        .map((r) => `《${r.subject}》(${r.from})`);
      if (titles.length > 0) lines.push(`  - 相关邮件：${titles.join('、')}`);
    }
  }
  if (categories.length > 0) {
    lines.push('');
    lines.push('## 分类概览');
    for (const c of categories) {
      lines.push(`- **${c.name}**（${c.count} 封）：${c.summary}`);
    }
  }
  return lines.join('\n');
}

const HIGH_PRIO_RE = /(紧急|加急|urgent|asap|截止|deadline|审批|告警|报警|故障|alert|异常|逾期|付款|账单|发票|invoice|receipt|合同|面试|offer|安全验证|登录提醒)/i;
const FINANCE_RE = /(账单|发票|收据|付款|支付|扣款|退款|报销|工资|税|invoice|billing|payment|receipt|order|订单)/i;
const ALERT_RE = /(告警|报警|异常|故障|监控|安全|验证码|登录|alert|security|verify|verification|password)/i;
const NEWSLETTER_RE = /(周报|订阅|newsletter|digest|推荐|活动|优惠|促销|特惠|marketing|unsubscribe)/i;

function summarizeLocally(
  items: CandidateEmail[],
  totalCount: number,
  unreadCount: number,
  windowHours: number,
  dateKey: string,
): { headline: string; highlights: BriefingHighlight[]; categories: BriefingCategory[]; markdown: string } {
  const refs = toRefMessages(items);
  const refsById = new Map(refs.map((r) => [r.id, r]));

  if (items.length === 0) {
    const headline = `近 ${windowHours} 小时收件箱暂无需要处理的新邮件。`;
    return {
      headline,
      highlights: [],
      categories: [],
      markdown: buildMarkdown(dateKey, windowHours, 0, 0, headline, [], [], refsById),
    };
  }

  const urgent = items.filter((m) => m.starred || HIGH_PRIO_RE.test(`${m.subject} ${m.excerpt}`));
  const topList = (urgent.length > 0 ? urgent : items.filter((m) => !m.seen).concat(items)).slice(0, 5);
  const seenHighlightIds = new Set<string>();
  const highlights: BriefingHighlight[] = [];
  for (const m of topList) {
    if (seenHighlightIds.has(m.id)) continue;
    seenHighlightIds.add(m.id);
    const isHigh = m.starred || HIGH_PRIO_RE.test(`${m.subject} ${m.excerpt}`);
    highlights.push({
      title: m.subject,
      summary: m.excerpt ? `${m.from}：${m.excerpt.slice(0, 100)}` : `来自 ${m.from}（${m.accountName}）`,
      priority: isHigh ? 'high' : m.seen ? 'low' : 'medium',
      action: isHigh ? '建议优先打开确认并回复或处理' : m.seen ? null : '抽空查阅',
      messageIds: [m.id],
    });
  }

  const buckets = new Map<string, CandidateEmail[]>();
  for (const m of items) {
    const hay = `${m.subject} ${m.from} ${m.excerpt}`;
    let cat = '工作与往来';
    if (ALERT_RE.test(hay)) cat = '系统与安全提醒';
    else if (FINANCE_RE.test(hay)) cat = '账单与票据';
    else if (NEWSLETTER_RE.test(hay)) cat = '订阅与资讯';
    else if (items.some((x) => x.accountId !== m.accountId)) cat = `${m.accountName} · 往来邮件`;
    const list = buckets.get(cat) ?? [];
    list.push(m);
    buckets.set(cat, list);
  }

  const categories: BriefingCategory[] = [...buckets.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([name, list]) => ({
      name,
      count: list.length,
      summary: list
        .slice(0, 3)
        .map((m) => `${m.from}《${m.subject}》`)
        .join('；'),
      messageIds: list.map((m) => m.id),
    }));

  const headline =
    urgent.length > 0
      ? `近 ${windowHours} 小时共 ${totalCount} 封邮件（未读 ${unreadCount} 封），其中 ${urgent.length} 封涉及重点或待办事项建议优先处理。`
      : `近 ${windowHours} 小时共 ${totalCount} 封邮件（未读 ${unreadCount} 封），整体平稳，无明显紧急告警。`;

  const markdown = buildMarkdown(dateKey, windowHours, totalCount, unreadCount, headline, highlights, categories, refsById);
  return { headline, highlights, categories, markdown };
}

function resolveMessageIds(raw: unknown, items: CandidateEmail[]): string[] {
  if (!Array.isArray(raw)) return [];
  const validIds = new Set(items.map((m) => m.id));
  const byIndex = new Map(items.map((m) => [m.index, m.id]));
  const out: string[] = [];
  for (const v of raw) {
    let resolved: string | null = null;
    if (typeof v === 'number' && Number.isInteger(v)) {
      resolved = byIndex.get(v) ?? null;
    } else if (typeof v === 'string') {
      const s = v.trim();
      if (validIds.has(s)) resolved = s;
      else {
        const num = Number(s.replace(/^#/, ''));
        if (Number.isInteger(num) && byIndex.has(num)) resolved = byIndex.get(num)!;
      }
    }
    if (resolved && !out.includes(resolved)) out.push(resolved);
  }
  return out;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* 尝试下一候选 */
    }
  }
  return null;
}

async function summarizeWithLlm(
  cfg: BriefingSettingsStored,
  items: CandidateEmail[],
  totalCount: number,
  unreadCount: number,
  windowHours: number,
  dateKey: string,
  fetchImpl: typeof fetch,
): Promise<{
  headline: string;
  highlights: BriefingHighlight[];
  categories: BriefingCategory[];
  markdown: string;
  model: string;
}> {
  if (!cfg.apiBaseUrl) {
    throw new Error('AI 模式未填写 API Base URL，请在「设置 → AI 晨报」中配置（或切换到「本地规则」模式）');
  }
  if (!cfg.model) {
    throw new Error('AI 模式未填写模型名称（如 deepseek-chat / gpt-4o-mini），请在设置中补充');
  }
  // 本地 Ollama 允许不填 API Key；公网 HTTPS 端点一般需要 Key
  const isLocalHost = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]|host\.docker\.internal)(:|\/|$)/i.test(cfg.apiBaseUrl);
  if (!cfg.apiKey && !isLocalHost) {
    throw new Error('AI 模式未配置 API Key，请在「设置 → AI 晨报」中填写 API Key（或切换为本地规则模式）');
  }

  const refs = toRefMessages(items);
  const refsById = new Map(refs.map((r) => [r.id, r]));

  if (items.length === 0) {
    const headline = `近 ${windowHours} 小时收件箱暂无新邮件，今天可以轻松开始。`;
    return {
      headline,
      highlights: [],
      categories: [],
      markdown: buildMarkdown(dateKey, windowHours, 0, 0, headline, [], [], refsById),
      model: cfg.model,
    };
  }

  const emailLines = items.map((m) => {
    const t = m.date ? new Date(m.date).toISOString().slice(0, 16).replace('T', ' ') : '未知时间';
    const tags = [m.seen ? '已读' : '未读', ...(m.starred ? ['星标'] : [])].join('/');
    return `[#${m.index}] 账号:${m.accountName} | 状态:${tags} | 时间:${t} | 发件人:${m.from} | 主题:${m.subject}${
      m.excerpt ? `\n摘要:${m.excerpt}` : ''
    }`;
  });

  const systemPrompt = [
    '你是用户的个人邮件晨报助理。请根据提供的收件箱邮件列表，用简洁准确的中文生成今日邮件晨报。',
    '严格只返回一个 JSON 对象（不要加多余解释），结构如下：',
    '{',
    '  "headline": "一句 30~80 字的今日邮件总览",',
    '  "highlights": [',
    '    { "title": "事项短标题", "summary": "核心结论或背景", "priority": "high|medium|low", "action": "建议下一步动作（可选）", "refs": [1, 2] }',
    '  ],',
    '  "categories": [',
    '    { "name": "分类名（如工作推进/账单票据/通知订阅）", "summary": "该类邮件一句话概括", "refs": [3, 4] }',
    '  ]',
    '}',
    '要求：',
    '1. refs 必须填写邮件编号整数（对应输入中的 [#1]、[#2] 等），不要编造不存在的编号；',
    '2. highlights 按重要度排序，最多 6 条；若无紧急事项也要提炼最重要的 1~3 条；',
    '3. 不泄露或臆造邮件中没有出现的数字、日期或承诺。',
    ...(cfg.customPrompt ? [`4. 用户特别关注偏好：${cfg.customPrompt}`] : []),
  ].join('\n');

  const userPrompt = [
    `日期：${dateKey}，时间范围：近 ${windowHours} 小时，共 ${totalCount} 封（未读 ${unreadCount} 封，下面列出最新 ${items.length} 封）：`,
    '',
    ...emailLines,
  ].join('\n');

  const endpoint = cfg.apiBaseUrl.endsWith('/chat/completions')
    ? cfg.apiBaseUrl
    : `${cfg.apiBaseUrl}/chat/completions`;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLM_TIMEOUT_MS);
  let res: Response;
  let bodyText = '';
  try {
    res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });
    bodyText = await res.text();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`调用 AI 接口失败（${msg}），请检查 API Base URL 与网络连通性`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    let detail = bodyText.slice(0, 200);
    try {
      const parsedErr = JSON.parse(bodyText) as { error?: { message?: string } | string };
      if (typeof parsedErr.error === 'string') detail = parsedErr.error;
      else if (parsedErr.error?.message) detail = parsedErr.error.message;
    } catch {
      /* 使用原文片段 */
    }
    throw new Error(`AI 接口返回 HTTP ${res.status}：${detail}`);
  }

  let rawContent = '';
  let usedModel = cfg.model;
  try {
    const json = JSON.parse(bodyText) as {
      model?: string;
      choices?: { message?: { content?: string } }[];
    };
    if (typeof json.model === 'string' && json.model.trim()) usedModel = json.model.trim();
    rawContent = String(json.choices?.[0]?.message?.content ?? '').trim();
  } catch {
    throw new Error('AI 接口返回内容不是合法 JSON');
  }
  if (!rawContent) {
    throw new Error('AI 接口返回了空响应');
  }

  const parsed = extractJsonObject(rawContent);
  if (!parsed) {
    // 兼容某些不支持严格 JSON 的小模型：把纯文本当作总览，仍可正常落库阅读
    const fallbackHeadline = rawContent.split(/\r?\n/)[0].replace(/^#+\s*/, '').slice(0, 120) || '今日邮件晨报';
    return {
      headline: fallbackHeadline,
      highlights: [],
      categories: [],
      markdown: `# 邮件晨报 · ${dateKey}\n> 覆盖近 ${windowHours} 小时共 ${totalCount} 封邮件（未读 ${unreadCount} 封）\n\n${rawContent}`,
      model: usedModel,
    };
  }

  const headline =
    typeof parsed.headline === 'string' && parsed.headline.trim()
      ? parsed.headline.trim().slice(0, 240)
      : `近 ${windowHours} 小时共 ${totalCount} 封收件箱邮件（未读 ${unreadCount} 封）`;

  const highlights: BriefingHighlight[] = [];
  if (Array.isArray(parsed.highlights)) {
    for (const h of parsed.highlights.slice(0, 8)) {
      if (!h || typeof h !== 'object') continue;
      const o = h as Record<string, unknown>;
      const title = typeof o.title === 'string' ? o.title.trim() : '';
      const summary = typeof o.summary === 'string' ? o.summary.trim() : '';
      if (!title && !summary) continue;
      const prio = o.priority === 'high' || o.priority === 'low' ? o.priority : 'medium';
      const action = typeof o.action === 'string' && o.action.trim() ? o.action.trim().slice(0, 200) : null;
      highlights.push({
        title: (title || summary).slice(0, 120),
        summary: (summary || title).slice(0, 300),
        priority: prio,
        action,
        messageIds: resolveMessageIds(o.refs ?? o.messageIds, items),
      });
    }
  }

  const categories: BriefingCategory[] = [];
  if (Array.isArray(parsed.categories)) {
    for (const c of parsed.categories.slice(0, 10)) {
      if (!c || typeof c !== 'object') continue;
      const o = c as Record<string, unknown>;
      const name = typeof o.name === 'string' ? o.name.trim() : '';
      const summary = typeof o.summary === 'string' ? o.summary.trim() : '';
      if (!name) continue;
      const mids = resolveMessageIds(o.refs ?? o.messageIds, items);
      const countNum = Number(o.count);
      categories.push({
        name: name.slice(0, 60),
        count: Number.isFinite(countNum) && countNum > 0 ? Math.trunc(countNum) : Math.max(mids.length, 1),
        summary: summary.slice(0, 260),
        messageIds: mids,
      });
    }
  }

  const markdown = buildMarkdown(dateKey, windowHours, totalCount, unreadCount, headline, highlights, categories, refsById);
  return { headline, highlights, categories, markdown, model: usedModel };
}

function rowToDto(row: BriefingRow): BriefingDTO {
  let content: BriefingContent = { highlights: [], categories: [], references: [] };
  try {
    const parsed = JSON.parse(row.contentJson) as Partial<BriefingContent>;
    content = {
      highlights: Array.isArray(parsed.highlights) ? parsed.highlights : [],
      categories: Array.isArray(parsed.categories) ? parsed.categories : [],
      references: Array.isArray(parsed.references) ? parsed.references : [],
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings : undefined,
    };
  } catch {
    /* 兜底为空结构 */
  }
  return {
    id: row.id,
    dateKey: row.dateKey,
    trigger: row.trigger === 'schedule' ? 'schedule' : 'manual',
    mode: row.mode === 'local' ? 'local' : 'llm',
    model: row.model ?? null,
    windowHours: row.windowHours,
    sinceAt: row.sinceAt,
    untilAt: row.untilAt,
    messageCount: row.messageCount,
    unreadCount: row.unreadCount,
    headline: row.headline,
    highlights: content.highlights,
    categories: content.categories,
    references: content.references,
    ...(content.warnings && content.warnings.length > 0 ? { warnings: content.warnings } : {}),
    markdown: row.contentMarkdown,
    pushed: Boolean(row.pushed),
    createdAt: row.createdAt,
  };
}

export interface GenerateBriefingInput {
  trigger?: 'manual' | 'schedule';
  mode?: BriefingMode;
  windowHours?: number;
  onlyUnread?: boolean;
  accountIds?: string[] | null;
  pushNotify?: boolean;
  now?: Date;
  fetchImpl?: typeof fetch;
}

export async function generateBriefing(input: GenerateBriefingInput = {}): Promise<BriefingDTO> {
  const stored = getBriefingSettingsStored();
  const mode: BriefingMode = input.mode ?? stored.mode;
  const windowHours =
    input.windowHours !== undefined && Number.isFinite(Number(input.windowHours))
      ? Math.min(Math.max(Math.trunc(Number(input.windowHours)), 1), 168)
      : stored.windowHours;
  const onlyUnread = input.onlyUnread !== undefined ? Boolean(input.onlyUnread) : stored.onlyUnread;
  const accountIds = input.accountIds !== undefined ? input.accountIds : stored.accountIds;
  const pushNotify = input.pushNotify !== undefined ? Boolean(input.pushNotify) : stored.pushNotify;
  const trigger = input.trigger ?? 'manual';
  const nowDate = input.now ?? new Date();
  const untilAt = nowDate.getTime();
  const sinceAt = untilAt - windowHours * 3600_000;
  const dateKey = localDateKey(nowDate);
  const fetchImpl = input.fetchImpl ?? fetch;

  const { items, totalCount, unreadCount } = collectCandidateEmails({ sinceAt, onlyUnread, accountIds });
  const references = toRefMessages(items);

  let headline: string;
  let highlights: BriefingHighlight[];
  let categories: BriefingCategory[];
  let markdown: string;
  let model: string | null = null;

  if (mode === 'local') {
    const local = summarizeLocally(items, totalCount, unreadCount, windowHours, dateKey);
    headline = local.headline;
    highlights = local.highlights;
    categories = local.categories;
    markdown = local.markdown;
    model = 'local-rules';
  } else {
    const ai = await summarizeWithLlm(stored, items, totalCount, unreadCount, windowHours, dateKey, fetchImpl);
    headline = ai.headline;
    highlights = ai.highlights;
    categories = ai.categories;
    markdown = ai.markdown;
    model = ai.model;
  }

  let pushed = false;
  const warnings: string[] = [];
  if (pushNotify && (totalCount > 0 || trigger === 'manual')) {
    const notifyBody =
      highlights.length > 0
        ? `${headline}\n${highlights
            .slice(0, 3)
            .map((h, idx) => `${idx + 1}. ${h.title}`)
            .join('\n')}`
        : headline;
    const res = await dispatchBriefingNotification(
      {
        title: `邮件晨报 · ${dateKey}（${totalCount} 封）`,
        body: notifyBody.slice(0, 360),
        count: totalCount,
        messages: references.slice(0, 5).map((r) => ({
          id: r.id,
          subject: r.subject,
          from: r.from,
          date: r.date,
        })),
      },
      { fetchImpl },
    );
    pushed = res.pushed;
    if (res.errors.length > 0) warnings.push(...res.errors);
  }

  const content: BriefingContent = {
    highlights,
    categories,
    references,
    ...(warnings.length > 0 ? { warnings } : {}),
  };

  const id = crypto.randomUUID();
  const row: typeof briefings.$inferInsert = {
    id,
    dateKey,
    trigger,
    mode,
    model,
    windowHours,
    sinceAt,
    untilAt,
    messageCount: totalCount,
    unreadCount,
    headline,
    contentJson: JSON.stringify(content),
    contentMarkdown: markdown,
    pushed,
    createdAt: untilAt,
  };
  db.insert(briefings).values(row).run();
  // 清理 90 天前的旧晨报
  db.delete(briefings).where(lt(briefings.createdAt, untilAt - RETENTION_MS)).run();

  const saved = db.select().from(briefings).where(eq(briefings.id, id)).get()!;
  return rowToDto(saved);
}

export function listBriefings(limit = 20): BriefingDTO[] {
  const cap = Math.min(Math.max(Math.trunc(Number(limit) || 20), 1), 100);
  const rows = db.select().from(briefings).orderBy(desc(briefings.createdAt)).limit(cap).all();
  return rows.map(rowToDto);
}

export function getBriefing(id: string): BriefingDTO | null {
  const row = db.select().from(briefings).where(eq(briefings.id, id)).get();
  return row ? rowToDto(row) : null;
}

export function deleteBriefing(id: string): boolean {
  const res = db.delete(briefings).where(eq(briefings.id, id)).run();
  return res.changes > 0;
}

/** 每日晨报定时调度器：每分钟检查一次，当日已到点且未自动生成时触发 */
export class BriefingScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, SCHEDULER_TICK_MS).unref();
    // 启动 15 秒后检查一次（给首次同步一点缓冲时间）
    setTimeout(() => {
      void this.tick();
    }, 15_000).unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now = new Date(), fetchImpl: typeof fetch = fetch): Promise<BriefingDTO | null> {
    if (this.running) return null;
    const cfg = getBriefingSettingsStored();
    if (!cfg.enabled) return null;

    const [h, m] = cfg.scheduleTime.split(':').map(Number);
    const dueMin = h * 60 + m;
    const curMin = now.getHours() * 60 + now.getMinutes();
    if (curMin < dueMin) return null;

    const today = localDateKey(now);
    const existed = db
      .select({ id: briefings.id })
      .from(briefings)
      .where(and(eq(briefings.dateKey, today), eq(briefings.trigger, 'schedule')))
      .get();
    if (existed) return null;

    this.running = true;
    try {
      const created = await generateBriefing({ trigger: 'schedule', now, fetchImpl });
      console.log(`[briefing] 已自动生成 ${today} 晨报（${created.messageCount} 封邮件，mode=${created.mode}）`);
      return created;
    } catch (err) {
      console.warn('[briefing] 定时生成晨报失败:', err instanceof Error ? err.message : err);
      return null;
    } finally {
      this.running = false;
    }
  }
}

export const briefingScheduler = new BriefingScheduler();
