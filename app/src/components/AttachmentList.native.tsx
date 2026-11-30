/** 原生端附件：卡片式，下载到本地（带 Bearer 头）→ 系统分享面板 */
import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import Icon from './Icon';
import type { Attachment } from '../api';
import type { AttachmentListProps } from '../theme';
import { font, fmtSize, hairline, radius, type Palette } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';

export default function AttachmentList({ api, attachments }: AttachmentListProps) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const [busyId, setBusyId] = useState<string | null>(null);

  async function download(att: Attachment) {
    if (busyId) return;
    setBusyId(att.id);
    try {
      const url = `${api.baseUrl}/api/messages/${att.messageId}/attachments/${att.id}`;
      const destination = new File(Paths.cache, att.filename || `attachment-${att.id}`);
      const file = await File.downloadFileAsync(url, destination, {
        headers: { Authorization: `Bearer ${api.token}` },
        idempotent: true,
      });
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(file.uri, {
          mimeType: att.contentType || 'application/octet-stream',
          dialogTitle: att.filename || '附件',
        });
      } else {
        Alert.alert('已下载到本地', file.uri);
      }
    } catch (e) {
      Alert.alert('下载失败', e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
    }
  }

  if (!attachments.length) return null;
  return (
    <View style={styles.list}>
      {attachments.map((att) => (
        <Pressable
          key={att.id}
          style={styles.item}
          accessibilityRole="button"
          accessibilityLabel={`下载附件 ${att.filename ?? ''}`}
          onPress={() => void download(att)}
          disabled={busyId !== null}
        >
          <View style={styles.iconBox}>
            {busyId === att.id ? (
              <ActivityIndicator size="small" color={colors.accent} />
            ) : (
              <Icon name="download" size={14} color={colors.accent} />
            )}
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={styles.name} numberOfLines={1}>
              {att.filename || '（未命名附件）'}
            </Text>
            <Text style={styles.size}>{fmtSize(att.size)}</Text>
          </View>
        </Pressable>
      ))}
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  StyleSheet.create({
    list: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    item: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      height: 46,
      paddingHorizontal: 12,
      borderRadius: radius.md,
      borderWidth: hairline,
      borderColor: colors.line,
      backgroundColor: colors.surfaceAlt,
      maxWidth: 320,
    },
    iconBox: {
      width: 26,
      height: 26,
      borderRadius: radius.sm,
      backgroundColor: colors.accentSoft,
      alignItems: 'center',
      justifyContent: 'center',
    },
    name: { fontFamily: font.family, fontSize: 13, color: colors.ink },
    size: { fontFamily: font.family, fontSize: 11.5, color: colors.faint },
  });
