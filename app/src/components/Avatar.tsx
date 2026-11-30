/** 头像：发件人首字 + 由地址稳定映射的低饱和底色 */
import { Text, View } from 'react-native';
import { avatarTint, initialOf } from '../theme';
import { useTheme } from '../ThemeProvider';

export default function Avatar({
  name,
  addr,
  size = 36,
  muted = false,
}: {
  name?: string | null;
  addr?: string | null;
  size?: number;
  /** 已读邮件的头像降饱和，让未读更跳出来 */
  muted?: boolean;
}) {
  const { mode } = useTheme();
  const tint = avatarTint((addr || name || '').toLowerCase(), mode);
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: tint.bg,
        alignItems: 'center',
        justifyContent: 'center',
        opacity: muted ? 0.72 : 1,
      }}
    >
      <Text
        style={{
          color: tint.fg,
          fontSize: Math.round(size * 0.42),
          fontWeight: '600',
          includeFontPadding: false,
        }}
      >
        {initialOf(name, addr)}
      </Text>
    </View>
  );
}
