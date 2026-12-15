/** 快捷键速查弹窗（按 ? 或点击侧边栏快捷键入口打开） */
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { DialogButton, DialogShell } from './Dialog';
import { font, hairline, radius, type Palette } from '../theme';
import { useStyles } from '../ThemeProvider';

const GROUPS: { title: string; items: { keys: string[]; desc: string }[] }[] = [
  {
    title: '列表浏览',
    items: [
      { keys: ['J', '↓'], desc: '下一封邮件' },
      { keys: ['K', '↑'], desc: '上一封邮件' },
      { keys: ['/'], desc: '聚焦搜索框' },
      { keys: ['Esc'], desc: '关闭弹层 / 退出多选或搜索' },
    ],
  },
  {
    title: '邮件操作',
    items: [
      { keys: ['E'], desc: '归档当前或已选邮件' },
      { keys: ['#', 'Del'], desc: '移至垃圾箱' },
      { keys: ['S'], desc: '切换星标' },
      { keys: ['U'], desc: '标为未读（Shift+U 标为已读）' },
      { keys: ['R'], desc: '回复' },
      { keys: ['A'], desc: '全部回复' },
      { keys: ['F'], desc: '转发' },
      { keys: ['C'], desc: '写新邮件' },
    ],
  },
  {
    title: '视图切换',
    items: [
      { keys: ['G', 'I'], desc: '全部收件箱' },
      { keys: ['G', 'U'], desc: '未读' },
      { keys: ['G', 'S'], desc: '星标' },
      { keys: ['G', 'T'], desc: '已发送' },
      { keys: ['G', 'D'], desc: '草稿' },
      { keys: ['G', 'B'], desc: '每日晨报' },
    ],
  },
  {
    title: '写信页',
    items: [
      { keys: ['Ctrl/⌘', 'Enter'], desc: '发送邮件' },
      { keys: ['Ctrl/⌘', 'S'], desc: '立即保存草稿' },
      { keys: ['?'], desc: '打开 / 关闭本速查面板' },
    ],
  },
];

export default function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const styles = useStyles(makeStyles);
  return (
    <DialogShell
      title="键盘快捷键"
      hint="在输入框或写信正文里打字时会自动屏蔽单键；若点击过邮件正文区域，点击列表或工具栏即可恢复键盘焦点。"
      onClose={onClose}
      footer={<DialogButton label="知道了" primary onPress={onClose} />}
    >
      <ScrollView style={styles.scroll} showsVerticalScrollIndicator={false}>
        <View style={styles.groups}>
          {GROUPS.map((g) => (
            <View key={g.title} style={styles.group}>
              <Text style={styles.groupTitle}>{g.title}</Text>
              {g.items.map((item) => (
                <View key={item.desc} style={styles.row}>
                  <Text style={styles.desc}>{item.desc}</Text>
                  <View style={styles.keys}>
                    {item.keys.map((k) => (
                      <View key={k} style={styles.kbd}>
                        <Text style={styles.kbdText}>{k}</Text>
                      </View>
                    ))}
                  </View>
                </View>
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    </DialogShell>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    scroll: { maxHeight: 380 },
    groups: { gap: 14 },
    group: { gap: 6 },
    groupTitle: {
      fontFamily: font.family,
      fontSize: 11,
      fontWeight: '700',
      color: colors.faint,
      letterSpacing: 0.4,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 4,
      borderBottomWidth: hairline,
      borderBottomColor: colors.lineSoft,
      gap: 10,
    },
    desc: { fontFamily: font.family, fontSize: 13, color: colors.ink2, flex: 1 },
    keys: { flexDirection: 'row', alignItems: 'center', gap: 5 },
    kbd: {
      paddingHorizontal: 7,
      paddingVertical: 2,
      borderRadius: radius.sm,
      backgroundColor: colors.surfaceAlt,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
    },
    kbdText: { fontFamily: font.mono, fontSize: 11, fontWeight: '600', color: colors.ink },
  });
