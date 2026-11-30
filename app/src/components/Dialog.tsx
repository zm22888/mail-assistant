/**
 * 通用弹层：新建/重命名文件夹、删除确认、选择移动目标都复用这一套。
 *
 * 用 RN 的 Modal（web 端由 react-native-web 渲染成全屏遮罩），
 * 这样三端行为一致，也不用在每个父容器里计算绝对定位。
 */
import { useState } from 'react';
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, type ViewStyle } from 'react-native';
import { font, hairline, radius, type Palette, type Shadows } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';

/** 弹层骨架：其它模块（如账号导入导出）也复用这套外观 */
export function DialogShell({
  title,
  hint,
  children,
  footer,
  onClose,
  maxWidth,
}: {
  title: string;
  hint?: string;
  children?: React.ReactNode;
  footer: React.ReactNode;
  onClose: () => void;
  /** 默认 400；导入导出这类要展示大段 JSON 的弹层可以放宽 */
  maxWidth?: number;
}) {
  const styles = useStyles(makeStyles);
  return (
    <Modal transparent visible animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel="关闭弹层">
        {/* 拦住冒泡：点卡片本体不应该关掉弹层 */}
        <Pressable style={[styles.card, maxWidth ? { maxWidth } : null]} onPress={() => {}}>
          <Text style={styles.title}>{title}</Text>
          {hint ? <Text style={styles.hint}>{hint}</Text> : null}
          {children}
          <View style={styles.footer}>{footer}</View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

export function DialogButton({
  label,
  onPress,
  primary,
  danger,
  busy,
}: {
  label: string;
  onPress: () => void;
  primary?: boolean;
  danger?: boolean;
  busy?: boolean;
}) {
  const [hover, setHover] = useState(false);
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const bg = primary ? (danger ? colors.danger : colors.accentFill) : hover ? colors.hover : colors.field;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={busy}
      onPress={onPress}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={[styles.btn, { backgroundColor: bg, opacity: busy ? 0.6 : 1 }]}
    >
      <Text style={[styles.btnText, primary && { color: colors.white, fontWeight: '600' }]}>
        {busy ? '处理中…' : label}
      </Text>
    </Pressable>
  );
}

/** 单行输入弹层：新建 / 重命名文件夹 */
export function PromptDialog({
  title,
  hint,
  initialValue = '',
  placeholder,
  confirmLabel = '确定',
  busy,
  danger,
  error,
  onCancel,
  onSubmit,
}: {
  title: string;
  hint?: string;
  initialValue?: string;
  placeholder?: string;
  confirmLabel?: string;
  busy?: boolean;
  danger?: boolean;
  error?: string | null;
  onCancel: () => void;
  onSubmit: (value: string) => void;
}) {
  const [value, setValue] = useState(initialValue);
  const styles = useStyles(makeStyles);
  const colors = useColors();

  // 自动聚焦，省一次点击（web 上 TextInput 支持 autoFocus）
  return (
    <DialogShell
      title={title}
      hint={hint}
      onClose={onCancel}
      footer={
        <>
          <DialogButton label="取消" onPress={onCancel} />
          <DialogButton
            label={confirmLabel}
            primary
            danger={danger}
            busy={busy}
            onPress={() => {
              if (value.trim()) onSubmit(value.trim());
            }}
          />
        </>
      }
    >
      <TextInput
        style={styles.input}
        value={value}
        onChangeText={setValue}
        placeholder={placeholder}
        placeholderTextColor={colors.faint}
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        onSubmitEditing={() => {
          if (value.trim()) onSubmit(value.trim());
        }}
        accessibilityLabel={title}
      />
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </DialogShell>
  );
}

/** 确认弹层：删除文件夹这类不可逆操作 */
export function ConfirmDialog({
  title,
  message,
  confirmLabel = '删除',
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  title: string;
  message: string;
  confirmLabel?: string;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const styles = useStyles(makeStyles);
  return (
    <DialogShell
      title={title}
      onClose={onCancel}
      footer={
        <>
          <DialogButton label="取消" onPress={onCancel} />
          <DialogButton label={confirmLabel} primary danger busy={busy} onPress={onConfirm} />
        </>
      }
    >
      <Text style={styles.message}>{message}</Text>
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </DialogShell>
  );
}

export interface PickerOption {
  id: string;
  label: string;
  /** 右侧灰字：邮件数、账号名之类的补充信息 */
  note?: string;
  /** 缩进层级（文件夹树用） */
  depth?: number;
  disabled?: boolean;
  /** 分组标题：只作分隔，不参与选择（多账号时用账号名分组） */
  header?: boolean;
}

/** 列表选择弹层：选择「移动到哪个文件夹」 */
export function PickerDialog({
  title,
  hint,
  options,
  emptyHint,
  onCancel,
  onPick,
}: {
  title: string;
  hint?: string;
  options: PickerOption[];
  emptyHint?: string;
  onCancel: () => void;
  onPick: (id: string) => void;
}) {
  const styles = useStyles(makeStyles);
  return (
    <DialogShell
      title={title}
      hint={hint}
      onClose={onCancel}
      footer={<DialogButton label="取消" onPress={onCancel} />}
    >
      {options.length === 0 ? (
        <Text style={styles.message}>{emptyHint ?? '没有可选项'}</Text>
      ) : (
        <ScrollView style={styles.list} contentContainerStyle={styles.listInner} showsVerticalScrollIndicator>
          {options.map((o) => (
            <PickerRow key={o.id} option={o} onPick={onPick} />
          ))}
        </ScrollView>
      )}
    </DialogShell>
  );
}

function PickerRow({ option, onPick }: { option: PickerOption; onPick: (id: string) => void }) {
  const [hover, setHover] = useState(false);
  const styles = useStyles(makeStyles);
  const colors = useColors();
  if (option.header) {
    return (
      <View style={styles.pickHeader}>
        <Text style={styles.pickHeaderText} numberOfLines={1}>
          {option.label}
        </Text>
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={option.label}
      disabled={option.disabled}
      onPress={() => onPick(option.id)}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={[
        styles.pickRow,
        { paddingLeft: 10 + (option.depth ?? 0) * 14, opacity: option.disabled ? 0.45 : 1 },
        hover && !option.disabled ? ({ backgroundColor: colors.hover } as ViewStyle) : null,
      ]}
    >
      <Text style={styles.pickLabel} numberOfLines={1}>
        {option.label}
      </Text>
      {option.note ? <Text style={styles.pickNote}>{option.note}</Text> : null}
    </Pressable>
  );
}

const makeStyles = (colors: Palette, shadow: Shadows) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.42)',
      alignItems: 'center',
      justifyContent: 'flex-start',
      paddingTop: Platform.OS === 'web' ? '16vh' : '12vh',
      paddingHorizontal: 20,
    },
    card: {
      width: '100%',
      maxWidth: 400,
      backgroundColor: colors.surface,
      borderRadius: radius.lg,
      borderWidth: hairline,
      borderColor: colors.line,
      padding: 18,
      gap: 8,
      ...shadow.pop,
    },
    title: { fontFamily: font.family, fontSize: 15, fontWeight: '700', color: colors.ink },
    hint: { fontFamily: font.family, fontSize: 12, lineHeight: 18, color: colors.faint },
    message: { fontFamily: font.family, fontSize: 13, lineHeight: 20, color: colors.ink2 },
    input: {
      height: 38,
      marginTop: 4,
      paddingHorizontal: 11,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.lineStrong,
      backgroundColor: colors.field,
      fontFamily: font.family,
      fontSize: 13.5,
      color: colors.ink,
      ...(Platform.OS === 'web' ? ({ outlineStyle: 'none' } as unknown as ViewStyle) : null),
    },
    error: { fontFamily: font.family, fontSize: 12, color: colors.danger },
    footer: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 6 },
    btn: {
      height: 32,
      minWidth: 68,
      paddingHorizontal: 14,
      borderRadius: radius.md,
      alignItems: 'center',
      justifyContent: 'center',
      cursor: 'pointer',
    },
    btnText: { fontFamily: font.family, fontSize: 13, color: colors.ink2 },
    list: { maxHeight: 288, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.line },
    listInner: { paddingVertical: 4 },
    pickHeader: {
      paddingHorizontal: 10,
      paddingTop: 8,
      paddingBottom: 3,
    },
    pickHeaderText: { fontFamily: font.family, fontSize: 11, fontWeight: '700', color: colors.faint, letterSpacing: 0.4 },
    pickRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      height: 34,
      paddingHorizontal: 10,
      cursor: 'pointer',
    },
    pickLabel: { flex: 1, fontFamily: font.family, fontSize: 13, color: colors.ink2 },
    pickNote: { fontFamily: font.family, fontSize: 11.5, color: colors.faint },
  });
