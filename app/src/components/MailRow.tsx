/** 邮件行：发件人头像 / 主题 / 摘要 / 时间 / 星标，未读与选中态分层 */
import { useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import Avatar from './Avatar';
import Icon from './Icon';
import type { Palette } from '../theme';
import { cleanSnippet, displayName, fmtListTime, font, hairline } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';
import type { Message } from '../api';

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 命中关键词高亮：中文分词下也只需按整串匹配即可 */
export function Highlight({
  text,
  query,
  style,
  numberOfLines,
}: {
  text: string;
  query?: string;
  style: React.ComponentProps<typeof Text>['style'];
  numberOfLines?: number;
}) {
  const styles = useStyles(makeStyles);
  const q = query?.trim();
  if (!q) {
    return (
      <Text numberOfLines={numberOfLines} style={style}>
        {text}
      </Text>
    );
  }
  const parts = text.split(new RegExp(`(${escapeRe(q)})`, 'gi'));
  return (
    <Text numberOfLines={numberOfLines} style={style}>
      {parts.map((p, i) =>
        p.toLowerCase() === q.toLowerCase() ? (
          <Text key={i} style={styles.mark}>
            {p}
          </Text>
        ) : (
          p
        ),
      )}
    </Text>
  );
}

export default function MailRow({
  message,
  accountName,
  showAccount = false,
  snippet,
  selected,
  query,
  onPress,
  onToggleStar,
  selectable = false,
  checked = false,
  onToggleCheck,
  onLongPress,
}: {
  message: Message;
  accountName: string;
  /** 多账号聚合时才在行内标注来源邮箱，单账号不啰嗦 */
  showAccount?: boolean;
  snippet?: string | null;
  selected: boolean;
  query?: string;
  onPress: () => void;
  onToggleStar: () => void;
  /** 多选模式：左侧头像位置换成勾选框，整行点击是勾选而不是打开 */
  selectable?: boolean;
  checked?: boolean;
  onToggleCheck?: () => void;
  onLongPress?: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [starHover, setStarHover] = useState(false);
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const unread = !message.seen;
  /** 已发送看「发给谁」、草稿看「哪个账号的草稿」，都比显示自己的名字有用 */
  const sender = message.listLabel || displayName(message.fromName, message.fromAddr);
  const preview = cleanSnippet(snippet);

  const bg = checked
    ? colors.accentSoft2
    : selected
      ? colors.accentSoft
      : hover
        ? colors.hover
        : unread
          ? colors.surface
          : colors.surfaceAlt;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${message.draft ? '草稿' : unread ? '未读邮件' : '已读邮件'}：${message.subject || '无主题'}`}
      accessibilityState={{ selected }}
      onPress={selectable ? onToggleCheck : onPress}
      onLongPress={onLongPress}
      delayLongPress={320}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={[styles.row, { backgroundColor: bg }]}
    >
      {selected && !selectable ? <View style={styles.selectedBar} /> : null}
      {selectable ? (
        <View style={styles.checkWrap}>
          <Icon name={checked ? 'squareCheck' : 'square'} size={19} color={checked ? colors.accent : colors.lineStrong} />
        </View>
      ) : (
        <Avatar
          name={message.draft ? accountName : message.fromName}
          addr={message.draft ? null : message.fromAddr}
          size={36}
          muted={!unread}
        />
      )}

      <View style={styles.main}>
        <View style={styles.line1}>
          {unread ? <View style={styles.unreadDot} /> : null}
          <Text numberOfLines={1} style={[styles.sender, unread ? styles.senderUnread : null]}>
            {sender}
          </Text>
          {showAccount ? (
            <Text style={styles.accTag} numberOfLines={1}>
              {accountName}
            </Text>
          ) : null}
          <Text style={[styles.time, unread ? styles.timeUnread : null]}>{fmtListTime(message.date)}</Text>
        </View>

        <View style={styles.line2}>
          <Highlight
            text={message.subject || '（无主题）'}
            query={query}
            numberOfLines={1}
            style={[styles.subject, unread ? styles.subjectUnread : null]}
          />
          {message.hasAttachments ? (
            <View style={styles.clip}>
              <Icon name="paperclip" size={12} color={colors.faint} strokeWidth={1.8} />
            </View>
          ) : null}
        </View>

        {preview ? (
          <View style={styles.line3}>
            <Highlight
              text={preview}
              query={query}
              numberOfLines={1}
              style={styles.snippet}
            />
          </View>
        ) : null}
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={message.starred ? '取消星标' : '加星标'}
        hitSlop={6}
        onPress={onToggleStar}
        onHoverIn={() => setStarHover(true)}
        onHoverOut={() => setStarHover(false)}
        style={[
          styles.starBtn,
          // 桌面端悬停才显形，减少列表噪音；触屏没有 hover，就常驻显示
          (!message.starred && !starHover && !hover && Platform.OS === 'web' ? { opacity: 0 } : null) as ViewStyle,
        ]}
      >
        <Icon
          name="star"
          size={15}
          filled={message.starred}
          color={message.starred ? colors.star : starHover ? colors.ink2 : colors.starOff}
        />
      </Pressable>
    </Pressable>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    row: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 11,
      paddingLeft: 18,
      paddingRight: 12,
      paddingVertical: 12,
      borderBottomWidth: hairline,
      borderBottomColor: colors.lineSoft,
      cursor: 'pointer',
    },
    selectedBar: {
      position: 'absolute',
      left: 0,
      top: 0,
      bottom: 0,
      width: 2.5,
      backgroundColor: colors.accent,
    },
    main: { flex: 1, gap: 2, minWidth: 0 },
    line1: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    unreadDot: { width: 5, height: 5, borderRadius: 3, backgroundColor: colors.accent },
    sender: { flex: 1, fontFamily: font.family, fontSize: 13, fontWeight: '500', color: colors.ink2 },
    senderUnread: { fontWeight: '700', color: colors.ink },
    time: { fontFamily: font.family, fontSize: 11, color: colors.faint, fontVariant: ['tabular-nums'] },
    timeUnread: { color: colors.accent, fontWeight: '600' },
    accTag: {
      fontFamily: font.family,
      fontSize: 10.5,
      color: colors.faint,
      backgroundColor: colors.hover,
      paddingHorizontal: 5,
      paddingVertical: 1,
      borderRadius: 4,
      overflow: 'hidden',
      maxWidth: 88,
    },
    line2: { flexDirection: 'row', alignItems: 'center', gap: 5 },
    subject: { flexShrink: 1, fontFamily: font.family, fontSize: 14, color: colors.sub },
    subjectUnread: { color: colors.ink, fontWeight: '600' },
    clip: { opacity: 0.9 },
    line3: { flexDirection: 'row' },
    snippet: { flex: 1, fontFamily: font.family, fontSize: 12.5, lineHeight: 18, color: colors.faint },
    mark: { color: colors.accent, fontWeight: '700', backgroundColor: colors.accentSoft2 },
    starBtn: { width: 24, height: 24, alignItems: 'center', justifyContent: 'center', alignSelf: 'center' },
    checkWrap: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
  });
