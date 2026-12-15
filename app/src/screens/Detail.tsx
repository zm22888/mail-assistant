/** 阅读页：正文（懒加载）+ 星标 / 标记未读 + 附件；桌面端作为右侧阅读栏使用 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Api, type MessageDetail } from '../api';
import MailBody from '../components/MailBody';
import AttachmentList from '../components/AttachmentList';
import Avatar from '../components/Avatar';
import Icon from '../components/Icon';
import EmptyState from '../components/EmptyState';
import { SkeletonBlock } from '../components/Skeleton';
import { displayName, fmtFullTime, font, hairline, radius, type Palette } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';

export default function Detail({
  api,
  messageId,
  onBack,
  onUpdated,
  pane = false,
  accountName,
  onReply,
  onReplyAll,
  onForward,
  onArchived,
  onDeleted,
  onLoaded,
}: {
  api: Api;
  messageId: string;
  onBack?: () => void;
  /** 已读/星标变化回传列表，避免列表与阅读栏不一致 */
  onUpdated?: (patch: { seen?: boolean; starred?: boolean }) => void;
  /** true = 桌面右侧阅读栏（无返回按钮、自带边框） */
  pane?: boolean;
  accountName?: string;
  /** 回复 / 转发：由上层打开写作器 */
  onReply?: (m: MessageDetail) => void;
  /** 全部回复：收件人有多个或带抄送时才显示 */
  onReplyAll?: (m: MessageDetail) => void;
  onForward?: (m: MessageDetail) => void;
  /** 归档成功后通知上层更新列表与选中项 */
  onArchived?: (id: string) => void;
  /** 删除成功（已移到服务器垃圾箱）后通知上层关掉阅读栏并刷新列表 */
  onDeleted?: (id: string) => void;
  /** 正文加载完成后通知上层，供桌面快捷键回复/转发使用 */
  onLoaded?: (m: MessageDetail | null) => void;
}) {
  const [msg, setMsg] = useState<MessageDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const insets = useSafeAreaInsets();
  const styles = useStyles(makeStyles);
  const colors = useColors();
  /** 用 ref 持有回调：避免父组件每次渲染都让 load 身份变化，导致重复拉取正文 */
  const updatedRef = useRef(onUpdated);
  updatedRef.current = onUpdated;
  const loadedRef = useRef(onLoaded);
  loadedRef.current = onLoaded;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const m = await api.message(messageId);
      setMsg(m);
      loadedRef.current?.(m);
      if (!m.seen) {
        try {
          await api.patchMessage(m.id, { seen: true });
          const seenMsg = { ...m, seen: true };
          setMsg(seenMsg);
          loadedRef.current?.(seenMsg);
          updatedRef.current?.({ seen: true });
        } catch {
          /* 标记已读失败不影响阅读 */
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      loadedRef.current?.(null);
    } finally {
      setLoading(false);
    }
  }, [api, messageId]);

  useEffect(() => {
    setMsg(null);
    loadedRef.current?.(null);
    void load();
    return () => {
      loadedRef.current?.(null);
    };
  }, [load]);

  async function toggleStar() {
    if (!msg) return;
    const next = !msg.starred;
    setMsg({ ...msg, starred: next });
    onUpdated?.({ starred: next });
    try {
      const r = await api.patchMessage(msg.id, { starred: next });
      if (r.warning) setMsg((cur) => (cur ? { ...r.message, attachments: cur.attachments } : cur));
    } catch {
      setMsg((cur) => (cur ? { ...cur, starred: !next } : cur));
      onUpdated?.({ starred: !next });
    }
  }

  async function toggleSeen() {
    if (!msg) return;
    const next = !msg.seen;
    setMsg({ ...msg, seen: next });
    onUpdated?.({ seen: next });
    try {
      await api.patchMessage(msg.id, { seen: next });
    } catch {
      setMsg((cur) => (cur ? { ...cur, seen: !next } : cur));
      onUpdated?.({ seen: !next });
    }
  }

  const [deleting, setDeleting] = useState(false);
  const [archiving, setArchiving] = useState(false);

  /** 归档一封：服务器上移到归档文件夹，成功后通知上层 */
  async function archiveMessage() {
    if (!msg || archiving || deleting) return;
    setArchiving(true);
    try {
      const r = await api.archiveMessage(msg.id);
      if (!r.ok && r.warning) {
        setError(r.warning);
        return;
      }
      onArchived?.(msg.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setArchiving(false);
    }
  }

  /** 删一封：服务器上移到垃圾箱，成功后让上层收掉阅读栏 */
  async function removeMessage() {
    if (!msg || deleting || archiving) return;
    setDeleting(true);
    try {
      await api.deleteMessage(msg.id);
      onDeleted?.(msg.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setDeleting(false);
    }
  }

  const header = (
    <View style={[styles.header, pane ? { minHeight: 56 } : { paddingTop: 10 + insets.top }]}>
      {onBack ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回列表"
          onPress={onBack}
          style={styles.backBtn}
        >
          <Icon name="back" size={17} color={colors.accent} />
          <Text style={styles.backText}>返回</Text>
        </Pressable>
      ) : (
        <View style={styles.headerTitleWrap}>
          <Icon name="inbox" size={14} color={colors.faint} />
          <Text style={styles.headerTitle} numberOfLines={1}>
            {accountName ?? '阅读'}
          </Text>
        </View>
      )}

      <View style={styles.headerActions}>
        {msg ? (
          <>
            {onReply ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="回复"
                onPress={() => onReply(msg)}
                style={styles.actionBtn}
              >
                <Icon name="reply" size={16} color={colors.sub} />
                <Text style={styles.actionText}>回复</Text>
              </Pressable>
            ) : null}
            {onReplyAll && (msg.ccAddrs || (msg.toAddrs || '').includes(',')) ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="全部回复"
                onPress={() => onReplyAll(msg)}
                style={styles.actionBtn}
              >
                <Icon name="reply" size={16} color={colors.sub} />
                <Text style={styles.actionText}>全部回复</Text>
              </Pressable>
            ) : null}
            {onForward ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="转发"
                onPress={() => onForward(msg)}
                style={styles.actionBtn}
              >
                <Icon name="forward" size={16} color={colors.sub} />
                <Text style={styles.actionText}>转发</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={msg.seen ? '标记为未读' : '标记为已读'}
              onPress={() => void toggleSeen()}
              style={styles.actionBtn}
            >
              <Icon name="unread" size={16} color={msg.seen ? colors.sub : colors.accent} />
              <Text style={[styles.actionText, !msg.seen && { color: colors.accent }]}>
                {msg.seen ? '标为未读' : '标为已读'}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={msg.starred ? '取消星标' : '加星标'}
              onPress={() => void toggleStar()}
              style={[styles.actionBtn, msg.starred && { backgroundColor: colors.starSoft }]}
            >
              <Icon name="star" size={16} filled={msg.starred} color={msg.starred ? colors.star : colors.sub} />
              <Text style={[styles.actionText, msg.starred && { color: colors.warn }]}>
                {msg.starred ? '已星标' : '星标'}
              </Text>
            </Pressable>
            {onArchived && !msg.draft ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="归档邮件"
                disabled={archiving || deleting}
                onPress={() => void archiveMessage()}
                style={[styles.actionBtn, archiving && { opacity: 0.5 }]}
              >
                <Icon name="archive" size={16} color={colors.sub} />
                <Text style={styles.actionText}>{archiving ? '归档中' : '归档'}</Text>
              </Pressable>
            ) : null}
            {onDeleted && !msg.draft ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="删除邮件"
                disabled={deleting || archiving}
                onPress={() => void removeMessage()}
                style={[styles.actionBtn, deleting && { opacity: 0.5 }]}
              >
                <Icon name="trash" size={16} color={colors.sub} />
                <Text style={styles.actionText}>{deleting ? '删除中' : '删除'}</Text>
              </Pressable>
            ) : null}
          </>
        ) : null}
      </View>
    </View>
  );

  if (loading && !msg) {
    return (
      <View style={[styles.page, pane && styles.pagePane]}>
        {header}
        <View style={styles.loadingWrap}>
          <SkeletonBlock height={22} width="72%" />
          <View style={{ flexDirection: 'row', gap: 10, alignItems: 'center', marginTop: 18 }}>
            <SkeletonBlock width={38} height={38} style={{ borderRadius: 19 }} />
            <View style={{ gap: 7, flex: 1 }}>
              <SkeletonBlock height={11} width="36%" />
              <SkeletonBlock height={10} width="56%" />
            </View>
          </View>
          <View style={{ gap: 10, marginTop: 26 }}>
            <SkeletonBlock height={11} width="94%" />
            <SkeletonBlock height={11} width="88%" />
            <SkeletonBlock height={11} width="91%" />
            <SkeletonBlock height={11} width="64%" />
          </View>
          <View style={styles.loadingHint}>
            <ActivityIndicator size="small" color={colors.accent} />
            <Text style={styles.loadingText}>正在从服务器拉取正文…</Text>
          </View>
        </View>
      </View>
    );
  }

  if (error || !msg) {
    return (
      <View style={[styles.page, pane && styles.pagePane]}>
        {header}
        <EmptyState
          icon="alert"
          title="正文加载失败"
          hint={error ?? '未知错误'}
          action={{ label: '重试', onPress: () => void load(), icon: 'sync' }}
        />
      </View>
    );
  }

  const from = displayName(msg.fromName, msg.fromAddr);
  const addr = msg.fromAddr && msg.fromAddr !== from ? msg.fromAddr : '';

  return (
    <View style={[styles.page, pane && styles.pagePane]}>
      {header}

      <View style={styles.meta}>
        <Text style={styles.subject} selectable>
          {msg.subject || '（无主题）'}
        </Text>

        <View style={styles.senderRow}>
          <Avatar name={msg.fromName} addr={msg.fromAddr} size={38} />
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={styles.senderName} numberOfLines={1}>
              {from}
            </Text>
            <Text style={styles.senderMeta} numberOfLines={1}>
              {addr ? `${addr} · ` : ''}
              {fmtFullTime(msg.date)}
            </Text>
          </View>
        </View>

        {msg.toAddrs ? (
          <Text style={styles.toAddrs} numberOfLines={1}>
            发给 {msg.toAddrs}
          </Text>
        ) : null}
      </View>

      {msg.attachments?.length ? (
        <View style={styles.attachWrap}>
          <View style={styles.attachHead}>
            <Icon name="paperclip" size={13} color={colors.sub} />
            <Text style={styles.attachTitle}>附件 · {msg.attachments.length}</Text>
          </View>
          <AttachmentList api={api} attachments={msg.attachments} />
        </View>
      ) : null}

      <View style={styles.bodyCard}>
        <MailBody html={msg.bodyHtml ?? null} text={msg.bodyText ?? null} />
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    page: { flex: 1, backgroundColor: colors.surface },
    pagePane: {
      borderLeftWidth: hairline,
      borderLeftColor: colors.line,
    },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      minHeight: 48,
      paddingHorizontal: 14,
      borderBottomWidth: hairline,
      borderBottomColor: colors.lineSoft,
      gap: 10,
    },
    headerTitleWrap: { flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1 },
    headerTitle: { fontFamily: font.family, fontSize: 13, color: colors.sub, flex: 1 },
    headerActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    actionBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      height: 28,
      paddingHorizontal: 9,
      borderRadius: radius.md,
      cursor: 'pointer',
    },
    actionText: { fontFamily: font.family, fontSize: 12, fontWeight: '600', color: colors.sub },
    backBtn: { flexDirection: 'row', alignItems: 'center', gap: 2, paddingVertical: 6, cursor: 'pointer' },
    backText: { fontFamily: font.family, fontSize: 14, color: colors.accent, fontWeight: '600' },

    meta: { paddingHorizontal: 22, paddingTop: 18, paddingBottom: 14, gap: 10 },
    subject: { fontFamily: font.family, fontSize: 21, lineHeight: 29, fontWeight: '700', color: colors.ink, letterSpacing: -0.3 },
    senderRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 2 },
    senderName: { fontFamily: font.family, fontSize: 13.5, fontWeight: '600', color: colors.ink },
    senderMeta: { fontFamily: font.family, fontSize: 12, color: colors.faint },
    toAddrs: { fontFamily: font.family, fontSize: 12, color: colors.faint },

    attachWrap: {
      paddingHorizontal: 22,
      paddingBottom: 14,
      gap: 8,
    },
    attachHead: { flexDirection: 'row', alignItems: 'center', gap: 5 },
    attachTitle: { fontFamily: font.family, fontSize: 12, fontWeight: '600', color: colors.sub },

    bodyCard: {
      flex: 1,
      borderTopWidth: hairline,
      borderTopColor: colors.line,
      overflow: 'hidden',
      backgroundColor: colors.surface,
    },

    loadingWrap: { padding: 22 },
    loadingHint: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 28 },
    loadingText: { fontFamily: font.family, fontSize: 12.5, color: colors.faint },
  });
