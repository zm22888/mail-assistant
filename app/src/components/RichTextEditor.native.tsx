/**
 * 正文编辑器（原生端）。
 *
 * iOS/Android 上没有 contentEditable，富文本要另装一套 WebView 编辑器；
 * 首版在原生端退化成纯文本输入（发出的邮件就是纯文本，排版仍然正常）。
 * 需要格式化时用桌面/网页端写作。
 */
import { StyleSheet, TextInput, View } from 'react-native';
import { font, type Palette } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';

interface Props {
  initialHtml: string;
  onChange: (html: string, text: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
  minHeight?: number;
}

export default function RichTextEditor({ initialHtml, onChange, placeholder, autoFocus, minHeight = 220 }: Props) {
  const colors = useColors();
  const styles = useStyles(makeStyles);
  const text = initialHtml
    ? initialHtml
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|li)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
    : '';
  return (
    <View style={[styles.wrap, { minHeight }]}>
      <TextInput
        style={styles.input}
        multiline
        textAlignVertical="top"
        defaultValue={text}
        placeholder={placeholder}
        placeholderTextColor={colors.faint}
        autoFocus={autoFocus}
        onChangeText={(v) => onChange('', v)}
        accessibilityLabel="邮件正文"
      />
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    wrap: { flex: 1 },
    input: {
      flex: 1,
      minHeight: 220,
      fontFamily: font.family,
      fontSize: 14.5,
      lineHeight: 22,
      color: colors.ink,
      paddingVertical: 10,
    },
  });
