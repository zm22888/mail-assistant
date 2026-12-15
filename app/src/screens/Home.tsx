/**
 * 收件箱：侧边栏（桌面）+ 列表 + 阅读栏（桌面）
 *
 * 断点策略：
 *  - ≥1000px：三栏，点列表在右侧原地阅读，不打断浏览；
 *  - <1000px：单栏，点开邮件整屏进入阅读页（带返回）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Api, ApiError, type Account, type BatchAction, type Folder, type MailView, type Message, type MessageDetail, type SearchResult, type SendHistoryItem } from '../api';
import Sidebar, { type InboxFilter } from '../components/Sidebar';
import MailRow from '../components/MailRow';
import Detail from './Detail';
import Compose, { type ComposeSeed } from './Compose';
import EmptyState from '../components/EmptyState';
import Icon from '../components/Icon';
import { IconButton, PillButton } from '../components/Buttons';
import { ConfirmDialog, DialogButton, DialogShell, PickerDialog, PromptDialog, type PickerOption } from '../components/Dialog';
import { ListSkeleton } from '../components/Skeleton';
import { displayName, fmtFullTime, font, hairline, radius, type Palette, type Shadows } from '../theme';
import { useColors, useStyles, useTheme } from '../ThemeProvider';
import { useViewport } from '../layout';
import { mergeSyncStatus, useSyncMonitor } from '../lib/useSyncMonitor';
import { useShortcuts } from '../lib/useShortcuts';
import ShortcutHelp from '../components/ShortcutHelp';
import BriefingPanel from '../components/BriefingPanel';
import { registerShellOpenMessage, showDesktopNotification, updateDesktopBadge } from '../webShell';

const PAGE_SIZE = 50;

type PagePointer = { page: number; cursor?: string };

async function fetchMailPage(api: Api, filter: InboxFilter, q: string, pointer: PagePointer) {
  const accountId = filter.startsWith('acc:') ? filter.slice(4) : undefined;
  const folderId = filter.startsWith('folder:') ? filter.slice(7) : undefined;
  const view: MailView = filter === 'drafts' ? 'drafts' : filter === 'sent' ? 'sent' : folderId ? 'all' : 'inbox';
  const params = { ...pointer, accountId, folderId, pageSize: PAGE_SIZE, unreadOnly: filter === 'unread', starred: filter === 'starred' };
  const search = q ? await api.search({ ...params, q, sentOnly: view === 'sent' }) : null;
  const res = search ?? await api.messages({ ...params, view });
  const nextPage = pointer.page + 1;
  // 旧版服务忽略 cursor 并继续返回 page/pageSize。
  const next = res.nextCursor === undefined
    ? nextPage * res.pageSize < res.total ? { page: nextPage } : null
    : res.nextCursor ? { page: nextPage, cursor: res.nextCursor } : null;
  return {
    items: res.items,
    total: res.total,
    next,
    matches: search ? Object.fromEntries(search.items.map((m) => [m.id, m.match ?? ''])) : {},
    coverage: search?.coverage,
  };
}

/** 取正文纯文本：优先已解析的 text，退化到去除标签的 html，最后用摘要 */
function plainBody(m: MessageDetail): string {
  const t = (m.bodyText || '').trim();
  if (t) return t;
  if (m.bodyHtml) {
    const stripped = m.bodyHtml
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (stripped) return stripped;
  }
  return (m.snippet || '').trim();
}

/** 回复引文：`在 xxx，某某 写道：` + 原文逐行加 > */
function quoteBody(m: MessageDetail): string {
  const who = displayName(m.fromName, m.fromAddr);
  const withAddr = m.fromName && m.fromAddr ? `${who} <${m.fromAddr}>` : who;
  const when = fmtFullTime(m.date) || '之前';
  const quoted = plainBody(m)
    .split(/\r?\n/)
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
  return `在 ${when}，${withAddr} 写道：\n${quoted}`;
}

/** 转发正文：标准分隔线 + 原始头信息 + 原文 */
function forwardBody(m: MessageDetail): string {
  const from = m.fromAddr ? (m.fromName ? `${m.fromName} <${m.fromAddr}>` : m.fromAddr) : '(未知发件人)';
  const lines = [
    '---------- 转发的邮件 ----------',
    `发件人：${from}`,
    `时间：${fmtFullTime(m.date) || '未知'}`,
  ];
  if (m.toAddrs) lines.push(`收件人：${m.toAddrs}`);
  lines.push(`主题：${m.subject || '(无主题)'}`, '', plainBody(m));
  return lines.join('\n');
}

export default function Home({
  api,
  refreshToken = 0,
  selectedId,
  onSelect,
  onOpenSettings,
}: {
  api: Api;
  /** 由外部（设置页返回）改变的刷新信号 */
  refreshToken?: number;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onOpenSettings: () => void;
}) {
  const [accountRows, setAccounts] = useState<Account[]>([]);
  const [folders, setFolders] = useState<Folder[]>([]);
  /** 多选：selectMode 打开后点击行是勾选而不是打开 */
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  /** 弹层：新建/重命名文件夹、删除确认、选择移动目标 */
  const [folderDlg, setFolderDlg] = useState<
    | { kind: 'create'; accountId: string; parent?: Folder }
    | { kind: 'rename'; folder: Folder }
    | { kind: 'delete'; folder: Folder }
    | null
  >(null);
  const [dlgError, setDlgError] = useState<string | null>(null);
  const [dlgBusy, setDlgBusy] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  /** 移动端没有侧边栏，用一个弹层浏览文件夹 */
  const [browseOpen, setBrowseOpen] = useState(false);
  const [items, setItems] = useState<Message[]>([]);
  const [total, setTotal] = useState(0);
  const [allTotal, setAllTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [pageError, setPageError] = useState<{ message: string; refresh: boolean } | null>(null);
  const [coverage, setCoverage] = useState<SearchResult['coverage']>();
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(true);
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [startingSync, setStartingSync] = useState(false);
  const syncRequest = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  /** 搜索输入框内容（每次按键更新）与防抖后的实际查询词 */
  const [query, setQuery] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  /** 搜索结果里正文命中的上下文片段，按邮件 id 索引 */
  const [matchById, setMatchById] = useState<Record<string, string>>({});
  /** 写作器：null 表示没打开；每次打开用 composeKey 强制重挂载，避免上一封的内容残留 */
  const [compose, setCompose] = useState<ComposeSeed | null>(null);
  const [composeKey, setComposeKey] = useState(0);
  const [draftCount, setDraftCount] = useState(0);
  const [shortcutHelpOpen, setShortcutHelpOpen] = useState(false);
  const [briefingOpen, setBriefingOpen] = useState(false);
  const searchInputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const activeDetailRef = useRef<MessageDetail | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [sendHistoryOpen, setSendHistoryOpen] = useState(false);
  /** 手动戳一次重新拉取（发信后副本要等后台同步落库） */
  const [tick, setTick] = useState(0);
  const reqId = useRef(0);
  const pendingPage = useRef(false);
  const pages = useRef<{ count: number; next: PagePointer | null }>({ count: 0, next: null });
  const searchTerm = filter === 'drafts' ? '' : activeQuery.trim();
  const scope = useMemo(() => ({ api, filter, searchTerm }), [api, filter, searchTerm]);
  const currentScope = useRef<typeof scope | null>(null);
  const insets = useSafeAreaInsets();
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const { dark, toggle } = useTheme();
  const { width, isDesktop } = useViewport();
  const lastNotifySeq = useRef<number | null>(null);
  const checkDesktopNotify = useCallback(async () => {
    try {
      const latest = await api.latestNotification();
      updateDesktopBadge(latest.unreadTotal);
      const ev = latest.event;
      if (!ev) {
        if (lastNotifySeq.current === null) lastNotifySeq.current = 0;
        return;
      }
      if (lastNotifySeq.current === null) {
        lastNotifySeq.current = ev.seq;
        return;
      }
      if (ev.seq > lastNotifySeq.current) {
        lastNotifySeq.current = ev.seq;
        if (latest.desktopEnabled) {
          showDesktopNotification(ev, (id) => {
            setCompose(null);
            onSelect(id);
          });
        }
      }
    } catch {
      /* 旧版后端无此端点或临时断网时静默忽略 */
    }
  }, [api, onSelect]);

  useEffect(() => {
    lastNotifySeq.current = null;
    void checkDesktopNotify();
  }, [checkDesktopNotify]);

  useEffect(() => {
    return registerShellOpenMessage((id) => {
      setCompose(null);
      onSelect(id);
    });
  }, [onSelect]);

  const { rows: syncRows, refreshSyncStatus } = useSyncMonitor(api, accountRows, () => {
    void load();
    void loadFolders();
    void checkDesktopNotify();
  });
  const accounts = useMemo(() => mergeSyncStatus(accountRows, syncRows), [accountRows, syncRows]);
  const activeFolder = filter.startsWith('folder:') ? folders.find((folder) => folder.id === filter.slice(7)) : undefined;
  const activeAccountId = activeFolder?.accountId ?? (filter.startsWith('acc:') ? filter.slice(4) : undefined);
  const scopedAccounts = accounts.filter((account) => !activeAccountId || account.id === activeAccountId);
  const syncing = startingSync || accounts.some((account) => account.status === 'syncing');
  const syncIssues = scopedAccounts.filter((account) => account.status === 'error' || account.status === 'partial');

  const accountName = useCallback(
    (accountId: string) => accounts.find((a) => a.id === accountId)?.name ?? '未知账号',
    [accounts],
  );
  const unreadTotal = accounts.reduce((n, a) => n + (a.unread || 0), 0);
  useEffect(() => {
    updateDesktopBadge(unreadTotal);
  }, [unreadTotal]);
  const lastSyncAt = scopedAccounts.reduce<number | null>(
    (max, a) => (a.lastSyncAt && (!max || a.lastSyncAt > max) ? a.lastSyncAt : max),
    null,
  );

  useLayoutEffect(() => {
    currentScope.current = scope;
    pages.current = { count: 0, next: null };
    pendingPage.current = false;
    setItems([]);
    setTotal(0);
    setMatchById({});
    setCoverage(undefined);
    setError(null);
    setPageError(null);
    setHasMore(false);
    setLoading(true);
    setLoadingMore(false);
    setSelectMode(false);
    setSelectedIds([]);
    return () => {
      currentScope.current = null;
      reqId.current += 1;
    };
  }, [scope]);

  const load = useCallback(async (append = false) => {
    const request = currentScope.current;
    if (!request) return;
    const { api, filter, searchTerm } = request;
    const { count, next } = pages.current;
    if (append && (pendingPage.current || !next)) return;
    const my = ++reqId.current;
    pendingPage.current = true;
    setLoadingMore(append);
    if (!append && count === 0) setLoading(true);
    setPageError(null);
    try {
      const [first, accs] = await Promise.all([
        fetchMailPage(api, filter, searchTerm, append && next ? next : { page: 0, cursor: 'start' }),
        append ? undefined : api.accounts(),
      ]);
      if (my !== reqId.current) return;
      if (accs) setAccounts(accs);
      let result = first;
      const itemsById = new Map(first.items.map((item) => [item.id, item]));
      const matches = first.matches;
      let loaded = append ? count + 1 : 1;
      // 同一视图刷新时重新拉已展开的页，避免后台同步把列表突然缩回第一页。
      while (!append && loaded < count && result.next) {
        result = await fetchMailPage(api, filter, searchTerm, result.next);
        if (my !== reqId.current) return;
        for (const item of result.items) itemsById.set(item.id, item);
        Object.assign(matches, result.matches);
        loaded += 1;
      }
      if (append) {
        setItems((previous) => {
          const existing = new Set(previous.map((item) => item.id));
          return [...previous, ...Array.from(itemsById.values()).filter((item) => !existing.has(item.id))];
        });
        setMatchById((previous) => ({ ...previous, ...matches }));
      } else {
        setItems(Array.from(itemsById.values()));
        setMatchById(matches);
        setCoverage(first.coverage);
        setSelectedIds((previous) => previous.filter((id) => itemsById.has(id)));
      }
      pages.current = { count: loaded, next: result.next };
      setHasMore(Boolean(result.next));
      setTotal(result.total);
      setConnected(true);
      if (!searchTerm && filter === 'all') setAllTotal(result.total);
      if (filter === 'drafts') setDraftCount(result.total);
      setError(null);
    } catch (e) {
      if (my !== reqId.current) return;
      const message = e instanceof Error ? e.message : String(e);
      if (append) setPageError({ message, refresh: e instanceof ApiError && e.status === 409 });
      else {
        setConnected(false);
        setError(message);
      }
    } finally {
      if (my === reqId.current) {
        pendingPage.current = false;
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, []);

  const loadFolders = useCallback(async () => {
    try {
      setFolders(await api.folders());
    } catch {
      setFolders([]);
    }
  }, [api]);

  useEffect(() => {
    void loadFolders();
  }, [loadFolders, refreshToken, tick]);

  // 草稿数量：跨视图都要显示在侧边栏，单独拉一次统计（发信/关写作器后重算）
  useEffect(() => {
    void api
      .stats()
      .then((s) => setDraftCount(s.drafts))
      .catch(() => {});
  }, [api, refreshToken, compose, filter]);

  useEffect(() => {
    void load();
  }, [load, scope, refreshToken, tick]);

  // 搜索防抖：停止输入 300ms 后才查询
  useEffect(() => {
    const timer = setTimeout(() => setActiveQuery(query), 300);
    return () => clearTimeout(timer);
  }, [query]);

  async function onRefresh() {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }

  async function syncAll() {
    if (syncRequest.current || !accounts.length) return;
    syncRequest.current = true;
    setStartingSync(true);
    try {
      const results = await Promise.allSettled(accounts.map((account) => api.syncAccount(account.id)));
      const failed = results.filter((result) => result.status === 'rejected');
      if (failed.length) {
        const reason = failed[0].reason;
        setNotice(`${failed.length} 个账号无法触发同步。 ${reason instanceof Error ? reason.message : String(reason)}`);
      }
      refreshSyncStatus(failed.length < accounts.length);
    } finally {
      syncRequest.current = false;
      setStartingSync(false);
    }
  }

  async function toggleStar(m: Message) {
    const next = !m.starred;
    setItems((prev) => prev.map((x) => (x.id === m.id ? { ...x, starred: next } : x)));
    try {
      await api.patchMessage(m.id, { starred: next });
    } catch {
      setItems((prev) => prev.map((x) => (x.id === m.id ? { ...x, starred: !next } : x)));
    }
  }

  // ---------------------------------------------------------------- 多选与批量操作
  function enterSelect(id?: string) {
    setSelectMode(true);
    setSelectedIds(id ? [id] : []);
  }

  function exitSelect() {
    setSelectMode(false);
    setSelectedIds([]);
  }

  function toggleSelect(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  /** 全选当前这一页（列表是分页拉的，"全选"只覆盖已加载的部分，和主流客户端一致） */
  const allChecked = items.length > 0 && selectedIds.length >= items.length;
  function toggleSelectAll() {
    setSelectedIds(allChecked ? [] : items.map((m) => m.id));
  }

  async function runBatch(action: BatchAction, folderId?: string) {
    if (selectedIds.length === 0) return;
    // 草稿只能删：其他动作里先把草稿摘出去，免得整批被后端拒绝
    const ids = action === 'trash' ? selectedIds : selectedIds.filter((id) => !id.startsWith('draft:'));
    if (ids.length === 0) {
      setNotice('选中的是草稿，草稿只支持删除');
      return;
    }
    setBatchBusy(true);
    setNotice(null);
    try {
      const r = await api.batchMessages({ ids, action, folderId });
      if (r.warning) setNotice(r.warning);
      exitSelect();
      await load();
      await loadFolders();
      // 归档/移动/删除后目标文件夹里的邮件是新 UID，等后台同步落库再刷一次
      if (action === 'trash' || action === 'move' || action === 'archive') {
        setTimeout(() => setTick((t) => t + 1), 3000);
      }
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBatchBusy(false);
    }
  }

  /** 新建文件夹默认落在哪个账号：当前视图的账号优先，其次第一个 IMAP 账号 */
  function defaultAccountId(parent?: Folder): string | undefined {
    if (parent) return parent.accountId;
    if (filter.startsWith('acc:')) return filter.slice(4);
    if (filter.startsWith('folder:')) {
      const f = folders.find((x) => x.id === filter.slice(7));
      if (f) return f.accountId;
    }
    return accounts.find((a) => a.protocol === 'imap')?.id ?? accounts[0]?.id;
  }

  function openCreateFolder(parent?: Folder) {
    const accountId = defaultAccountId(parent);
    if (!accountId) {
      setNotice('先添加一个 IMAP 账号，POP3 协议没有文件夹');
      return;
    }
    setDlgError(null);
    setFolderDlg({ kind: 'create', accountId, parent });
  }

  async function submitFolderDialog(name?: string) {
    if (!folderDlg) return;
    setDlgBusy(true);
    setDlgError(null);
    try {
      if (folderDlg.kind === 'create') {
        const created = await api.createFolder({
          accountId: folderDlg.accountId,
          name: name || '',
          parentId: folderDlg.parent?.id ?? null,
        });
        await loadFolders();
        setFolderDlg(null);
        // 建完直接跳到新文件夹，省一次找
        setFilter(`folder:${created.id}`);
      } else if (folderDlg.kind === 'rename') {
        await api.renameFolder(folderDlg.folder.id, name || '');
        setFolderDlg(null);
        await loadFolders();
      } else {
        await api.deleteFolder(folderDlg.folder.id);
        if (filter === `folder:${folderDlg.folder.id}`) setFilter('all');
        setFolderDlg(null);
        await loadFolders();
      }
    } catch (e) {
      setDlgError(e instanceof Error ? e.message : String(e));
    } finally {
      setDlgBusy(false);
    }
  }

  /** 移动目标的候选：按账号分组，缩进表示层级，当前文件夹置灰 */
  const moveOptions: PickerOption[] = (() => {
    const accName = new Map(accounts.map((a) => [a.id, a.name]));
    const out: PickerOption[] = [];
    for (const acc of accounts) {
      const list = folders.filter((f) => f.accountId === acc.id);
      if (list.length === 0) continue;
      if (accounts.length > 1) out.push({ id: `__acc__${acc.id}`, label: accName.get(acc.id) || '', header: true });
      for (const f of [...list].sort((a, b) => a.path.localeCompare(b.path))) {
        const d = f.delimiter || (f.path.includes('/') ? '/' : '.');
        // 当前所在文件夹不能在「移动」里选（挪到自己身上没意义）
        const isCurrent = filter === `folder:${f.id}`;
        out.push({
          id: f.id,
          label: f.name,
          depth: accounts.length > 1 ? f.path.split(d).length : f.path.split(d).length - 1,
          note: isCurrent ? '当前' : f.total ? String(f.total) : undefined,
          disabled: isCurrent,
        });
      }
    }
    return out;
  })();

  /** 阅读栏回传的已读/星标变化，同步到列表与账号未读数，避免两处状态不一致 */
  const itemsRef = useRef(items);
  itemsRef.current = items;

  const onMessageUpdated = useCallback((id: string, patch: { seen?: boolean; starred?: boolean }) => {
    const cur = itemsRef.current.find((x) => x.id === id);
    if (cur && patch.seen === true && !cur.seen) {
      setAccounts((prev) =>
        prev.map((a) => (a.id === cur.accountId ? { ...a, unread: Math.max(0, (a.unread || 0) - 1) } : a)),
      );
    } else if (cur && patch.seen === false && cur.seen) {
      setAccounts((prev) =>
        prev.map((a) => (a.id === cur.accountId ? { ...a, unread: (a.unread || 0) + 1 } : a)),
      );
    }
    setItems((prev) => prev.map((x) => (x.id === id ? { ...x, ...patch } : x)));
  }, []);

  function openMessage(m: Message) {
    // 正在写别的信时点开邮件：先收起写作器（卸载会补存草稿），免得点了没反应
    if (compose) setCompose(null);
    if (m.draft) {
      void openDraft(m.id.replace(/^draft:/, ''));
      return;
    }
    if (!m.seen) onMessageUpdated(m.id, { seen: true });
    onSelect(m.id);
  }

  // ---------------------------------------------------------------- 写作器
  function openCompose(seed: ComposeSeed = {}) {
    const sendable = accounts.find((a) => a.canSend) ?? accounts[0];
    setCompose({ accountId: sendable?.id, kind: 'new', ...seed });
    setComposeKey((k) => k + 1);
    setNotice(null);
  }

  async function openDraft(id: string) {
    try {
      const d = await api.draft(id);
      openCompose({
        draftId: d.id,
        accountId: d.accountId,
        to: d.to,
        cc: d.cc,
        bcc: d.bcc,
        subject: d.subject,
        text: d.text,
        html: d.html,
        inReplyTo: d.inReplyTo ?? null,
        references: d.references,
        attachments: d.attachments,
        sendAttempt: d.sendAttempt,
        kind: 'new',
        context: '继续编辑草稿',
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * 回信优先用「收到这封信的账号」，但它没配 SMTP 时就退回第一个能发信的账号，
   * 否则一点回复就顶着一条「发不出去」的警告。
   */
  function replyAccountId(m: MessageDetail): string | undefined {
    const sameAccount = accounts.find((a) => a.id === m.accountId && a.canSend);
    return sameAccount?.id ?? accounts.find((a) => a.canSend)?.id ?? m.accountId;
  }

  function openReply(m: MessageDetail) {
    openCompose({
      kind: 'reply',
      accountId: replyAccountId(m),
      to: m.fromAddr ? (m.fromName ? `${m.fromName} <${m.fromAddr}>` : m.fromAddr) : '',
      subject: /^re:/i.test(m.subject || '') ? m.subject || '' : `Re: ${m.subject || ''}`,
      // 引文单独传：写作器要把签名插在它前面，而不是挂到整段引用末尾
      quoteText: quoteBody(m),
      inReplyTo: m.messageId ?? null,
      references: m.messageId ? [m.messageId] : [],
      context: m.fromName ? `回复 ${m.fromName}` : undefined,
    });
  }

  /** 全部回复：收件人 + 抄送里的人，去掉自己和重复项 */
  function openReplyAll(m: MessageDetail) {
    const me = (accounts.find((a) => a.id === m.accountId)?.fromAddr || accounts.find((a) => a.id === m.accountId)?.username || '').toLowerCase();
    const seen = new Set<string>();
    const cc: string[] = [];
    for (const raw of [m.toAddrs, m.ccAddrs].filter(Boolean) as string[]) {
      for (const part of raw.split(',')) {
        const addr = (part.match(/<([^>]+)>/)?.[1] || part).trim();
        const key = addr.toLowerCase();
        if (!addr || key === me || key === (m.fromAddr || '').toLowerCase() || seen.has(key)) continue;
        seen.add(key);
        cc.push(part.trim());
      }
    }
    openCompose({
      kind: 'reply',
      accountId: replyAccountId(m),
      to: m.fromAddr ? (m.fromName ? `${m.fromName} <${m.fromAddr}>` : m.fromAddr) : '',
      cc: cc.join(', '),
      subject: /^re:/i.test(m.subject || '') ? m.subject || '' : `Re: ${m.subject || ''}`,
      // 引文单独传：写作器要把签名插在它前面，而不是挂到整段引用末尾
      quoteText: quoteBody(m),
      inReplyTo: m.messageId ?? null,
      references: m.messageId ? [m.messageId] : [],
      context: cc.length > 0 ? `全部回复（${cc.length + 1} 人）` : '回复',
    });
  }

  function openForward(m: MessageDetail) {
    openCompose({
      kind: 'forward',
      accountId: replyAccountId(m),
      subject: /^fwd?:/i.test(m.subject || '') ? m.subject || '' : `Fwd: ${m.subject || ''}`,
      quoteText: forwardBody(m),
      context: '转发原邮件',
    });
  }

  const closeCompose = useCallback(() => {
    setCompose(null);
    setTick((n) => n + 1);
  }, []);

  const openSent = useCallback(() => {
    closeCompose();
    setFilter('sent');
    setQuery('');
    onSelect(null);
  }, [closeCompose, onSelect]);

  const handleSent = useCallback(
    async (info: { messageId: string; warning?: string; localId?: string }) => {
      setCompose(null);
      setFilter('sent');
      setQuery('');
      setNotice(info.warning ?? '邮件服务器已接收');
      if (info.localId) onSelect(info.localId);
      await load();
      // 服务器没回副本 UID（如 QQ）时，副本得等后台同步落库，隔几秒再刷两次
      if (!info.localId) {
        setTimeout(() => setTick((t) => t + 1), 4000);
        setTimeout(() => setTick((t) => t + 1), 9000);
      }
    },
    [load, onSelect],
  );

  const folderTitle = filter.startsWith('folder:')
    ? (folders.find((f) => f.id === filter.slice(7))?.name ?? '文件夹')
    : null;
  const title = searchTerm
    ? `搜索「${searchTerm}」`
    : folderTitle
      ? folderTitle
      : filter === 'unread'
      ? '未读'
      : filter === 'starred'
        ? '星标'
        : filter === 'sent'
          ? '已发送'
          : filter === 'drafts'
            ? '草稿'
            : filter.startsWith('acc:')
              ? accountName(filter.slice(4))
              : '全部邮件';

  const selectedAccount = (() => {
    const m = items.find((x) => x.id === selectedId);
    return m ? accountName(m.accountId) : undefined;
  })();

  /** 从列表移除一封邮件并在桌面端自动推进选中下一封（或上一封） */
  function removeAndAdvance(id: string) {
    const idx = items.findIndex((x) => x.id === id);
    const nextId = isDesktop ? (items[idx + 1]?.id ?? items[idx - 1]?.id ?? null) : null;
    setItems((prev) => prev.filter((x) => x.id !== id));
    onSelect(nextId);
  }

  function handleMessageDeleted(id: string) {
    removeAndAdvance(id);
    setNotice('已移到垃圾箱');
    void loadFolders();
    setTimeout(() => setTick((t) => t + 1), 2500);
  }

  function handleMessageArchived(id: string) {
    removeAndAdvance(id);
    setNotice('已归档');
    void loadFolders();
    setTimeout(() => setTick((t) => t + 1), 2500);
  }

  async function archiveSingle(id: string) {
    if (batchBusy) return;
    setBatchBusy(true);
    setNotice(null);
    try {
      const r = await api.archiveMessage(id);
      if (!r.ok && r.warning) {
        setNotice(r.warning);
        return;
      }
      handleMessageArchived(id);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBatchBusy(false);
    }
  }

  async function trashSingle(id: string) {
    if (batchBusy) return;
    setBatchBusy(true);
    setNotice(null);
    try {
      if (id.startsWith('draft:')) {
        await api.deleteDraft(id.slice(6));
      } else {
        await api.deleteMessage(id);
      }
      handleMessageDeleted(id);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBatchBusy(false);
    }
  }

  async function setSingleSeen(m: Message, seen: boolean) {
    if (m.draft || m.seen === seen) return;
    onMessageUpdated(m.id, { seen });
    try {
      await api.patchMessage(m.id, { seen });
    } catch {
      onMessageUpdated(m.id, { seen: !seen });
    }
  }

  function stepSelection(delta: number) {
    if (items.length === 0) return;
    const idx = selectedId ? items.findIndex((x) => x.id === selectedId) : -1;
    const targetIdx = idx === -1 ? (delta > 0 ? 0 : items.length - 1) : Math.max(0, Math.min(items.length - 1, idx + delta));
    const target = items[targetIdx];
    if (target && !target.draft) onSelect(target.id);
  }

  const shortcutModalBlocking = Boolean(compose || folderDlg || moveOpen || browseOpen || sendHistoryOpen || briefingOpen);
  useShortcuts(
    {
      inInput: {
        Escape: () => {
          if (shortcutHelpOpen) setShortcutHelpOpen(false);
          else if (query) setQuery('');
        },
      },
      chords: shortcutHelpOpen
        ? undefined
        : {
            i: () => { setFilter('all'); setQuery(''); },
            u: () => { setFilter('unread'); setQuery(''); },
            s: () => { setFilter('starred'); setQuery(''); },
            t: () => { setFilter('sent'); setQuery(''); },
            d: () => { setFilter('drafts'); setQuery(''); },
            b: () => setBriefingOpen(true),
          },
      keys: {
        '?': () => setShortcutHelpOpen((v) => !v),
        Escape: () => {
          if (shortcutHelpOpen) setShortcutHelpOpen(false);
          else if (selectMode) exitSelect();
          else if (query) setQuery('');
          else if (!isDesktop && selectedId) onSelect(null);
        },
        ...(shortcutHelpOpen
          ? {}
          : {
              j: () => stepSelection(1),
              ArrowDown: () => stepSelection(1),
              k: () => stepSelection(-1),
              ArrowUp: () => stepSelection(-1),
              c: () => openCompose(),
              '/': () => searchInputRef.current?.focus(),
              e: () => {
                if (selectMode && selectedIds.length > 0) void runBatch('archive');
                else if (selectedId && !selectedId.startsWith('draft:')) void archiveSingle(selectedId);
              },
              '#': () => {
                if (selectMode && selectedIds.length > 0) void runBatch('trash');
                else if (selectedId) void trashSingle(selectedId);
              },
              Delete: () => {
                if (selectMode && selectedIds.length > 0) void runBatch('trash');
                else if (selectedId) void trashSingle(selectedId);
              },
              s: () => {
                const cur = items.find((x) => x.id === selectedId);
                if (cur && !cur.draft) void toggleStar(cur);
              },
              u: () => {
                const cur = items.find((x) => x.id === selectedId);
                if (cur) void setSingleSeen(cur, false);
              },
              U: () => {
                const cur = items.find((x) => x.id === selectedId);
                if (cur) void setSingleSeen(cur, true);
              },
              r: () => {
                if (activeDetailRef.current && !activeDetailRef.current.draft) openReply(activeDetailRef.current);
              },
              a: () => {
                const d = activeDetailRef.current;
                if (d && !d.draft) {
                  if (d.ccAddrs || (d.toAddrs || '').includes(',')) openReplyAll(d);
                  else openReply(d);
                }
              },
              f: () => {
                if (activeDetailRef.current && !activeDetailRef.current.draft) openForward(activeDetailRef.current);
              },
            }),
      },
    },
    !shortcutModalBlocking,
  );

  // ---------------------------------------------------------------- 紧凑模式
  // 写作器优先于阅读页：从阅读页点「回复」后，整屏切成写作器
  if (!isDesktop && compose) {
    return (
      <Compose
        key={composeKey}
        api={api}
        accounts={accounts}
        seed={compose}
        onClose={closeCompose}
        onSent={handleSent}
        onOpenSent={openSent}
        onOpenSettings={onOpenSettings}
      />
    );
  }

  if (!isDesktop && selectedId) {
    return (
      <View style={styles.page}>
        <Detail
          api={api}
          messageId={selectedId}
          accountName={selectedAccount}
          onBack={() => onSelect(null)}
          onUpdated={(patch) => onMessageUpdated(selectedId, patch)}
          onLoaded={(m) => { activeDetailRef.current = m; }}
          onReply={openReply}
          onReplyAll={openReplyAll}
          onForward={openForward}
          onArchived={() => handleMessageArchived(selectedId)}
          onDeleted={() => handleMessageDeleted(selectedId)}
        />
      </View>
    );
  }

  const listWidth = isDesktop ? Math.min(430, Math.max(340, width * 0.33)) : undefined;

  // ---------------------------------------------------------------- 列表栏
  const listColumn = (
    <View style={[styles.listColumn, isDesktop && { width: listWidth }]}>
      <View style={[styles.listHeader, !isDesktop && { paddingTop: insets.top + 8 }]}>
        <View style={styles.titleWrap}>
          <Text style={styles.listTitle} numberOfLines={1}>
            {title}
          </Text>
          {total > 0 ? (
            <Text style={styles.countText}>
              {total}
              {searchTerm ? ' 封命中' : ' 封'}
            </Text>
          ) : null}
        </View>
        <View style={styles.headerActions}>
          {items.length > 0 ? (
            <PillButton
              icon={selectMode ? 'close' : 'check'}
              label={selectMode ? '取消' : '选择'}
              onPress={() => (selectMode ? exitSelect() : enterSelect())}
              compact
            />
          ) : null}
          <PillButton
            icon="sync"
            label={syncing ? '同步中' : '同步'}
            busy={syncing}
            disabled={accounts.length === 0}
            onPress={() => void syncAll()}
            compact
          />
          {!isDesktop ? (
            <>
              <IconButton icon="sparkle" label="每日晨报" onPress={() => setBriefingOpen(true)} size={32} />
              <IconButton
                icon={dark ? 'sun' : 'moon'}
                label={dark ? '切换到浅色模式' : '切换到深色模式'}
                onPress={toggle}
                size={32}
              />
              <IconButton icon="settings" label="设置" onPress={onOpenSettings} size={32} />
            </>
          ) : null}
        </View>
      </View>

      {filter !== 'drafts' ? <View style={styles.searchWrap}>
        <View style={styles.searchBox}>
          <Icon name="search" size={15} color={colors.faint} />
          <TextInput
            ref={searchInputRef}
            style={styles.searchInput}
            placeholder="搜索主题、发件人或正文"
            placeholderTextColor={colors.faint}
            value={query}
            onChangeText={setQuery}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            accessibilityLabel="搜索邮件"
          />
          {query ? (
            <Pressable
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="清空搜索"
              onPress={() => setQuery('')}
              style={styles.clearBtn}
            >
              <Icon name="close" size={13} color={colors.sub} strokeWidth={2} />
            </Pressable>
          ) : null}
        </View>
        {searchTerm && coverage && coverage.total > 0 ? (
          <Text style={styles.searchCoverage}>
            正文已加载 {coverage.loaded} / {coverage.total} 封。未加载的邮件仍可按主题、地址和摘要搜索。
          </Text>
        ) : null}
        {filter === 'sent' ? (
          <View style={styles.sendHistoryAction}>
            <PillButton icon="clock" label="发信记录" compact onPress={() => setSendHistoryOpen(true)} />
          </View>
        ) : null}
      </View> : null}
      {sendHistoryOpen ? <SendHistoryDialog api={api} onClose={() => setSendHistoryOpen(false)} /> : null}

      {selectMode ? (
        <View style={styles.batchBar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={allChecked ? '取消全选' : '全选当前页'}
            onPress={toggleSelectAll}
            style={styles.batchCheck}
          >
            <Icon name={allChecked ? 'squareCheck' : 'square'} size={19} color={allChecked ? colors.accent : colors.lineStrong} />
            <Text style={styles.batchCount}>{selectedIds.length} 已选</Text>
          </Pressable>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.batchActions}>
            <BatchButton icon="mailOpen" label="已读" disabled={batchBusy} onPress={() => void runBatch('seen')} />
            <BatchButton icon="unread" label="未读" disabled={batchBusy} onPress={() => void runBatch('unseen')} />
            <BatchButton icon="star" label="星标" disabled={batchBusy} onPress={() => void runBatch('star')} />
            <BatchButton icon="archive" label="归档" disabled={batchBusy} onPress={() => void runBatch('archive')} />
            <BatchButton icon="folder" label="移动" disabled={batchBusy} onPress={() => setMoveOpen(true)} />
            <BatchButton icon="trash" label="删除" danger disabled={batchBusy} onPress={() => void runBatch('trash')} />
          </ScrollView>
        </View>
      ) : null}

      {!isDesktop ? (
        <View style={styles.chipsRow}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
            {(
              [
                { key: 'all', label: '全部' },
                { key: 'unread', label: `未读${unreadTotal ? ` ${unreadTotal}` : ''}` },
                { key: 'starred', label: '星标' },
                { key: 'sent', label: '已发送' },
                { key: 'drafts', label: `草稿${draftCount ? ` ${draftCount}` : ''}` },
              ] as const
            ).map((c) => (
              <Chip
                key={c.key}
                label={c.label}
                active={filter === c.key}
                onPress={() => setFilter(c.key)}
              />
            ))}
            {accounts.map((a) => (
              <Chip
                key={a.id}
                label={a.name}
                active={filter === `acc:${a.id}`}
                onPress={() => setFilter(`acc:${a.id}`)}
              />
            ))}
            {folders.length > 0 ? (
              <Chip
                label={
                  filter.startsWith('folder:')
                    ? `文件夹：${folders.find((f) => f.id === filter.slice(7))?.name ?? ''}`
                    : '文件夹'
                }
                active={filter.startsWith('folder:')}
                onPress={() => setBrowseOpen(true)}
              />
            ) : null}
          </ScrollView>
        </View>
      ) : null}

      {error ? (
        <View style={styles.errorBar}>
          <Icon name="alert" size={14} color={colors.danger} />
          <Text style={styles.errorText} numberOfLines={2}>
            {error}
          </Text>
        </View>
      ) : null}

      {syncIssues.length > 0 || (!isDesktop && (lastSyncAt || syncing)) ? (
        <View style={styles.syncSummary}>
          {!isDesktop && (lastSyncAt || syncing) ? (
            <Text style={styles.syncSummaryTime}>{syncing ? '正在同步' : `最近成功同步 ${fmtFullTime(lastSyncAt)}`}</Text>
          ) : null}
          {syncIssues.slice(0, 2).map((account) => {
            const failedFolders = account.failedFolders ?? [];
            const folderError = activeFolder ? failedFolders.find((folder) => folder.id === activeFolder.id)?.error : null;
            const names = failedFolders.slice(0, 3).map((folder) => folder.name).join('、');
            return (
              <Text key={account.id} style={styles.syncSummaryIssue} accessibilityRole="alert">
                {account.name} · {account.status === 'partial' ? '部分同步成功' : '同步失败'}
                {folderError ? `\n${folderError}` : account.lastError ? `\n${account.lastError}` : ''}
                {names ? `\n受影响文件夹 ${names}${failedFolders.length > 3 ? `等 ${failedFolders.length} 个` : ''}` : ''}
                {account.nextSyncAt ? `\n下次重试 ${fmtFullTime(account.nextSyncAt)}` : ''}
              </Text>
            );
          })}
          {syncIssues.length ? (
            <Pressable accessibilityRole="button" onPress={onOpenSettings} style={styles.syncSummaryAction}>
              <Text style={styles.syncSummaryLink}>查看账号同步详情</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {notice ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭提示"
          onPress={() => setNotice(null)}
          style={styles.noticeBar}
        >
          <Icon name="alert" size={14} color={colors.warn} />
          <Text style={styles.noticeText} numberOfLines={3}>
            {notice}
          </Text>
          <Icon name="close" size={12} color={colors.faint} strokeWidth={2} />
        </Pressable>
      ) : null}

      {loading && items.length === 0 ? (
        <ListSkeleton rows={7} />
      ) : accounts.length === 0 ? (
        <EmptyState
          icon="server"
          title="还没有连接邮箱账号"
          hint="在设置里添加 IMAP 或 POP3 账号，就能把多个邮箱汇总到这里。"
          action={{ label: '去添加账号', onPress: onOpenSettings, icon: 'settings' }}
        />
      ) : items.length === 0 ? (
        <EmptyState
          icon={
            searchTerm
              ? 'search'
              : filter === 'starred'
                ? 'star'
                : filter === 'sent'
                  ? 'send'
                  : filter === 'drafts'
                    ? 'pencil'
                    : 'inbox'
          }
          title={
            searchTerm
              ? '没有匹配的邮件'
              : filter === 'unread'
                ? '没有未读邮件'
                : filter === 'starred'
                  ? '还没有星标邮件'
                  : filter === 'sent'
                    ? '还没有发出过邮件'
                    : filter === 'drafts'
                      ? '没有草稿'
                      : '收件箱已清空'
          }
          hint={
            searchTerm
              ? '换个关键词试试。正文只有打开过或预取后才会进入全文索引。'
              : filter === 'unread'
                ? '所有邮件都读过了，保持这个状态。'
                : filter === 'sent'
                  ? '点左上角「写邮件」发出第一封。发件副本会同时写到服务器 Sent 目录和本地。'
                  : filter === 'drafts'
                    ? '写邮件时停手一秒半、或直接关掉写作器，内容都会自动存成草稿。'
                    : '点上方「同步」从服务器拉取最新邮件。'
          }
        />
      ) : (
        <FlatList
          key={JSON.stringify([filter, searchTerm])}
          data={items}
          keyExtractor={(m) => m.id}
          renderItem={({ item }) => (
            <MailRow
              message={item}
              accountName={accountName(item.accountId)}
              showAccount={accounts.length > 1}
              snippet={matchById[item.id] || item.snippet}
              selected={selectedId === item.id}
              query={searchTerm}
              onPress={() => openMessage(item)}
              onToggleStar={() => void toggleStar(item)}
              selectable={selectMode}
              checked={selectedIds.includes(item.id)}
              onToggleCheck={() => toggleSelect(item.id)}
              onLongPress={() => {
                if (!selectMode) enterSelect(item.id);
              }}
            />
          )}
          refreshControl={
            Platform.OS === 'web' ? undefined : (
              <RefreshControl refreshing={refreshing} onRefresh={() => void onRefresh()} tintColor={colors.accent} />
            )
          }
          ListFooterComponent={
            hasMore ? (
              <View style={styles.paginationFooter}>
                {pageError ? <Text style={styles.footerNote} accessibilityRole="alert">{pageError.message}</Text> : null}
                <PillButton
                  icon={pageError ? 'sync' : 'chevronDown'}
                  label={loadingMore ? '正在加载' : pageError?.refresh ? '刷新结果' : pageError ? '重试加载' : '加载更多'}
                  busy={loadingMore}
                  onPress={() => void load(!pageError?.refresh)}
                />
              </View>
            ) : (
              <View style={{ height: 24 }} />
            )
          }
          contentContainerStyle={{ paddingBottom: isDesktop ? 8 : 88 }}
          keyboardShouldPersistTaps="handled"
        />
      )}

      {folderDlg?.kind === 'create' ? (
        <PromptDialog
          title={folderDlg.parent ? `在「${folderDlg.parent.name}」下新建子文件夹` : '新建文件夹'}
          hint="会同步到服务器，手机端和其他邮件客户端也能看到。"
          placeholder="例如：项目资料"
          confirmLabel="创建"
          busy={dlgBusy}
          error={dlgError}
          onCancel={() => setFolderDlg(null)}
          onSubmit={(v) => void submitFolderDialog(v)}
        />
      ) : null}
      {folderDlg?.kind === 'rename' ? (
        <PromptDialog
          title="重命名文件夹"
          initialValue={folderDlg.folder.name}
          hint="子文件夹会跟着改名，服务器上同步生效。"
          confirmLabel="保存"
          busy={dlgBusy}
          error={dlgError}
          onCancel={() => setFolderDlg(null)}
          onSubmit={(v) => void submitFolderDialog(v)}
        />
      ) : null}
      {folderDlg?.kind === 'delete' ? (
        <ConfirmDialog
          title={`删除「${folderDlg.folder.name}」？`}
          message="服务器上这个文件夹和里面的邮件都会删掉，本地缓存与附件一并清理，无法撤销。"
          confirmLabel="删除"
          busy={dlgBusy}
          error={dlgError}
          onCancel={() => setFolderDlg(null)}
          onConfirm={() => void submitFolderDialog()}
        />
      ) : null}
      {moveOpen ? (
        <PickerDialog
          title="移动到文件夹"
          hint={`已选 ${selectedIds.length} 封，目标里原有的邮件不会动`}
          options={moveOptions}
          emptyHint="还没有可用的文件夹"
          onCancel={() => setMoveOpen(false)}
          onPick={(id) => {
            setMoveOpen(false);
            void runBatch('move', id);
          }}
        />
      ) : null}
      {browseOpen ? (
        <PickerDialog
          title="选择文件夹"
          hint="POP3 账号没有文件夹"
          options={moveOptions.filter((o) => !o.disabled)}
          emptyHint="还没有自定义文件夹，可在设置里新建"
          onCancel={() => setBrowseOpen(false)}
          onPick={(id) => {
            setBrowseOpen(false);
            setFilter(`folder:${id}`);
          }}
        />
      ) : null}
      {shortcutHelpOpen ? <ShortcutHelp onClose={() => setShortcutHelpOpen(false)} /> : null}
      {briefingOpen ? (
        <BriefingPanel
          api={api}
          onClose={() => setBriefingOpen(false)}
          onOpenMessage={(id) => {
            setCompose(null);
            onSelect(id);
          }}
          onOpenSettings={onOpenSettings}
        />
      ) : null}
    </View>
  );

  // ---------------------------------------------------------------- 桌面三栏
  if (isDesktop) {
    return (
      <View style={styles.page}>
        <Sidebar
          accounts={accounts}
          folders={folders}
          filter={filter}
          onFilter={(f) => {
            setFilter(f);
            setQuery('');
            setCompose(null);
          }}
          total={allTotal}
          unreadTotal={unreadTotal}
          draftCount={draftCount}
          onCompose={() => openCompose()}
          onOpenBriefing={() => setBriefingOpen(true)}
          onCreateFolder={openCreateFolder}
          onRenameFolder={(f) => {
            setDlgError(null);
            setFolderDlg({ kind: 'rename', folder: f });
          }}
          onDeleteFolder={(f) => {
            setDlgError(null);
            setFolderDlg({ kind: 'delete', folder: f });
          }}
          onOpenSettings={onOpenSettings}
          onOpenShortcuts={() => setShortcutHelpOpen(true)}
          connected={connected}
          syncing={syncing}
          hasSyncIssues={syncIssues.length > 0}
          lastSyncAt={lastSyncAt}
        />
        {listColumn}
        <View style={styles.readerPane}>
          {compose ? (
            <Compose
              key={composeKey}
              api={api}
              accounts={accounts}
              seed={compose}
              embedded
              onClose={closeCompose}
              onSent={handleSent}
              onOpenSent={openSent}
              onOpenSettings={onOpenSettings}
            />
          ) : selectedId ? (
            <Detail
              api={api}
              messageId={selectedId}
              pane
              accountName={selectedAccount}
              onUpdated={(patch) => onMessageUpdated(selectedId, patch)}
              onLoaded={(m) => { activeDetailRef.current = m; }}
              onReply={openReply}
              onReplyAll={openReplyAll}
              onForward={openForward}
              onArchived={() => handleMessageArchived(selectedId)}
              onDeleted={() => handleMessageDeleted(selectedId)}
            />
          ) : (
            <View style={styles.readerEmpty}>
              <EmptyState
                icon="mail"
                title="选择一封邮件"
                hint="左侧列表里点开任意邮件，正文会在这里显示。正文首次打开时会从服务器拉取。"
                action={{ label: '写新邮件', onPress: () => openCompose(), icon: 'pencil' }}
              />
            </View>
          )}
        </View>
      </View>
    );
  }

  return (
    <View style={styles.page}>
      {listColumn}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="写邮件"
        onPress={() => openCompose()}
        style={[styles.fab, { bottom: 22 + insets.bottom }]}
      >
        <Icon name="pencil" size={20} color={colors.white} />
      </Pressable>
    </View>
  );
}

const sendStatusLabels: Record<SendHistoryItem['status'], string> = {
  sending: '发送中',
  sent: '邮件服务器已接收',
  failed: '发送失败',
  unknown: '发送结果待确认',
};

function SendHistoryDialog({ api, onClose }: { api: Api; onClose: () => void }) {
  const styles = useStyles(makeStyles);
  const [items, setItems] = useState<SendHistoryItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    void api.sendHistory().then(
      (result) => { if (active) setItems(result); },
      (reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); },
    );
    return () => { active = false; };
  }, [api, refresh]);

  return (
    <DialogShell
      title="最近发信记录"
      hint="显示最近 50 次发送。"
      onClose={onClose}
      footer={
        <>
          <DialogButton label="关闭" onPress={onClose} />
          <DialogButton
            label="刷新"
            busy={!items && !error}
            onPress={() => { setError(null); setRefresh((n) => n + 1); }}
          />
        </>
      }
    >
      <ScrollView style={styles.sendHistoryList}>
        {error ? <Text style={styles.errorText}>{error}</Text> : null}
        {!items && !error ? <Text style={styles.countText}>正在读取发信记录…</Text> : null}
        {items?.length === 0 ? <Text style={styles.countText}>暂无发信记录</Text> : null}
        {items?.map((item) => (
          <View key={item.clientKey} style={styles.sendHistoryRow}>
            <Text style={styles.sendHistorySubject} selectable>{item.subject || '（无主题）'}</Text>
            <Text style={styles.countText}>{sendStatusLabels[item.status]} · {fmtFullTime(item.createdAt)}</Text>
            {[item.error, item.copy?.warning, item.warning].filter(Boolean).map((message) => (
              <Text key={message} style={styles.noticeText}>{message}</Text>
            ))}
            {item.messageId ? <Text style={styles.countText} selectable>{item.messageId}</Text> : null}
          </View>
        ))}
      </ScrollView>
    </DialogShell>
  );
}

/** 批量工具条上的小按钮：图标 + 两字标签，窄列也塞得下 */
function BatchButton({
  icon,
  label,
  onPress,
  disabled,
  danger,
}: {
  icon: 'mailOpen' | 'unread' | 'star' | 'archive' | 'folder' | 'trash';
  label: string;
  onPress: () => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  const [hover, setHover] = useState(false);
  const styles = useStyles(makeStyles);
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={[styles.batchBtn, hover && !disabled ? ({ backgroundColor: colors.hover } as ViewStyle) : null, disabled && { opacity: 0.5 }]}
    >
      <Icon name={icon} size={14} color={danger ? colors.danger : colors.sub} />
      <Text style={[styles.batchBtnText, danger && { color: colors.danger }]}>{label}</Text>
    </Pressable>
  );
}

function Chip({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  const [hover, setHover] = useState(false);
  const styles = useStyles(makeStyles);
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      accessibilityLabel={label}
      onPress={onPress}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={[
        styles.chip,
        active
          ? styles.chipActive
          : hover
            ? ({ backgroundColor: colors.hover, borderColor: colors.lineStrong } as ViewStyle)
            : null,
      ]}
    >
      <Text style={[styles.chipText, active && styles.chipTextActive]} numberOfLines={1}>
        {label}
      </Text>
    </Pressable>
  );
}

const makeStyles = (colors: Palette, shadow: Shadows) =>
  StyleSheet.create({
    page: { flex: 1, flexDirection: 'row', backgroundColor: colors.canvas },
    listColumn: {
      flex: 1,
      backgroundColor: colors.surface,
      borderRightWidth: hairline,
      borderRightColor: colors.line,
    },
    listHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      height: 56,
      paddingHorizontal: 16,
    },
    titleWrap: { flexDirection: 'row', alignItems: 'baseline', gap: 8, flex: 1, minWidth: 0 },
    listTitle: {
      fontFamily: font.family,
      fontSize: 17,
      fontWeight: '700',
      color: colors.ink,
      letterSpacing: -0.2,
      flexShrink: 1,
    },
    countText: { fontFamily: font.family, fontSize: 11.5, color: colors.faint, fontVariant: ['tabular-nums'] },
    headerActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },

    searchWrap: { paddingHorizontal: 16, paddingBottom: 10 },
    searchCoverage: { marginTop: 6, fontFamily: font.family, fontSize: 11.5, color: colors.sub },
    paginationFooter: { alignItems: 'center', gap: 6, paddingHorizontal: 16, paddingVertical: 12 },
    sendHistoryAction: { flexDirection: 'row', marginTop: 8 },
    sendHistoryList: { maxHeight: 360 },
    sendHistoryRow: { paddingVertical: 8, gap: 4, borderBottomWidth: hairline, borderBottomColor: colors.lineSoft },
    sendHistorySubject: { fontFamily: font.family, fontSize: 13, fontWeight: '600', color: colors.ink },
    searchBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      height: 36,
      paddingHorizontal: 10,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.field,
    },
    searchInput: {
      flex: 1,
      fontFamily: font.family,
      fontSize: 13,
      color: colors.ink,
      paddingVertical: 0,
      // 去掉 web 上默认的聚焦描边，统一用容器底色表达焦点
      ...(Platform.OS === 'web' ? ({ outlineStyle: 'none' } as unknown as ViewStyle) : null),
    },
    clearBtn: { width: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.line },

    batchBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 16,
      paddingVertical: 8,
      backgroundColor: colors.accentSoft2,
      borderBottomWidth: hairline,
      borderBottomColor: colors.lineSoft,
    },
    batchCheck: { flexDirection: 'row', alignItems: 'center', gap: 6, cursor: 'pointer' },
    batchCount: { fontFamily: font.family, fontSize: 12, fontWeight: '600', color: colors.ink2, fontVariant: ['tabular-nums'] },
    batchActions: { flexDirection: 'row', alignItems: 'center', gap: 2, paddingLeft: 2 },
    batchBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      height: 26,
      paddingHorizontal: 8,
      borderRadius: radius.sm,
      cursor: 'pointer',
    },
    batchBtnText: { fontFamily: font.family, fontSize: 12, color: colors.ink2 },

    chipsRow: {
      paddingBottom: 10,
      borderBottomWidth: hairline,
      borderBottomColor: colors.lineSoft,
    },
    chips: { gap: 6, paddingHorizontal: 16, alignItems: 'center' },
    chip: {
      height: 28,
      paddingHorizontal: 11,
      borderRadius: radius.pill,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surface,
      justifyContent: 'center',
      cursor: 'pointer',
    },
    // 选中胶囊用「墨色底 + 画布色字」：浅色下是深底白字，深色下自动反成浅底深字
    chipActive: { backgroundColor: colors.ink, borderColor: colors.ink },
    chipText: { fontFamily: font.family, fontSize: 12.5, color: colors.ink2 },
    chipTextActive: { color: colors.canvas, fontWeight: '600' },

    errorBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      paddingHorizontal: 16,
      paddingVertical: 9,
      backgroundColor: colors.dangerSoft,
      borderBottomWidth: hairline,
      borderBottomColor: colors.lineSoft,
    },
    errorText: { flex: 1, fontFamily: font.family, fontSize: 12, color: colors.danger },

    // 发送成功但有副作用（例如服务器 Sent 目录写入失败）时的可关闭提示条
    noticeBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      paddingHorizontal: 16,
      paddingVertical: 9,
      backgroundColor: colors.starSoft,
      borderBottomWidth: hairline,
      borderBottomColor: colors.lineSoft,
      cursor: 'pointer',
    },
    noticeText: { flex: 1, fontFamily: font.family, fontSize: 12, color: colors.warn },
    syncSummary: { gap: 5, marginHorizontal: 16, marginBottom: 8, padding: 8, backgroundColor: colors.surfaceAlt, borderRadius: radius.sm },
    syncSummaryTime: { fontFamily: font.family, fontSize: 11.5, color: colors.sub },
    syncSummaryIssue: { fontFamily: font.family, fontSize: 11.5, color: colors.warn },
    syncSummaryAction: { alignSelf: 'flex-start', paddingVertical: 3 },
    syncSummaryLink: { fontFamily: font.family, fontSize: 11.5, color: colors.accent },

    fab: {
      position: 'absolute',
      right: 18,
      width: 52,
      height: 52,
      borderRadius: 26,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.accentFill,
      cursor: 'pointer',
      ...shadow.pop,
    },

    footerNote: {
      textAlign: 'center',
      fontFamily: font.family,
      fontSize: 11.5,
      color: colors.faint,
      paddingVertical: 16,
    },

    readerPane: { flex: 1, backgroundColor: colors.surface, minWidth: 0 },
    readerEmpty: { flex: 1, backgroundColor: colors.surfaceAlt },
  });
