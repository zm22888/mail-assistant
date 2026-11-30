/** 按钮族：图标按钮 / 软胶囊按钮 / 实心主按钮，都带悬停与按下反馈 */
import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import Icon, { type IconName } from './Icon';
import { font, hairline, radius, type Palette } from '../theme';
import { useColors, useStyles, useTheme } from '../ThemeProvider';

export function IconButton({
  icon,
  onPress,
  label,
  active = false,
  disabled = false,
  size = 34,
  iconSize = 17,
  tone = 'default',
}: {
  icon: IconName;
  onPress: () => void;
  label: string;
  active?: boolean;
  disabled?: boolean;
  size?: number;
  iconSize?: number;
  tone?: 'default' | 'danger';
}) {
  const [hover, setHover] = useState(false);
  const colors = useColors();
  const color = active
    ? tone === 'danger'
      ? colors.danger
      : colors.accent
    : hover
      ? colors.ink
      : colors.sub;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      disabled={disabled}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={{
        width: size,
        height: size,
        borderRadius: radius.md,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: active ? colors.accentSoft : hover ? colors.hover : 'transparent',
        opacity: disabled ? 0.45 : 1,
        cursor: 'pointer',
      } as ViewStyle}
    >
      <Icon name={icon} size={iconSize} color={color} />
    </Pressable>
  );
}

/** 胶囊按钮：图标 + 文字，用于「同步」这类低频但需要解释的操作 */
export function PillButton({
  icon,
  label,
  onPress,
  busy = false,
  disabled = false,
  active = false,
  compact = false,
}: {
  icon?: IconName;
  label: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  active?: boolean;
  compact?: boolean;
}) {
  const [hover, setHover] = useState(false);
  const colors = useColors();
  const dim = busy || disabled;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      disabled={dim}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        height: compact ? 30 : 34,
        paddingHorizontal: compact ? 10 : 13,
        borderRadius: radius.md,
        borderWidth: hairline,
        borderColor: active ? colors.accent : hover ? colors.lineStrong : colors.line,
        backgroundColor: active ? colors.accentSoft : hover ? colors.surface : colors.surface,
        opacity: dim ? 0.6 : 1,
        cursor: 'pointer',
      } as ViewStyle}
    >
      {busy ? (
        <ActivityIndicator size="small" color={colors.accent} style={{ width: 16, height: 16 }} />
      ) : icon ? (
        <Icon name={icon} size={15} color={active ? colors.accent : colors.sub} />
      ) : null}
      <Text
        style={{
          fontFamily: font.family,
          fontSize: 13,
          fontWeight: '600',
          color: active ? colors.accent : colors.ink2,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

export function SolidButton({
  label,
  onPress,
  busy = false,
  disabled = false,
  icon,
  full = false,
  children,
}: {
  label: string;
  onPress: () => void;
  busy?: boolean;
  disabled?: boolean;
  icon?: IconName;
  full?: boolean;
  children?: ReactNode;
}) {
  const [hover, setHover] = useState(false);
  const colors = useColors();
  const { shadow } = useTheme();
  const dim = busy || disabled;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      disabled={dim}
      onHoverIn={() => setHover(true)}
      onHoverOut={() => setHover(false)}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        height: 42,
        paddingHorizontal: 18,
        borderRadius: radius.md,
        backgroundColor: hover ? colors.accentPressed : colors.accentFill,
        opacity: dim ? 0.65 : 1,
        cursor: 'pointer',
        ...(full ? { width: '100%' as const } : null),
        ...(hover ? shadow.card : null),
      } as ViewStyle}
    >
      {busy ? (
        <ActivityIndicator size="small" color={colors.white} />
      ) : (
        <>
          {icon ? <Icon name={icon} size={16} color={colors.white} strokeWidth={2} /> : null}
          <Text style={{ fontFamily: font.family, fontSize: 14, fontWeight: '600', color: colors.white }}>{label}</Text>
          {children}
        </>
      )}
    </Pressable>
  );
}

/** 分隔线：1px 发丝，web 上不出现 0.5px 的模糊 */
export function Divider({ style }: { style?: ViewStyle }) {
  const colors = useColors();
  return <View style={[{ height: hairline, backgroundColor: colors.line }, style]} />;
}

/** 圆点徽标：未读数 / 状态 */
export function Badge({ text, tone = 'accent' }: { text: string | number; tone?: 'accent' | 'neutral' | 'danger' }) {
  const styles = useStyles(makeStyles);
  const colors = useColors();
  const bg = tone === 'accent' ? colors.accentFill : tone === 'danger' ? colors.danger : colors.active;
  const fg = tone === 'neutral' ? colors.ink2 : colors.white;
  return (
    <View style={[styles.badge, { backgroundColor: bg }]}>
      <Text style={[styles.badgeText, { color: fg }]} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
}

const makeStyles = (colors: Palette) => StyleSheet.create({
  badge: {
    minWidth: 20,
    height: 18,
    paddingHorizontal: 6,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeText: {
    fontFamily: font.family,
    fontSize: 11,
    fontWeight: '700',
    lineHeight: 14,
  },
});
