# 桌面端（Electron）

复用 Web 构建产物（Expo web export），可打包为 Windows（NSIS）或 macOS（DMG / ZIP）安装包；macOS / Windows / Linux 需在对应系统上构建。

> 注：原计划用 Tauri v2（M5），但本机没有 Rust + MSVC + Windows SDK（约 6–8 GB、需管理员权限），
> 而这个壳只需要「窗口 + 托盘 + 外链」这几件事，因此改用 Electron —— 零编译链、纯 JS、
> 三端同一 Chromium 内核。详见 README 的 M5 里程碑说明。

## 目录

```
desktop/
├─ main.js              主进程：本地静态服务 + 窗口 + 托盘 + 外链拦截 + 自检钩子
├─ scripts/sync-web.mjs 把 ../../server/web 复制到 ./web
└─ web/                 生成的 Web 产物（gitignore）
```

## 开发

```bash
# 1. 先生成 Web 产物（内容有改动时重跑）
cd app && npx expo export --platform web --output-dir ../server/web

# 2. 同步并启动
cd desktop && npm install
npm start           # = sync:web + electron .
```

首次启动会停在设置页，填后端地址（如 `http://192.168.1.100:3000` 或 Tailscale 地址）与 Token。

## 打包

```bash
cd desktop
npm run dist        # = sync:web + 按当前系统打包
npm run dist:win    # Windows 安装包（NSIS .exe）
npm run dist:mac    # macOS 安装包（.dmg + .zip，未签名）
npm run dist:dir    # 仅生成解包目录，便于本地快速验证
# 产物：desktop/dist/
```

国内网络下载 Electron 运行时失败时可用镜像：

```bash
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

## 行为说明

- UI 由本地 HTTP 服务托管（默认 `127.0.0.1:49531`，被占用时顺延并记住端口）。
  用 `file://` 会因 Expo 产物的绝对路径 `/_expo/...` 而 404，所以没用它。
- 关闭窗口 = 收进托盘；退出走托盘菜单。
- 邮件里的外链一律交给系统浏览器，不在应用内打开。
- 后端仍在 NAS 上，桌面端不代理请求，直接由 WebView 访问配置的地址。

## 自检模式（无人工验证用）

```bash
unset ELECTRON_RUN_AS_NODE   # 该变量会让 Electron 退化成纯 Node
MAIL_DESKTOP_SMOKE=D:/tmp/shot.png \
MAIL_DESKTOP_PRESET='{"baseUrl":"http://127.0.0.1:3000","token":"<token>"}' \
npx electron .
```

会写入设置、重载页面、截图到指定路径并打印 DOM 摘要，然后自动退出。
