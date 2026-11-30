# 客户端（Expo / React Native）

本目录是三端共用的 UI 层：iOS App、Web（Expo 导出后由后端托管）和加载 Web 产物的 Electron 桌面端。

## 项目实际约定

- **没有使用 Expo Router**。`App.tsx` 在 `home` 和 `setup` 间切换。`Home.tsx` 管理列表、详情和写信状态，并根据窗口宽度选择布局。沿用现有导航状态。
- 包管理器是 **npm**（仓库有 `package-lock.json`），不要混用 bun / pnpm / yarn。
- 没有 lint 脚本，完成改动前执行 `npx tsc --noEmit`。
- 依赖版本必须用 `npx expo install <pkg>` 安装，它会把版本对齐到当前 SDK。

## 跨平台分叉

同能力组件按平台拆成 `.web.tsx` / `.native.tsx`，由同目录 `index.ts` 统一导出，Metro 按平台自动解析。
已有例子：`src/components/MailBody`、`src/components/AttachmentList`。

**邮件 HTML 必须保持隔离渲染**，这是安全边界，不要改成直接 `dangerouslySetInnerHTML`：

- Web：`<iframe sandbox="" srcDoc={html} referrerPolicy="no-referrer">`
- 原生：`<WebView source={{ html }} javaScriptEnabled={false} />`

## 命令

```bash
npx expo start              # 开发服务器（iOS 真机用 Expo Go 扫码）
npx tsc --noEmit            # 类型检查（必跑）
npx expo-doctor             # 诊断依赖/配置问题
npx expo install --fix      # 修复不兼容的依赖版本
npx expo export --platform web --output-dir ../server/web   # 产出 Web 版交给后端托管
```

## Expo 有破坏性变更，不要凭记忆写代码

Expo 每个 SDK 都可能重命名/移除 API。动到 Expo、EAS、React Native 的 API 之前：

1. 读 `package.json` 里 `expo` 的主版本
2. 查对应版本文档：`https://docs.expo.dev/versions/v<major>.0.0/`
3. 其他问题查索引：`https://docs.expo.dev/llms.txt`

## 样式与主题（重要）

**不要在组件里 `import { colors } from '../theme'` 直接用**：`StyleSheet.create` 在 Web 端创建时
就把颜色编译成 CSS 类了，之后换主题不会生效。统一写法：

```tsx
import { useColors, useStyles } from '../ThemeProvider';
import { font, hairline, radius, type Palette } from '../theme';

export default function Foo() {
  const styles = useStyles(makeStyles);   // 主题变化时自动重建样式表
  const colors = useColors();             // 需要往 props 里传颜色时用
  return <View style={styles.bar} />;
}

// 模块级常量：引用必须稳定，否则每帧都会重建样式
const makeStyles = (colors: Palette, shadow: Shadows) => StyleSheet.create({ ... });
```

- 新增颜色先加进 `theme.ts` 的 `Palette` 接口，再补 `lightColors` / `darkColors` 两个值；
  不要在 JSX 里写十六进制（深色模式下必然露馅）
- 区分 `accent`（文字/图标用，深色下更亮）与 `accentFill`（实心按钮底色，深色下更深以压住白字）
- 层级用 `canvas < surfaceAlt < surface < raised` 表达，深色下靠"抬亮"而不是"压黑"
- `Icon` 的 `color` 可以不传，默认取当前主题的 `sub`

## 原生工程

`ios/` 与 `android/` 目录不存在时由 CNG 生成，**不要手写或提交**；原生行为通过 `app.json` 与
config plugin 配置。新增含原生代码的库后，Expo Go 里跑不起来，需要 development build：
`npx expo run:ios|android` 或 `eas build --profile development`。
