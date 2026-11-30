/** 加载骨架：呼吸式明暗循环，比转圈更少打断注意力 */
import { useEffect, useRef } from 'react';
import { Animated, View, type ViewStyle } from 'react-native';
import { radius } from '../theme';
import { useColors } from '../ThemeProvider';

export function SkeletonBlock({ width, height, style }: { width?: number | `${number}%`; height: number; style?: ViewStyle }) {
  const colors = useColors();
  const v = useRef(new Animated.Value(0.5)).current;

  useEffect(() => {
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(v, { toValue: 1, duration: 780, useNativeDriver: true }),
        Animated.timing(v, { toValue: 0.5, duration: 780, useNativeDriver: true }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [v]);

  return (
    <Animated.View
      style={[
        { width: width ?? '100%', height, borderRadius: radius.sm, backgroundColor: colors.line, opacity: v },
        style,
      ]}
    />
  );
}

/** 列表骨架：与真实行结构对齐，加载完不跳动 */
export function ListSkeleton({ rows = 7 }: { rows?: number }) {
  const colors = useColors();
  return (
    <View style={{ paddingTop: 6 }}>
      {Array.from({ length: rows }).map((_, i) => (
        <View
          key={i}
          style={{
            flexDirection: 'row',
            gap: 12,
            paddingHorizontal: 16,
            paddingVertical: 13,
            borderBottomWidth: 1,
            borderBottomColor: colors.lineSoft,
          }}
        >
          <SkeletonBlock width={36} height={36} style={{ borderRadius: 18 }} />
          <View style={{ flex: 1, gap: 8, paddingTop: 2 }}>
            <SkeletonBlock height={11} width={`${58 + ((i * 13) % 30)}%`} />
            <SkeletonBlock height={10} width={`${74 + ((i * 7) % 20)}%`} />
          </View>
        </View>
      ))}
    </View>
  );
}
