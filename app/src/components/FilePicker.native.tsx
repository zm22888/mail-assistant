/**
 * 附件选择（原生端占位）。
 *
 * 原生端要接 expo-document-picker 才能选文件，首版先不引入这个依赖：
 * 桌面/网页端可以正常加附件，手机端提示到桌面端操作。
 */
import { Text, View } from 'react-native';
import { font, type Palette } from '../theme';
import { useStyles } from '../ThemeProvider';

export default function FilePicker({
  onPicked,
  disabled,
}: {
  onPicked: (files: File[]) => void;
  disabled?: boolean;
  label?: string;
}) {
  const styles = useStyles(makeStyles);
  void onPicked;
  void disabled;
  return (
    <View style={styles.hint}>
      <Text style={styles.hintText}>附件请到桌面端添加</Text>
    </View>
  );
}

const makeStyles = (colors: Palette) =>
  ({
    hint: { height: 30, justifyContent: 'center' },
    hintText: { fontFamily: font.family, fontSize: 11.5, color: colors.faint },
  }) as const;
