/** 空状态：柔和的圆形图标底 + 标题 + 解释 + 可选操作 */
import { StyleSheet, Text, View } from 'react-native';
import Icon, { type IconName } from './Icon';
import { SolidButton } from './Buttons';
import { font, type Palette } from '../theme';
import { useColors, useStyles } from '../ThemeProvider';

export default function EmptyState({
  icon = 'inbox',
  title,
  hint,
  action,
  compact = false,
}: {
  icon?: IconName;
  title: string;
  hint?: string;
  action?: { label: string; onPress: () => void; icon?: IconName };
  compact?: boolean;
}) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  return (
    <View style={[styles.wrap, compact && { paddingVertical: 32 }]}>
      <View style={[styles.badge, compact && { width: 56, height: 56, borderRadius: 28 }]}>
        <Icon name={icon} size={compact ? 24 : 30} color={colors.accent} strokeWidth={1.6} />
      </View>
      <Text style={styles.title}>{title}</Text>
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
      {action ? (
        <View style={{ marginTop: 14 }}>
          <SolidButton label={action.label} icon={action.icon} onPress={action.onPress} />
        </View>
      ) : null}
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  wrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    paddingVertical: 48,
    gap: 10,
  },
  badge: {
    width: 76,
    height: 76,
    borderRadius: 38,
    backgroundColor: colors.accentSoft,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6,
  },
  title: { fontFamily: font.family, fontSize: 15, fontWeight: '600', color: colors.ink, textAlign: 'center' },
  hint: {
    fontFamily: font.family,
    fontSize: 12.5,
    lineHeight: 19,
    color: colors.sub,
    textAlign: 'center',
    maxWidth: 320,
  },
});
