/** 桌面侧边栏：品牌 / 收件箱导航 / 账号列表 / 连接状态 / 外观与设置 */
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import Icon, { type IconName } from './Icon';
import { Badge } from './Buttons';
import { avatarTint, font, fmtRelative, hairline, radius, type Palette } from '../theme';
import { useColors, useStyles, useTheme } from '../ThemeProvider';
import type { Account, Folder } from '../api';

/** 收件箱筛选：all / unread / starred / sent / drafts / acc:<id> / folder:<id> */
export type InboxFilter = 'all' | 'unread' | 'starred' | 'sent' | 'drafts' | `acc:${string}` | `folder:${string}`;

function NavRow({
  icon,
  label,
  count,
  active,
  onPress,
}: {
  icon: IconName;
  label: string;
  count?: number;
  active: boolean;
  onPress: () => void;
}) {
  const [hover, setHover] = useState(false);
  const styles = useStyles(makeStyles);
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={[
        styles.navRow,
        active ? styles.navRowActive : hover ? ({ backgroundColor: colors.hover } as ViewStyle) : null,
      ]}
    >
      <Icon name={icon} size={17} color={active ? colors.accent : colors.sub} />
      <Text
        numberOfLines={1}
        style={[styles.navLabel, active && styles.navLabelActive]}
      >
        {label}
      </Text>
      {count !== undefined && count > 0 ? (
        <Text style={[styles.navCount, active && { color: colors.accent }]}>{count}</Text>
      ) : null}
    </Pressable>
  );
}

function ComposeButton({ onPress }: { onPress: () => void }) {
  const [hover, setHover] = useState(false);
  const styles = useStyles(makeStyles);
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="写邮件"
      onPress={onPress}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={[styles.composeBtn, hover && { backgroundColor: colors.accentPressed }]}
    >
      <Icon name="pencil" size={15} color={colors.white} />
      <Text style={styles.composeText}>写邮件</Text>
    </Pressable>
  );
}

function AccountRow({
  account,
  active,
  onPress,
}: {
  account: Account;
  active: boolean;
  onPress: () => void;
}) {
  const [hover, setHover] = useState(false);
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const { mode } = useTheme();
  const tint = avatarTint(account.id, mode);
  const broken = account.status === 'error';
  const partial = account.status === 'partial';
  const syncing = account.status === 'syncing';
  const status = broken ? '，同步失败' : partial ? '，部分同步成功' : syncing ? '，同步中' : '';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`账号 ${account.name}${status}`}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={[
        styles.navRow,
        active ? styles.navRowActive : hover ? ({ backgroundColor: colors.hover } as ViewStyle) : null,
      ]}
    >
      <View style={[styles.accountDot, { backgroundColor: broken ? colors.danger : partial || syncing ? colors.warn : tint.fg }]} />
      <Text numberOfLines={1} style={[styles.navLabel, active && styles.navLabelActive]}>
        {account.name}
      </Text>
      {account.unread > 0 ? <Badge text={account.unread} /> : null}
    </Pressable>
  );
}


/** 侧边栏里的一个文件夹：支持缩进、折叠、悬停出「建子级 / 重命名 / 删除」 */
function FolderRow({
  folder,
  depth,
  hasChildren,
  collapsed,
  active,
  onPress,
  onToggle,
  onAddChild,
  onRename,
  onDelete,
}: {
  folder: Folder;
  depth: number;
  hasChildren: boolean;
  collapsed: boolean;
  active: boolean;
  onPress: () => void;
  onToggle: () => void;
  onAddChild: () => void;
  onRename: () => void;
  onDelete: () => void;
}) {
  const [hover, setHover] = useState(false);
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const unread = folder.unread ?? 0;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`文件夹 ${folder.name}${folder.lastError ? '，同步失败' : ''}`}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={[
        styles.navRow,
        { paddingLeft: 6 + depth * 13 },
        active ? styles.navRowActive : hover ? ({ backgroundColor: colors.hover } as ViewStyle) : null,
      ]}
    >
      {hasChildren ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={collapsed ? '展开子文件夹' : '折叠子文件夹'}
          hitSlop={4}
          onPress={onToggle}
          style={styles.caret}
        >
          <Icon name={collapsed ? 'chevronRight' : 'chevronDown'} size={11} color={colors.faint} />
        </Pressable>
      ) : (
        <View style={{ width: 13 }} />
      )}
      <Icon name="folder" size={14} color={active ? colors.accent : colors.sub} />
      <Text numberOfLines={1} style={[styles.navLabel, active && styles.navLabelActive]}>
        {folder.name}
      </Text>
      {folder.lastError ? <Icon name="alert" size={12} color={colors.warn} /> : null}
      {hover ? (
        <View style={styles.rowActions}>
          <Pressable accessibilityRole="button" accessibilityLabel="新建子文件夹" hitSlop={4} onPress={onAddChild} style={styles.rowAction}>
            <Icon name="folderPlus" size={12.5} color={colors.sub} />
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel="重命名文件夹" hitSlop={4} onPress={onRename} style={styles.rowAction}>
            <Icon name="pencil" size={12.5} color={colors.sub} />
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel="删除文件夹" hitSlop={4} onPress={onDelete} style={styles.rowAction}>
            <Icon name="trash" size={12.5} color={colors.sub} />
          </Pressable>
        </View>
      ) : unread > 0 ? (
        <Text style={styles.navCount}>{unread}</Text>
      ) : null}
    </Pressable>
  );
}

/** 把扁平的 path 列表排成可折叠的树：层级靠服务器分隔符数出来 */
function folderTree(folders: Folder[]) {
  const visible = folders
    .filter((f) => {
      const su = (f.specialUse || '').toLowerCase();
      // 系统文件夹（已发送/草稿/垃圾箱/垃圾邮件）顶部导航已有，归档文件夹保留在目录树中便于查阅
      if (su && su !== '\\archive') return false;
      return f.path.toUpperCase() !== 'INBOX';
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  const delimOf = (f: Folder) => f.delimiter || (f.path.includes('/') ? '/' : f.path.includes('.') ? '.' : '/');
  const depthOf = (f: Folder) => f.path.split(delimOf(f)).length - 1;
  return visible.map((f) => {
    const d = delimOf(f);
    const prefix = f.path + d;
    return {
      folder: f,
      depth: depthOf(f),
      hasChildren: visible.some((o) => o.id !== f.id && o.path.startsWith(prefix)),
    };
  });
}

export default function Sidebar({
  accounts,
  folders = [],
  filter,
  onFilter,
  total,
  unreadTotal,
  draftCount = 0,
  onCompose,
  onOpenBriefing,
  onOpenSettings,
  onOpenShortcuts,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  connected,
  syncing,
  hasSyncIssues,
  lastSyncAt,
}: {
  accounts: Account[];
  folders?: Folder[];
  onCreateFolder?: (parent?: Folder) => void;
  onRenameFolder?: (f: Folder) => void;
  onDeleteFolder?: (f: Folder) => void;
  filter: InboxFilter;
  onFilter: (f: InboxFilter) => void;
  total: number;
  unreadTotal: number;
  draftCount?: number;
  onCompose: () => void;
  onOpenBriefing?: () => void;
  onOpenSettings: () => void;
  onOpenShortcuts?: () => void;
  connected: boolean;
  syncing: boolean;
  hasSyncIssues: boolean;
  lastSyncAt: number | null;
}) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const { dark, toggle } = useTheme();
  const [settingsHover, setSettingsHover] = useState(false);
  const [shortcutHover, setShortcutHover] = useState(false);
  const [themeHover, setThemeHover] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [addHover, setAddHover] = useState(false);
  const tree = folderTree(folders);
  /** 折叠：路径以某个已折叠文件夹为前缀的行都藏起来 */
  const collapsedPrefixes = folders
    .filter((f) => collapsed[f.id])
    .map((f) => f.path + (f.delimiter || (f.path.includes('/') ? '/' : '.')));
  const canShow = (f: Folder) => !collapsedPrefixes.some((prefix) => f.path.startsWith(prefix));

  return (
    <View style={styles.rail}>
      <View style={styles.brand}>
        <View style={styles.mark}>
          <Icon name="mail" size={16} color={colors.white} strokeWidth={1.9} />
        </View>
        <View style={{ flex: 1 }}>
          <Text style={styles.brandName}>邮件助理</Text>
          <Text style={styles.brandSub}>个人邮件聚合</Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        <ComposeButton onPress={onCompose} />

        <Text style={styles.sectionLabel}>收件箱</Text>
        <NavRow
          icon="inbox"
          label="全部邮件"
          count={total}
          active={filter === 'all'}
          onPress={() => onFilter('all')}
        />
        <NavRow
          icon="unread"
          label="未读"
          count={unreadTotal}
          active={filter === 'unread'}
          onPress={() => onFilter('unread')}
        />
        <NavRow
          icon="star"
          label="星标"
          active={filter === 'starred'}
          onPress={() => onFilter('starred')}
        />
        <NavRow
          icon="send"
          label="已发送"
          active={filter === 'sent'}
          onPress={() => onFilter('sent')}
        />
        <NavRow
          icon="pencil"
          label="草稿"
          count={draftCount}
          active={filter === 'drafts'}
          onPress={() => onFilter('drafts')}
        />
        {onOpenBriefing ? (
          <NavRow
            icon="sparkle"
            label="每日晨报"
            active={false}
            onPress={onOpenBriefing}
          />
        ) : null}

        <Text style={[styles.sectionLabel, { marginTop: 18 }]}>账号</Text>
        {accounts.length === 0 ? (
          <Text style={styles.emptyHint}>还没有账号，去设置里添加</Text>
        ) : (
          accounts.map((a) => (
            <AccountRow
              key={a.id}
              account={a}
              active={filter === `acc:${a.id}`}
              onPress={() => onFilter(`acc:${a.id}`)}
            />
          ))
        )}

        <View style={styles.sectionHead}>
          <Text style={[styles.sectionLabel, { flex: 1, paddingBottom: 0, paddingTop: 0 }]}>文件夹</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新建文件夹"
            hitSlop={6}
            onPress={() => onCreateFolder?.()}
            onHoverIn={() => setAddHover(true)}
            onHoverOut={() => setAddHover(false)}
            style={styles.sectionAdd}
          >
            <Icon name="folderPlus" size={13} color={addHover ? colors.accent : colors.faint} />
          </Pressable>
        </View>
        {tree.length === 0 ? (
          <Text style={styles.emptyHint}>点上面的 + 新建一个文件夹</Text>
        ) : (
          tree
            .filter(({ folder }) => canShow(folder))
            .map(({ folder, depth, hasChildren }) => (
              <FolderRow
                key={folder.id}
                folder={folder}
                depth={depth}
                hasChildren={hasChildren}
                collapsed={!!collapsed[folder.id]}
                active={filter === `folder:${folder.id}`}
                onPress={() => onFilter(`folder:${folder.id}`)}
                onToggle={() => setCollapsed((cur) => ({ ...cur, [folder.id]: !cur[folder.id] }))}
                onAddChild={() => onCreateFolder?.(folder)}
                onRename={() => onRenameFolder?.(folder)}
                onDelete={() => onDeleteFolder?.(folder)}
              />
            ))
        )}
      </ScrollView>

      <View style={styles.footer}>
        <View style={styles.statusRow}>
          <View
            style={[
              styles.statusDot,
              { backgroundColor: !connected ? colors.danger : syncing || hasSyncIssues ? colors.warn : colors.ok },
            ]}
          />
          <Text style={styles.statusText} numberOfLines={1}>
            {!connected ? '后端未连接' : syncing ? '正在同步…' : hasSyncIssues ? '同步有异常' : '已连接'}
          </Text>
          <Text style={styles.statusTime} numberOfLines={1}>
            {lastSyncAt ? `成功于 ${fmtRelative(lastSyncAt)}` : '暂无成功记录'}
          </Text>
        </View>

        <Pressable
          accessibilityRole="switch"
          accessibilityLabel={dark ? '切换到浅色模式' : '切换到深色模式'}
          accessibilityState={{ checked: dark }}
          onPress={toggle}
          onHoverIn={() => setThemeHover(true)}
          onHoverOut={() => setThemeHover(false)}
          style={[styles.settingsRow, themeHover && ({ backgroundColor: colors.hover } as ViewStyle)]}
        >
          <Icon name={dark ? 'moon' : 'sun'} size={16} color={themeHover ? colors.ink : colors.sub} />
          <Text style={styles.settingsText}>深色模式</Text>
          <View style={[styles.track, dark && styles.trackOn]}>
            <View style={[styles.knob, dark ? { left: 15 } : { left: 2 }]} />
          </View>
        </Pressable>

        {onOpenShortcuts ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="键盘快捷键"
            onPress={onOpenShortcuts}
            onHoverIn={() => setShortcutHover(true)}
            onHoverOut={() => setShortcutHover(false)}
            style={[styles.settingsRow, shortcutHover && ({ backgroundColor: colors.hover } as ViewStyle)]}
          >
            <Icon name="keyboard" size={16} color={shortcutHover ? colors.ink : colors.sub} />
            <Text style={styles.settingsText}>快捷键</Text>
            <Text style={styles.statusTime}>?</Text>
          </Pressable>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="设置"
          onPress={onOpenSettings}
          onHoverIn={() => setSettingsHover(true)}
          onHoverOut={() => setSettingsHover(false)}
          style={[styles.settingsRow, settingsHover && ({ backgroundColor: colors.hover } as ViewStyle)]}
        >
          <Icon name="settings" size={16} color={settingsHover ? colors.ink : colors.sub} />
          <Text style={styles.settingsText}>设置与账号</Text>
        </Pressable>
      </View>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    rail: {
      width: 248,
      backgroundColor: colors.rail,
      borderRightWidth: hairline,
      borderRightColor: colors.line,
    },
    brand: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 16,
      paddingTop: 18,
      paddingBottom: 14,
    },
    mark: {
      width: 30,
      height: 30,
      borderRadius: 9,
      backgroundColor: colors.accentFill,
      alignItems: 'center',
      justifyContent: 'center',
    },
    brandName: { fontFamily: font.family, fontSize: 15, fontWeight: '700', color: colors.ink, letterSpacing: -0.1 },
    brandSub: { fontFamily: font.family, fontSize: 11, color: colors.faint, marginTop: 1 },
    composeBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 7,
      height: 34,
      borderRadius: radius.md,
      backgroundColor: colors.accentFill,
      marginBottom: 16,
      cursor: 'pointer',
    },
    composeText: { fontFamily: font.family, fontSize: 13, fontWeight: '600', color: colors.white },
    scroll: { paddingHorizontal: 10, paddingBottom: 16 },
    sectionLabel: {
      fontFamily: font.family,
      fontSize: 11,
      fontWeight: '700',
      color: colors.faint,
      letterSpacing: 0.8,
      paddingHorizontal: 8,
      paddingBottom: 6,
      paddingTop: 2,
    },
    navRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 9,
      height: 34,
      paddingHorizontal: 8,
      borderRadius: radius.md,
      cursor: 'pointer',
    },
    navRowActive: { backgroundColor: colors.accentSoft },
    navLabel: { flex: 1, fontFamily: font.family, fontSize: 13.5, color: colors.ink2 },
    navLabelActive: { color: colors.accent, fontWeight: '600' },
    navCount: { fontFamily: font.family, fontSize: 11.5, color: colors.faint, fontVariant: ['tabular-nums'] },
    caret: { width: 13, alignItems: 'center', justifyContent: 'center', cursor: 'pointer' },
    rowActions: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    rowAction: { width: 19, height: 19, alignItems: 'center', justifyContent: 'center', borderRadius: 5, cursor: 'pointer' },
    sectionHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginTop: 18,
      paddingHorizontal: 8,
      paddingBottom: 6,
      paddingTop: 2,
    },
    sectionAdd: { width: 20, height: 18, alignItems: 'center', justifyContent: 'center', borderRadius: 5, cursor: 'pointer' },
    accountDot: { width: 7, height: 7, borderRadius: 4, marginHorizontal: 5 },
    emptyHint: {
      fontFamily: font.family,
      fontSize: 12,
      color: colors.faint,
      paddingHorizontal: 8,
      paddingVertical: 6,
    },
    footer: {
      borderTopWidth: hairline,
      borderTopColor: colors.line,
      paddingHorizontal: 10,
      paddingTop: 8,
      paddingBottom: 10,
    },
    statusRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 8, paddingVertical: 5 },
    statusDot: { width: 6, height: 6, borderRadius: 3 },
    statusText: { fontFamily: font.family, fontSize: 11.5, color: colors.sub },
    statusTime: { fontFamily: font.family, fontSize: 11.5, color: colors.faint, marginLeft: 'auto' },
    settingsRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 9,
      height: 32,
      paddingHorizontal: 8,
      borderRadius: radius.md,
      cursor: 'pointer',
    },
    settingsText: { flex: 1, fontFamily: font.family, fontSize: 13, color: colors.ink2 },
    /* 小号开关：只在侧边栏出现，尺寸压到 30×16 免得抢戏 */
    track: {
      width: 30,
      height: 16,
      borderRadius: 8,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.sunken,
      justifyContent: 'center',
    },
    trackOn: { backgroundColor: colors.accentFill, borderColor: colors.accentFill },
    knob: {
      position: 'absolute',
      width: 12,
      height: 12,
      borderRadius: 6,
      backgroundColor: colors.white,
    },
  });
