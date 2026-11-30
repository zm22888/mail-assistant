/** 断点：桌面（三栏）/ 中等（两栏堆叠）/ 手机（单栏） */
import { useWindowDimensions } from 'react-native';

export const BREAK = {
  /** ≥ 该宽度启用侧边栏 + 阅读栏三栏布局 */
  desktop: 1000,
  /** ≥ 该宽度侧边栏常驻，但阅读栏改为覆盖式 */
  medium: 720,
};

export function useViewport() {
  const { width, height } = useWindowDimensions();
  return {
    width,
    height,
    isDesktop: width >= BREAK.desktop,
    isMedium: width >= BREAK.medium,
    isCompact: width < BREAK.medium,
  };
}
