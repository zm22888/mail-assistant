/**
 * 邮件签名编辑弹层（每个账号一份）。
 *
 * 签名按纯文本存，这里就用一个多行输入框，不引富文本编辑器：
 * 签名内容短、以联系信息为主，能换行就够；富文本会让「用户填的标签直接进 MIME」
 * 变成一条注入口子。下方给一个和邮件里长得一样的预览，省得用户猜发出去什么样。
 */
import { useState } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type TextStyle,
} from 'react-native';
import { DialogButton, DialogShell } from './Dialog';
import { font, hairline, radius, type Palette } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';

/** 与后端 SIGNATURE_MAX 保持一致 */
const MAX = 4000;

export default function SignatureDialog({
  accountName,
  initial,
  busy,
  error,
  onCancel,
  onSave,
}: {
  accountName: string;
  initial?: string | null;
  busy?: boolean;
  error?: string | null;
  onCancel: () => void;
  onSave: (signature: string) => void;
}) {
  const [value, setValue] = useState(initial ?? '');
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const preview = value.trim();

  return (
    <DialogShell
      title="邮件签名"
      hint={`用「${accountName}」写新邮件时会自动带上；回复时加在你写的话后面、引文前面。纯文本，换行照原样保留。`}
      maxWidth={520}
      onClose={onCancel}
      footer={
        <>
          <DialogButton label="取消" onPress={onCancel} />
          <DialogButton label="保存签名" primary busy={busy} onPress={() => onSave(value)} />
        </>
      }
    >
      <TextInput
        style={styles.input}
        value={value}
        onChangeText={setValue}
        multiline
        maxLength={MAX}
        editable={!busy}
        placeholder={'例如：\n张三 · 销售部\n138-0000-0000\nzhangsan@example.com'}
        placeholderTextColor={colors.faint}
        accessibilityLabel="签名内容"
        textAlignVertical="top"
      />

      <View style={styles.metaRow}>
        <Text style={styles.metaText}>
          {preview ? `${preview.length} / ${MAX} 字符` : '留空表示这个账号不加签名'}
        </Text>
        {value ? (
          <Pressable accessibilityRole="button" accessibilityLabel="清空签名" onPress={() => setValue('')} hitSlop={6}>
            <Text style={styles.clearText}>清空</Text>
          </Pressable>
        ) : null}
      </View>

      {preview ? (
        <View style={styles.previewBox}>
          <Text style={styles.previewLabel}>发出去是这样</Text>
          <ScrollView style={{ maxHeight: 132 }}>
            <View style={styles.previewDivider} />
            <Text style={styles.previewText}>{preview}</Text>
          </ScrollView>
        </View>
      ) : null}

      {error ? <Text style={styles.error}>{error}</Text> : null}
    </DialogShell>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    input: {
      marginTop: 12,
      minHeight: 118,
      maxHeight: 200,
      paddingHorizontal: 10,
      paddingTop: 9,
      paddingBottom: 9,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.field,
      color: colors.ink,
      fontFamily: font.family,
      fontSize: 13,
      lineHeight: 20,
      // react-native-web 的 multiline TextInput 在 web 上是 textarea，去掉默认描边
      ...(Platform.OS === 'web' ? ({ outlineStyle: 'none' } as unknown as TextStyle) : null),
    },
    metaRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 6 },
    metaText: { fontFamily: font.family, fontSize: 11, color: colors.faint },
    clearText: { fontFamily: font.family, fontSize: 11, color: colors.accent, fontWeight: '600' },

    previewBox: {
      marginTop: 12,
      paddingHorizontal: 12,
      paddingTop: 8,
      paddingBottom: 10,
      borderRadius: radius.md,
      backgroundColor: colors.surfaceAlt,
      borderWidth: hairline,
      borderColor: colors.lineSoft,
    },
    previewLabel: { fontFamily: font.family, fontSize: 10.5, color: colors.faint, letterSpacing: 0.2 },
    previewDivider: { height: hairline, backgroundColor: colors.line, marginTop: 8, marginBottom: 8, opacity: 0.9 },
    previewText: { fontFamily: font.family, fontSize: 13, lineHeight: 20, color: colors.ink2 },

    error: { marginTop: 10, fontFamily: font.family, fontSize: 12, color: colors.danger, lineHeight: 17 },
  });
