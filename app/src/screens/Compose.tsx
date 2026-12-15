/**
 * 写作器：新写 / 回复 / 转发 / 继续编辑草稿，四个入口共用同一套界面。
 *
 * 几个关键行为：
 *  - **自动存草稿**：停止输入 1.5s 后写库，关窗口/切会话不会丢内容；
 *  - **发信幂等**：已登记的发送可以从草稿恢复。只有收到明确失败结果后才为下一次发送换标识。
 *  - 关掉时有内容就顺手存一次，避免"以为自动存了其实没到时候"。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ApiError, type Account, type Api, type ContactHint, type Draft, type SendAttempt, type SendResult, type UploadRef } from '../api';
import Icon from '../components/Icon';
import RichTextEditor from '../components/RichTextEditor';
import FilePicker from '../components/FilePicker';
import { SolidButton } from '../components/Buttons';
import { font, fmtSize, hairline, radius, type Palette, type Shadows } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';
import {
  ensureWriteSlot,
  hasSignature,
  htmlToPlain,
  isBodyEmpty,
  signatureHtml,
  swapSignature,
} from '../lib/signature';
import { useShortcuts } from '../lib/useShortcuts';

export interface ComposeSeed {
  accountId?: string;
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  /** 纯文本初值（回复引文、转发原文都用它） */
  text?: string;
  /**
   * 引用部分（回复/转发）：和 text 分开传，签名才知道该插在引文**之前**。
   * 传了它就不用再把引文拼进 text 里。
   */
  quoteText?: string;
  html?: string;
  inReplyTo?: string | null;
  references?: string[];
  attachments?: UploadRef[];
  draftId?: string;
  sendAttempt?: SendAttempt;
  /** 标题：新邮件 / 回复 / 转发 */
  kind?: 'new' | 'reply' | 'forward' | 'draft';
  /** 引用原邮件时给出的提示条（例如「回复张三」） */
  context?: string;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 纯文本转编辑器 HTML（保留换行与引用缩进） */
export function plainTextToHtml(text: string): string {
  if (!text) return '';
  return `<div style="white-space:pre-wrap">${escapeHtml(text)}</div>`;
}

/** 输入框里最后一个收件人片段（用于联想） */
function lastToken(s: string): string {
  const parts = s.split(/[,;]/);
  return (parts[parts.length - 1] || '').trim();
}

function newClientKey(): string {
  // crypto.randomUUID 在 Electron / 现代浏览器 / RN(Hermes) 都有；兜底用时间戳
  try {
    return globalThis.crypto?.randomUUID?.() ?? `k-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  } catch {
    return `k-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }
}

export default function Compose({
  api,
  accounts,
  seed,
  onClose,
  onSent,
  onOpenSent,
  onOpenSettings,
  embedded = false,
}: {
  api: Api;
  accounts: Account[];
  seed: ComposeSeed;
  onClose: () => void;
  onSent: (info: { messageId: string; warning?: string; localId?: string }) => void;
  onOpenSent: () => void;
  onOpenSettings?: () => void;
  embedded?: boolean;
}) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const insets = useSafeAreaInsets();

  const sendable = useMemo(() => accounts.filter((a) => a.canSend), [accounts]);
  const initialAccountId = seed.accountId || sendable[0]?.id || accounts[0]?.id || '';
  const [accountId, setAccountId] = useState(initialAccountId);
  const [to, setTo] = useState(seed.to ?? '');
  const [cc, setCc] = useState(seed.cc ?? '');
  const [bcc, setBcc] = useState(seed.bcc ?? '');
  const [showCc, setShowCc] = useState(Boolean(seed.cc || seed.bcc));
  const [subject, setSubject] = useState(seed.subject ?? '');
  /**
   * 正文初值：
   *  - 草稿 / 上层给了 html：原样用（签名已在里面，或是用户上次改成的样子）；
   *  - 新写 / 回复 / 转发：前言 + **这个账号的签名** + 引文。
   *    签名刻意放在引文之前——回复时签名应紧跟自己写的话，落在整段引用后面
   *    等于把签名挂到别人的邮件下面。
   * 前言为空（新写、或回复还没落笔）时，签名前面要留一个空段落：
   * 否则编辑区整块都是签名，用户点不到上方，等于没地方写正文。
   * 只在挂载时算一次：之后正文归用户，程序不再插手。
   */
  const initialHtml = useMemo(() => {
    const draft = (seed.html ?? '').trim();
    if (draft) return draft;
    const lead = plainTextToHtml(seed.text ?? '');
    const quote = plainTextToHtml(seed.quoteText ?? '');
    const sig = signatureHtml(accounts.find((a) => a.id === initialAccountId)?.signature);
    return `${sig ? ensureWriteSlot(lead) : lead}${sig}${quote}`;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [html, setHtml] = useState(initialHtml);
  // 草稿的 text 是编辑器给的 innerText，比从 HTML 反推更贴近原文，优先用它
  const [text, setText] = useState(() =>
    (seed.html ?? '').trim() && seed.text ? seed.text : htmlToPlain(initialHtml),
  );
  const [attachments, setAttachments] = useState<UploadRef[]>(seed.attachments ?? []);
  const initialAttempt = seed.sendAttempt?.status === 'failed' ? null : seed.sendAttempt ?? null;
  const [attempt, setAttempt] = useState(initialAttempt);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(seed.sendAttempt?.error ?? null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [toFocus, setToFocus] = useState(false);
  const [sugg, setSugg] = useState<ContactHint[]>([]);

  const clientKey = useRef(initialAttempt?.clientKey ?? newClientKey());
  const draftId = useRef(seed.draftId ?? newClientKey());
  const sendBusy = useRef(false);
  const draftLocked = useRef(Boolean(initialAttempt));
  const saveQueue = useRef<Promise<Draft | undefined>>(Promise.resolve(undefined));
  const mounted = useRef(true);
  const dirty = useRef(false);
  const initedRef = useRef(false);

  const account = accounts.find((a) => a.id === accountId);

  // ---------- 换发件账号 → 换签名 ----------
  // 只在用户真的切了账号时动手；初次挂载的签名已经在 initialHtml 里了。
  // 位置原地替换，所以回复时签名仍然停在引文上方。
  const sigOwner = useRef(initialAccountId);
  useEffect(() => {
    if (sigOwner.current === accountId) return;
    sigOwner.current = accountId;
    const sig = accounts.find((a) => a.id === accountId)?.signature ?? null;
    const next = swapSignature(html, sig);
    if (next === html) return;
    setHtml(next);
    setText(htmlToPlain(next));
    // html 故意不进依赖：它每次输入都变，进来就等于每敲一个字都重算签名
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, accounts]);

  // ---------- 收件人联想 ----------
  useEffect(() => {
    const q = lastToken(to);
    if (!toFocus || q.length < 1) {
      setSugg([]);
      return;
    }
    const timer = setTimeout(() => {
      void api
        .contacts(q)
        .then((r) => setSugg(r.items.slice(0, 6)))
        .catch(() => setSugg([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [to, toFocus, api]);

  function pickSuggestion(c: ContactHint) {
    const parts = to.split(/([,;])/);
    // 去掉最后一个片段，替换成选中的人
    const lastIdx = parts.length - 1;
    const head = parts.slice(0, Math.max(0, lastIdx)).join('').replace(/[,;]\s*$/, '');
    const label = c.name ? `${c.name} <${c.address}>` : c.address;
    setTo(head ? `${head}, ${label}, ` : `${label}, `);
    setSugg([]);
    dirty.current = true;
  }

  // ---------- 自动存草稿 ----------
  const saveDraft = useCallback(
    (explicit = false, forSend = false) => {
      const pending = saveQueue.current.then(async () => {
        if (!accountId || draftLocked.current || (sendBusy.current && !forSend)) return undefined;
        const hasContent = Boolean(to.trim() || subject.trim() || text.trim() || attachments.length);
        if (!hasContent) return undefined;
        try {
          const saved = await api.saveDraft({
            id: draftId.current,
            accountId,
            to,
            cc,
            bcc,
            subject,
            text,
            html,
            inReplyTo: seed.inReplyTo ?? null,
            references: seed.references ?? [],
            attachments,
          });
          dirty.current = false;
          if (mounted.current) {
            setSavedAt(Date.now());
            if (explicit) onClose();
          }
          return saved;
        } catch (e) {
          if ((explicit || forSend) && mounted.current) setError(e instanceof Error ? e.message : String(e));
          return undefined;
        }
      });
      saveQueue.current = pending;
      return pending;
    },
    [api, accountId, to, cc, bcc, subject, text, html, attachments, seed.inReplyTo, seed.references, onClose],
  );

  useEffect(() => {
    // 首次挂载不算修改
    if (!initedRef.current) {
      initedRef.current = true;
      return;
    }
    dirty.current = true;
    const timer = setTimeout(() => {
      if (dirty.current) void saveDraft();
    }, 1500);
    return () => clearTimeout(timer);
  }, [to, cc, bcc, subject, text, html, attachments, accountId, saveDraft]);

  /**
   * 被上层直接卸载（切导航、点别的邮件）时补存一次：
   * 自动存草稿的定时器还没到点就被拆掉，最后那几个字会丢。
   * 用 ref 拿最新的 saveDraft，避免把它放进依赖里导致每次输入都触发。
   */
  const saveRef = useRef(saveDraft);
  saveRef.current = saveDraft;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (dirty.current && !sendBusy.current && !draftLocked.current) void saveRef.current();
    };
  }, []);

  // ---------- 附件 ----------
  async function onPicked(files: File[]) {
    setUploading(true);
    setError(null);
    try {
      const added: UploadRef[] = [];
      for (const f of files) {
        if (f.size > 25 * 1024 * 1024) {
          setError(`${f.name} 超过 25MB，换个小一点的或改用网盘链接`);
          continue;
        }
        added.push(await api.uploadAttachment({ name: f.name, type: f.type || 'application/octet-stream', blob: f }));
      }
      if (added.length) setAttachments((prev) => [...prev, ...added]);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  }

  // ---------- 发送 ----------
  function showSent(info: Pick<SendResult, 'messageId' | 'warning' | 'copy'>) {
    dirty.current = false;
    draftLocked.current = true;
    const warning = [info.copy?.warning, info.warning].filter(Boolean).join(' ');
    if (mounted.current) onSent({ messageId: info.messageId, warning: warning || undefined, localId: info.copy?.localId });
  }

  async function refreshSendAttempt(key: string, fallback?: string) {
    try {
      const latest = await api.sendAttempt(key);
      if (latest?.status === 'sent' && latest.messageId) {
        showSent({ ...latest, messageId: latest.messageId });
        return;
      }
      const blocked = latest?.status === 'sending' || latest?.status === 'unknown';
      draftLocked.current = blocked;
      clientKey.current = latest?.status === 'failed' ? newClientKey() : key;
      if (mounted.current) {
        setAttempt(blocked ? latest : null);
        setError(latest?.status === 'failed' ? latest.error : fallback ?? null);
      }
    } catch {
      draftLocked.current = true;
      clientKey.current = key;
      if (mounted.current) {
        setAttempt((previous) => previous ?? { clientKey: key, status: 'unknown', messageId: null, error: null });
        setError('暂时无法查询发送结果，请稍后再查。');
      }
    }
  }

  async function checkSendAttempt() {
    if (sendBusy.current) return;
    sendBusy.current = true;
    setSending(true);
    try {
      await refreshSendAttempt(clientKey.current);
    } finally {
      sendBusy.current = false;
      if (mounted.current) setSending(false);
    }
  }

  async function doSend() {
    if (sendBusy.current || draftLocked.current) return;
    setError(null);
    if (!accountId) {
      setError('先选一个发件账号');
      return;
    }
    if (!to.trim()) {
      setError('还没填收件人');
      return;
    }
    if (isBodyEmpty(html)) {
      setError('正文还是空的：在签名上方写点内容（签名本身不算正文）');
      return;
    }
    sendBusy.current = true;
    setSending(true);
    try {
      // 草稿和暂存附件先保存，发送标识由服务端与该草稿关联。
      const saved = await saveDraft(false, true);
      if (!saved) return;
      // 纯文本部分：有签名时用 htmlToPlain 反推，签名前会带上 `-- ` 分隔行（纯文本客户端的惯例）；
      // 没有签名就沿用编辑器给的 innerText，不必冒险从 HTML 反推用户的排版
      const plain = hasSignature(html) ? htmlToPlain(html) : text;
      const res = await api.send({
        accountId,
        clientKey: clientKey.current,
        draftId: saved.id,
        draftUpdatedAt: saved.updatedAt,
        to,
        cc,
        bcc,
        subject,
        text: plain,
        html,
        inReplyTo: seed.inReplyTo ?? null,
        references: seed.references ?? [],
        attachments,
      });
      showSent(res);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await refreshSendAttempt(e instanceof ApiError && e.sendClientKey ? e.sendClientKey : clientKey.current, msg);
    } finally {
      sendBusy.current = false;
      if (mounted.current) setSending(false);
    }
  }

  async function close() {
    if (sendBusy.current) return;
    if (dirty.current && !draftLocked.current) await saveDraft();
    onClose();
  }

  useShortcuts(
    {
      inInput: {
        'Mod+Enter': () => {
          void doSend();
        },
        'Mod+s': () => {
          void saveDraft(true);
        },
        Escape: () => {
          void close();
        },
      },
      keys: {
        Escape: () => {
          void close();
        },
      },
    },
    !attempt && !sending,
  );

  /**
   * 手动插入签名：用户把签名删了、或打开的是签名功能上线前的老草稿时用。
   * 已经有签名块就按设置里的最新内容替换（相当于「恢复默认签名」）。
   */
  function insertSig() {
    const sig = account?.signature;
    if (!sig) {
      setError('这个账号还没设签名，去「设置 → 邮箱账号」里点签名按钮加一个');
      return;
    }
    setError(null);
    const next = swapSignature(html, sig);
    setHtml(next);
    setText(htmlToPlain(next));
    dirty.current = true;
  }

  const title =
    seed.kind === 'reply' ? '回复' : seed.kind === 'forward' ? '转发' : seed.draftId ? '草稿' : '新邮件';

  if (attempt || sending) {
    return (
      <View style={[styles.page, embedded ? null : { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            <Text style={styles.title}>{attempt?.status === 'sent' ? '邮件服务器已接收' : attempt?.status === 'unknown' ? '发送结果待确认' : '发送中'}</Text>
          </View>
          <Pressable accessibilityRole="button" accessibilityLabel="关闭写作器" disabled={sending} onPress={() => void close()} style={styles.closeBtn}>
            <Icon name="close" size={16} color={colors.sub} />
          </Pressable>
        </View>
        <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
          <Text style={styles.title} selectable>{subject || '（无主题）'}</Text>
          <Text style={styles.context} selectable>{to}</Text>
          <Text style={styles.fieldLabel}>
            {error || attempt?.error || attempt?.copy?.warning ||
              (attempt ? '可以查询发送状态，或到「已发送」中检查这封邮件。' : '正在保存草稿并提交邮件。')}
          </Text>
          {attempt?.messageId ? <Text style={styles.context} selectable>{attempt.messageId}</Text> : null}
          <Text style={styles.input} selectable>{text}</Text>
        </ScrollView>
        {attempt ? (
          <View style={styles.footer}>
            <Pressable accessibilityRole="button" onPress={onOpenSent} style={styles.saveDraftBtn}>
              <Text style={styles.saveDraftText}>查看已发送</Text>
            </Pressable>
            <SolidButton label="查询发送状态" busy={sending} onPress={() => void checkSendAttempt()} />
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View style={[styles.page, embedded ? null : { paddingTop: insets.top }]}>
      <View style={[styles.header, embedded && { minHeight: 56 }]}>
        <View style={styles.headerLeft}>
          <Text style={styles.title}>{title}</Text>
          {seed.context ? (
            <Text style={styles.context} numberOfLines={1}>
              {seed.context}
            </Text>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭写作器"
          onPress={() => void close()}
          style={styles.closeBtn}
        >
          <Icon name="close" size={16} color={colors.sub} />
        </Pressable>
      </View>

      <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent} keyboardShouldPersistTaps="handled">
        {/* 发件账号 */}
        <View style={styles.fieldRow}>
          <Text style={styles.fieldLabel}>发件</Text>
          <View style={styles.accounts}>
            {accounts.map((a) => {
              const active = a.id === accountId;
              const canSend = Boolean(a.canSend);
              return (
                <Pressable
                  key={a.id}
                  accessibilityRole="button"
                  accessibilityLabel={`用 ${a.name} 发送`}
                  onPress={() => {
                    setAccountId(a.id);
                    dirty.current = true;
                  }}
                  style={[
                    styles.accountChip,
                    active && styles.accountChipActive,
                    !canSend && { opacity: 0.5 },
                  ]}
                >
                  <Text style={[styles.accountChipText, active && styles.accountChipTextActive]} numberOfLines={1}>
                    {a.fromName || a.name}
                  </Text>
                  {!canSend ? <Text style={styles.accountChipWarn}>未配发信</Text> : null}
                </Pressable>
              );
            })}
          </View>
        </View>

        {account && !account.canSend ? (
          <View style={styles.warnBar}>
            <Icon name="alert" size={13} color={colors.warn} />
            <Text style={styles.warnText}>
              这个账号还没配置 SMTP，发不出去。
              {onOpenSettings ? (
                <Text style={styles.warnLink} onPress={onOpenSettings}>
                  {' '}
                  去设置里补上
                </Text>
              ) : null}
            </Text>
          </View>
        ) : null}

        {/* 收件人 */}
        <View style={styles.fieldRow}>
          <Text style={styles.fieldLabel}>收件人</Text>
          <View style={{ flex: 1 }}>
            <TextInput
              style={styles.input}
              value={to}
              onChangeText={setTo}
              onFocus={() => setToFocus(true)}
              onBlur={() => setTimeout(() => setToFocus(false), 150)}
              placeholder="a@b.com，多个用逗号分隔"
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoCorrect={false}
              accessibilityLabel="收件人"
            />
            {sugg.length > 0 ? (
              <View style={styles.suggBox}>
                {sugg.map((c) => (
                  <Pressable
                    key={c.address}
                    accessibilityRole="button"
                    accessibilityLabel={`选择 ${c.address}`}
                    onPress={() => pickSuggestion(c)}
                    style={styles.suggRow}
                  >
                    <Text style={styles.suggName} numberOfLines={1}>
                      {c.name || c.address}
                    </Text>
                    {c.name ? (
                      <Text style={styles.suggAddr} numberOfLines={1}>
                        {c.address}
                      </Text>
                    ) : null}
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="显示抄送密送"
            onPress={() => setShowCc((v) => !v)}
            style={styles.ccToggle}
          >
            <Text style={styles.ccToggleText}>{showCc ? '收起' : '抄送/密送'}</Text>
          </Pressable>
        </View>

        {showCc ? (
          <>
            <View style={styles.fieldRow}>
              <Text style={styles.fieldLabel}>抄送</Text>
              <TextInput
                style={styles.input}
                value={cc}
                onChangeText={setCc}
                placeholder="可选"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel="抄送"
              />
            </View>
            <View style={styles.fieldRow}>
              <Text style={styles.fieldLabel}>密送</Text>
              <TextInput
                style={styles.input}
                value={bcc}
                onChangeText={setBcc}
                placeholder="可选，收件人看不到"
                placeholderTextColor={colors.faint}
                autoCapitalize="none"
                autoCorrect={false}
                accessibilityLabel="密送"
              />
            </View>
          </>
        ) : null}

        <View style={styles.fieldRow}>
          <Text style={styles.fieldLabel}>主题</Text>
          <TextInput
            style={styles.input}
            value={subject}
            onChangeText={setSubject}
            placeholder="邮件主题"
            placeholderTextColor={colors.faint}
            accessibilityLabel="主题"
          />
        </View>

        <View style={styles.editorWrap}>
          <RichTextEditor
            initialHtml={html}
            onChange={(nextHtml, nextText) => {
              setHtml(nextHtml);
              setText(nextText);
            }}
            placeholder="写点什么…"
            autoFocus={seed.kind === 'reply' || seed.kind === 'forward'}
            minHeight={180}
          />
        </View>

        {attachments.length > 0 ? (
          <View style={styles.attachments}>
            {attachments.map((a) => (
              <View key={a.uploadId} style={styles.attachment}>
                <Icon name="paperclip" size={13} color={colors.faint} />
                <Text style={styles.attachmentName} numberOfLines={1}>
                  {a.storedName || a.filename}
                </Text>
                <Text style={styles.attachmentSize}>{a.size ? fmtSize(a.size) : ''}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`移除附件 ${a.filename}`}
                  onPress={() => setAttachments((prev) => prev.filter((x) => x.uploadId !== a.uploadId))}
                  hitSlop={6}
                >
                  <Icon name="close" size={12} color={colors.faint} strokeWidth={2} />
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
      </ScrollView>

      {error ? (
        <View style={styles.errorBar}>
          <Icon name="alert" size={14} color={colors.danger} />
          <Text style={styles.errorText} numberOfLines={3}>
            {error}
          </Text>
        </View>
      ) : null}

      <View style={styles.footer}>
        <View style={styles.footerLeft}>
          <FilePicker onPicked={(f) => void onPicked(f)} disabled={uploading || sending} />
          {uploading ? <ActivityIndicator size="small" color={colors.sub} /> : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="插入签名"
            onPress={insertSig}
            style={styles.sigBtn}
          >
            <Icon name="pencil" size={12} color={colors.sub} />
            <Text style={styles.sigBtnText}>{account?.signature ? '签名' : '加签名'}</Text>
          </Pressable>
          <Text style={styles.savedHint}>
            {savedAt ? `草稿已保存 ${new Date(savedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : ''}
          </Text>
        </View>
        <View style={styles.footerRight}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="保存草稿"
            onPress={() => void saveDraft(true)}
            disabled={sending}
            style={styles.saveDraftBtn}
          >
            <Text style={styles.saveDraftText}>存草稿</Text>
          </Pressable>
          <SolidButton
            label={sending ? '发送中' : '发送'}
            icon="send"
            busy={sending}
            disabled={sending || !account?.canSend || uploading}
            onPress={() => void doSend()}
          />
        </View>
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette, shadow: Shadows) =>
  StyleSheet.create({
    page: { flex: 1, backgroundColor: colors.surface },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      minHeight: 52,
      paddingHorizontal: 16,
      borderBottomWidth: hairline,
      borderBottomColor: colors.lineSoft,
    },
    headerLeft: { flexDirection: 'row', alignItems: 'baseline', gap: 8, flex: 1, minWidth: 0 },
    title: { fontFamily: font.family, fontSize: 15, fontWeight: '700', color: colors.ink, letterSpacing: -0.2 },
    context: { fontFamily: font.family, fontSize: 11.5, color: colors.faint, flexShrink: 1 },
    closeBtn: {
      width: 28,
      height: 28,
      borderRadius: radius.sm,
      alignItems: 'center',
      justifyContent: 'center',
      cursor: 'pointer',
    },

    body: { flex: 1 },
    bodyContent: { paddingHorizontal: 16, paddingTop: 8, paddingBottom: 18 },

    fieldRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 7 },
    fieldLabel: { width: 48, fontFamily: font.family, fontSize: 12, color: colors.sub, fontWeight: '600' },
    input: {
      flex: 1,
      height: 32,
      paddingHorizontal: 0,
      fontFamily: font.family,
      fontSize: 13.5,
      color: colors.ink,
      borderBottomWidth: hairline,
      borderBottomColor: colors.lineSoft,
    },
    ccToggle: { paddingHorizontal: 6, paddingVertical: 4, cursor: 'pointer' },
    ccToggleText: { fontFamily: font.family, fontSize: 11.5, color: colors.sub },

    accounts: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, flex: 1 },
    accountChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      height: 26,
      paddingHorizontal: 9,
      borderRadius: radius.pill,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surface,
      cursor: 'pointer',
    },
    accountChipActive: { backgroundColor: colors.accentSoft, borderColor: colors.accentSoft2 },
    accountChipText: { fontFamily: font.family, fontSize: 12, color: colors.ink2, maxWidth: 160 },
    accountChipTextActive: { color: colors.accent, fontWeight: '600' },
    accountChipWarn: { fontFamily: font.family, fontSize: 10, color: colors.warn },

    suggBox: {
      marginTop: 4,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surface,
      overflow: 'hidden',
      ...shadow.pop,
    },
    suggRow: { paddingHorizontal: 10, paddingVertical: 7, cursor: 'pointer' },
    suggName: { fontFamily: font.family, fontSize: 12.5, color: colors.ink },
    suggAddr: { fontFamily: font.family, fontSize: 11, color: colors.faint },

    editorWrap: {
      marginTop: 6,
      paddingHorizontal: 10,
      paddingTop: 4,
      borderWidth: hairline,
      borderColor: colors.line,
      borderRadius: radius.md,
      backgroundColor: colors.field,
      minHeight: 220,
      flexDirection: 'column',
    },

    attachments: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 12 },
    attachment: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      height: 34,
      paddingHorizontal: 10,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surfaceAlt,
      maxWidth: 320,
    },
    attachmentName: { fontFamily: font.family, fontSize: 12, color: colors.ink, maxWidth: 180 },
    attachmentSize: { fontFamily: font.family, fontSize: 10.5, color: colors.faint },

    warnBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      paddingVertical: 8,
      paddingHorizontal: 10,
      marginTop: 4,
      borderRadius: radius.md,
      backgroundColor: colors.field,
    },
    warnText: { flex: 1, fontFamily: font.family, fontSize: 11.5, color: colors.warn, lineHeight: 16 },
    warnLink: { color: colors.accent, fontWeight: '600' },

    errorBar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      paddingHorizontal: 16,
      paddingVertical: 9,
      backgroundColor: colors.dangerSoft,
      borderTopWidth: hairline,
      borderTopColor: colors.lineSoft,
    },
    errorText: { flex: 1, fontFamily: font.family, fontSize: 12, color: colors.danger, lineHeight: 17 },

    footer: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderTopWidth: hairline,
      borderTopColor: colors.lineSoft,
    },
    footerLeft: { flexDirection: 'row', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 },
    footerRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    savedHint: { fontFamily: font.family, fontSize: 11, color: colors.faint },
    sigBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      height: 26,
      paddingHorizontal: 8,
      borderRadius: radius.sm,
      borderWidth: hairline,
      borderColor: colors.line,
      cursor: 'pointer',
    },
    sigBtnText: { fontFamily: font.family, fontSize: 11.5, color: colors.sub },
    saveDraftBtn: { height: 34, paddingHorizontal: 12, justifyContent: 'center', cursor: 'pointer' },
    saveDraftText: { fontFamily: font.family, fontSize: 13, color: colors.sub, fontWeight: '600' },
  });
