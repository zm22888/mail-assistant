# 个人工作助理 · 邮件聚合（Mail Assistant）

跨平台个人邮件聚合服务：**iOS App + Web + 桌面端** 三端一套 UI 代码，后端部署在 NAS 的 Docker 上。
当前进度：M1–M5 与优化路线图阶段 1–5 均已实现并验证；**支持 IMAP / POP3 收信、SMTP 幂等发信与草稿附件、FTS5 全文搜索、游标分页、一键归档与键盘快捷键、新邮件通知推送（Bark / Webhook / 桌面原生）、晨报 AI 汇总（OpenAI 兼容接口 + 本地规则离线模式 + 定时推送）、Outlook & Gmail 双 OAuth2 登录**，Docker 镜像已包含 Web UI，可在 NAS 上一键部署；桌面端提供 Windows / macOS Electron 打包配置。

> **运行环境：Node.js 24 LTS**（见 `.nvmrc`）。`better-sqlite3` 是原生模块，机器上存在多个 Node 版本时，
> 依赖必须与运行时的 Node 主版本一致，否则启动会报 `NODE_MODULE_VERSION` 不匹配。换 Node 版本后执行
> `npm --prefix server rebuild better-sqlite3`（或重新 `npm ci`）即可。

## 架构

```
iOS App (Expo/RN) ─┐
                   ├─ REST (Bearer Token) ─→ 后端 (Node.js + Hono)
Web / 桌面壳 ──────┘                          ├─ 同步引擎：IMAP (imapflow) / POP3 (自实现)
   (Electron, M5)                             ├─ SQLite + WAL (Drizzle ORM) + FTS5 全文索引
                                              ├─ 附件存储 data/attachments/
                                              └─ Web 静态托管 (web/，镜像内由 expo export 构建)
```

- 邮件协议逻辑全部在服务端（浏览器无法直连 IMAP），客户端只做 UI
- 发信使用 SMTP，支持写信、回复、转发、草稿与附件
- 新邮件同步：服务端定时轮询（默认 5 分钟/账号）+ 手动刷新

## 目录结构

```
├─ server/     后端（TypeScript）
│  └─ src/
│     ├─ index.ts        服务入口（CORS、健康检查、优雅退出）
│     ├─ config.ts       环境变量与数据目录初始化
│     ├─ crypto.ts       AES-256-GCM 授权码加密、Token 常数时间比较
│     ├─ mime.ts         MIME 编码词解码（=?UTF-8?B?...?=）
│     ├─ auth.ts         Bearer Token 鉴权中间件
│     ├─ db/             SQLite 连接 + Drizzle schema + FTS5 索引（fts.ts）+ 统一清理（purge.ts）
│     ├─ imap/           imapflow 封装（连接测试/信头增量/原文拉取/flag 回传）
│     ├─ pop3/           自实现 POP3 客户端（UIDL/TOP/RETR，无第三方依赖）
│     ├─ mail/           协议无关层：连接配置、MIME 解析、正文加载、SMTP 发信、签名、导入导出、Outlook/Gmail OAuth2
│     ├─ notify/         通知引擎：去重（notify_log）、免打扰、超阈值合并、Bark / Webhook / 桌面事件
│     ├─ briefing/       晨报引擎：OpenAI 兼容接口 / 本地规则模式、每日定时调度、推送联动、历史落库
│     ├─ sync/           同步引擎（IMAP 文件夹增量 + POP3 UIDL 去重 + 状态对齐 + 正文预取 + 新信提醒）
│     └─ api/routes.ts   REST API
├─ server/scripts/   冒烟测试 / 13 套回归检查（清理、同步对齐、FTS、POP3、SMTP、文件夹/批量、归档、通知、晨报、OAuth、导出导入、签名、分页）/ 真实邮箱验证
├─ app/        Expo 客户端（iOS + Web 共用 UI）
├─ desktop/    Electron 桌面壳（M5，加载 Web 产物 + 托盘常驻）
├─ Dockerfile / docker-compose.yml   NAS 部署
└─ .env.example
```

## 快速开始（本地开发）

```bash
# 0. 确认 Node 版本（应为 24.x，与 .nvmrc 一致）
node -v

# 后端
npm --prefix server install
npm --prefix server run dev          # http://localhost:3000
npm --prefix server run smoke        # 自包含冒烟测试：临时数据目录，不碰真实库（12 项）
npm --prefix server run regression   # 13 套回归检查（清理/同步/FTS/POP3/SMTP/批量/归档/通知/晨报/OAuth/迁移/签名/分页，205 项）
npm --prefix server run reindex      # 索引与邮件表不一致时重建全文索引
node server/scripts/validate-real.mjs  # 真实邮箱全链路验证（需先添加账号）

# Web 端构建并部署到后端静态目录（server/web）
cd app && npx expo export --platform web --output-dir ../server/web
# 之后浏览器访问 http://localhost:3000 即是 Web UI

# 客户端开发模式
npm --prefix app start

# iOS 真机运行（Expo Go，零成本）
# 1. iPhone App Store 安装 Expo Go
# 2. 手机与电脑连同一 Wi-Fi，电脑上运行：
cd app && npx expo start
# 3. 用 iPhone 相机/Expo Go 扫终端二维码
# 4. App 设置页填：http://<电脑局域网IP>:3000 + Token（Windows 首次需允许防火墙弹窗）
# 5. 电脑 IP 用 ipconfig 查看（IPv4 地址）
```

首次启动会在 `server/data/` 下自动生成：

| 文件 | 用途 |
|---|---|
| `token.txt` | API 的 Bearer Token（请求头 `Authorization: Bearer <token>`） |
| `secret.key` | 邮箱授权码的 AES 加密密钥（添加账号后勿更换） |

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 服务端口 |
| `DATA_DIR` | `./data` | 数据目录（Docker 内为 `/app/data`） |
| `WEB_DIR` | `./web` | Web 静态资源目录（Expo export 产物），存在才挂载 |
| `APP_TOKEN` | 自动生成 | API Bearer Token |
| `ENCRYPTION_KEY` | 自动生成 | 授权码加密主密钥 |
| `SYNC_INTERVAL_MIN` | `5` | 每账号自动同步间隔（分钟） |
| `SYNC_FLAGS_MAX` | `2000` | 单次同步对齐已读/星标的最大邮件数（超出只对齐最新 N 封） |
| `POP_FETCH_BATCH` | `500` | POP3 单轮同步最多拉取的邮件数（POP3 无批量取信头命令，大邮箱需分轮补齐） |
| `BODY_PREFETCH_PER_SYNC` | `20` | 每轮同步顺带预取正文的邮件数（供全文搜索覆盖），设 `0` 关闭 |

## API 一览（除 `/api/health` 与 `/api/oauth/google/callback` 外均需 Bearer Token）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查（公开） |
| POST | `/api/accounts/test` | 连接测试（不落库） |
| POST | `/api/accounts` | 添加账号（先测连接，失败不入库；随后后台首次同步） |
| GET | `/api/accounts` / `/api/accounts/:id` | 账号列表 / 详情（含 folders、unread） |
| POST | `/api/accounts/:id/sync` | 手动触发同步（后台执行） |
| GET | `/api/sync-status` | 同步状态、最近尝试与成功时间、下次重试时间和出错的文件夹 |
| DELETE | `/api/accounts/:id` | 删除账号及全部本地数据 |
| POST | `/api/accounts/export` | 导出账号配置（含授权码；传 `passphrase` 则整份 scrypt+AES-256-GCM 加密） |
| POST | `/api/accounts/import` | 导入账号配置（`mode=skip\|overwrite`；导入后后台同步，不做连接测试） |
| PATCH | `/api/accounts/:id` | 改账号（名称 / 发件人 / SMTP / 签名 / 归档文件夹 / 授权码，只传要改的字段） |
| POST | `/api/accounts/:id/smtp-test` | 测试账号 SMTP 发信连通性与认证 |
| GET / POST / PATCH / DELETE | `/api/folders` / `/api/folders/:id` | 文件夹列表 / 新建 / 重命名 / 删除（IMAP 同步回服务器） |
| GET | `/api/messages?accountId=&folderId=&unreadOnly=&starred=&cursor=&pageSize=` | 邮件列表（跨账号统一收件箱，自动排除归档目录） |
| GET | `/api/messages/:id` | 邮件详情（正文懒加载并缓存，含附件列表） |
| PATCH | `/api/messages/:id` | 已读/星标（IMAP 账号回传服务器） |
| POST | `/api/messages/batch` | 批量操作（`seen` / `unseen` / `star` / `unstar` / `archive` / `trash` / `move`） |
| DELETE | `/api/messages/:id` | 删除单封邮件（IMAP 移至垃圾箱） |
| POST | `/api/messages/send` | SMTP 发信，重复请求复用 `clientKey` |
| GET | `/api/messages/send/:clientKey` | 查询发送状态及已发送副本结果 |
| GET | `/api/send-attempts` | 最近 50 次发送记录 |
| POST | `/api/uploads` | 上传待发邮件暂存附件 |
| GET / POST / DELETE | `/api/drafts` / `/api/drafts/:id` | 草稿列表（游标分页）/ 详情 / 保存 / 删除 |
| GET | `/api/contacts` | 历史发件/收件联系人补全 |
| GET | `/api/messages/:id/attachments/:attId` | 附件下载 |
| GET | `/api/search?q=&accountId=&folderId=&unreadOnly=&starred=&cursor=&pageSize=` | 全文搜索（主题/发件人/收件人/摘要/正文，bm25 排序） |
| POST / GET | `/api/oauth/microsoft/start` & `/api/oauth/microsoft/poll/:flowId` | Outlook / Microsoft Entra OAuth2 设备码授权启动与轮询 |
| POST / GET | `/api/oauth/google/start`, `/exchange`, `/poll/:flowId`, `/callback` | Gmail / Google OAuth2（PKCE）授权启动、自动回调/手动提交与轮询 |
| GET / PATCH / POST | `/api/settings/notifications` & `/api/settings/notifications/test` | 通知推送配置（Bark / Webhook / 桌面通知 / 免打扰 / 账号筛选）与测试 |
| GET | `/api/notifications/latest` | 桌面端/浏览器端轮询最新通知事件与全局未读数 |
| GET / PATCH | `/api/settings/briefing` | 晨报 AI 汇总配置（API Key 加密存储，响应脱敏） |
| POST / GET / DELETE | `/api/briefings/generate` & `/api/briefings` / `/:id` | 手动生成晨报、查看历史晨报列表与详情、删除 |
| GET | `/api/stats` | 统计（账号数/邮件数/未读数/已加载正文数/草稿数） |

## NAS 部署（Docker）

两条路，启动命令都是 `docker compose up -d --build`，产出的镜像结构相同，`./data` 通用：

**方式 A（推荐）免编译发布包** —— 包里已带后端编译产物与 Web UI，NAS 上只装生产依赖：

```bash
node deploy/nas/build-release.mjs all --out release/nas-build
```

免编译包每次从当前源码重新构建。发布目录包含两种压缩格式、SHA-256 校验和，以及记录源码快照和构建检查的 `release-manifest.json`。把压缩包传到 NAS 解压，填写 `.env` 后启动。

```bash
docker compose up -d --build     # 首次约 1～3 分钟
cat data/token.txt               # 若 .env 里留空，Token 在这里
```

**方式 B 直接用仓库自带的 compose 从源码构建** —— 把 `Dockerfile`、`docker-compose.yml`、
`server/`、`app/` 传到 NAS（合计约 1.3MB，别带 `node_modules` 和 `.expo`）：

```bash
cp .env.example .env && vi .env
docker compose up -d --build     # 首次 5～15 分钟：装 557 个前端依赖 + Expo 导出 + tsc 编译
```

两种方式的完整步骤、配置项、备份与排错见 **`deploy/nas/DEPLOY.md`**。

- **镜像内含 Web UI**：浏览器打开 `http://<NAS>:3000` 就是完整界面，不再是"只有 API"
- 镜像基于 `node:24-bookworm-slim`（glibc），x86_64 与 arm64 的 NAS 均可直接构建
- 依赖源默认走 `registry.npmmirror.com`（`NPM_REGISTRY` 可改），避免卡在 npmjs
- 内置 `HEALTHCHECK`（每 30 秒探活 `/api/health`），`docker ps` 可直接看到 healthy 状态

## 桌面端（M5，Electron）

```bash
cd app && npx expo export --platform web --output-dir ../server/web   # 先生成 Web 产物
cd ../desktop && npm install
npm start     # 开发运行
npm run dist  # 打包：desktop/dist/MailAssistant Setup <version>.exe
```

- 壳只做三件事：托管 Web 产物（本地 `127.0.0.1:49531`）、托盘常驻、外链交给系统浏览器
- 后端仍在你配置的地址上，桌面端不代理请求；首次启动填服务地址 + Token
- 安装包约 120 MB（Electron 自带 Chromium）；**未做代码签名**，Windows 首次安装会有 SmartScreen 提示
- macOS / Linux 包需在对应系统上构建；国内下载 Electron 的镜像设置见 `desktop/README.md`
- 镜像以 root 运行以便直接挂载宿主的 `./data`。若希望改为非 root，需要 `docker compose run` 前先把宿主目录
  交给容器内的 `node` 用户（`sudo chown -R 1000:1000 ./data`），并在 compose 中加 `user: "1000:1000"`
- iOS 真机访问：建议 NAS 安装 **Tailscale**（自动合法 HTTPS），或反向代理 + 域名 + Let's Encrypt
- 群晖等系统可直接用 Container Manager 导入 compose

## 界面

同一套 React Native Web 代码在三端复用，按窗口宽度切换布局：

| 宽度 | 布局 |
|---|---|
| ≥ 1000px | 三栏：侧边栏（导航 / 账号 / 连接状态）+ 列表 + 阅读栏，点邮件在右侧原地阅读 |
| < 1000px | 单栏：列表整屏，点开邮件进入阅读页（顶部「返回」） |

- 设计令牌集中在 `app/src/theme.ts`，明暗两套调色板（`lightColors` / `darkColors`）：暖白画布 + 纯白卡片 + 发丝分隔线，强调色钴蓝、星标琥珀；夜间版是同色相压暗而非反色
- 主题由 `app/src/ThemeProvider.tsx` 提供：组件用 `useStyles(makeStyles)` / `useColors()` 取当前调色板，切换时整界面即时重算
  - 切换入口：桌面侧边栏底部「深色模式」开关、窄屏列表页右上角图标按钮、设置页「外观」分段控件
  - 选择存本机（AsyncStorage / localStorage），没选过时跟随系统 `prefers-color-scheme`
  - Electron 会同步换窗口底色（渲染进程回调 `/__shell/theme`），拖动改尺寸不会闪白
  - Windows 原生标题栏由 DWM 绘制，改 CSS 碰不到它：桌面端改用 `titleBarStyle: 'hidden'` +
    `titleBarOverlay`，标题栏底色与最小化/最大化/关闭按钮颜色都随主题切换（`win.setTitleBarOverlay`），
    渲染层顶部留出 40px 的 `-webkit-app-region: drag` 区域用于拖动窗口
- 每个账号可单独设一封邮件签名（纯文本，`accounts.signature`）：写新邮件时插在正文末尾，
  回复/转发时插在引文**之前**；切换发件账号会原地换掉那段签名，不会一份份往后叠。
  签名以 `data-mail-sig` 标记块的形式存在正文里，所以用户也可以在编辑器里直接改；
  签名前面会自动留一个空段落（`WRITE_SLOT`），新邮件、还没落笔的回复都因此有地方下笔——
  否则编辑区整块都是签名，点不到上方就等于「没地方写内容」；
  纯文本（`text/plain`）那一份会在签名前补一行 `-- ` 分隔符
- 账号可在「设置 → 邮箱账号」底部导出成一份 JSON、在另一台电脑导入。授权码是**本机密钥**加密落盘的，
  换机器解不开，所以导出会还原成明文、导入时再用目标机器的密钥重新加密；文件可加口令，
  口令只参与加密、不写进文件。conflict 处理分「跳过已有 / 覆盖已有」（覆盖保留本地 id，已同步的邮件不丢）
- 图标是 `react-native-svg` 手绘线性图标（`app/src/components/Icon.tsx`），不用 emoji，三端粗细与圆角一致
- 邮件正文跑在 iframe / WebView 沙箱里（禁脚本）；Web 端注入基础排版样式与 `max-width`，
  固定宽度的营销邮件不会撑破阅读栏，链接统一交给系统浏览器打开
- 深色模式下正文仍渲染在浅色「纸」上（夜间把纸调暗到 `#E9E7E2`）：营销邮件的版式是按白底设计的，
  强行反色会让正文变成看不清的拼贴，这与 Gmail / Apple Mail 的处理一致
- 列表摘要会清掉跟踪链接、裸域名与 MIME 残留，避免出现一大串 percent-encoded 地址
- html/body 级的观感（细滚动条、字体平滑、选中色）在 `app/src/webShell.ts` 里补，原生端自动跳过

## 邮箱接入（IMAP / POP3 授权码 + Outlook / Gmail OAuth2）

| 服务商 | 用法 |
|---|---|
| QQ / 163 / 126 | 设置里开启 IMAP/SMTP 服务，使用**授权码**登录 |
| 企业邮箱 | 同上（注意管理员是否开启 IMAP） |
| iCloud | 开启两步验证后生成**应用专用密码**登录 |
| Gmail / Google Workspace | 内置 **OAuth2（PKCE）授权登录**（支持自动回调或手动粘贴回调地址，后端自动单飞刷新令牌），亦支持应用专用密码 |
| Outlook / Microsoft 365 | 内置 **OAuth2 设备码登录**（免回调域名、免 Client Secret，后端自动单飞刷新令牌） |

客户端可以在「设置 → 邮箱账号」里添加（先测连接、成功才入库），也可以直接调 API：

```bash
TOKEN=$(cat server/data/token.txt)

# 连接测试（不落库）：IMAP 返回文件夹数，POP3 返回邮件数
curl -s -X POST http://localhost:3000/api/accounts/test \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"protocol":"pop3","host":"pop.qq.com","username":"you@qq.com","password":"授权码"}'

# 添加账号：protocol 可选 imap / pop3，端口不填按协议取默认（IMAP 993/143，POP3 995/110）
curl -s -X POST http://localhost:3000/api/accounts \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"QQ 邮箱","protocol":"imap","host":"imap.qq.com","username":"you@qq.com","password":"授权码"}'
```

两种协议的行为差异：

| | IMAP | POP3 |
|---|---|---|
| 文件夹 | 服务器全部文件夹（含已发送、归档） | 只有收件箱 |
| 邮件身份 | 服务器 UID | 服务器 UIDL（`messages.remote_id`） |
| 已读/星标 | 回传服务器，多端一致 | **仅本地**（协议不支持 flag） |
| 删除检测 | 抓取 flags 时比对 | 整份 UIDL 列表与本地比对，更准 |
| 附件/正文 | 懒加载 | 懒加载（`TOP` 只取信头） |

POP3 依赖 `UIDL` 命令做去重；少数老服务器不支持时会同步失败并给出明确提示（不会退化成重复入库）。

## 同步行为

同步状态分为待同步、同步中、全部成功、部分成功和失败。同一账号重复触发时共用正在运行的一轮。最近尝试时间和最近一次完整成功时间独立记录。部分文件夹失败时仍可浏览其他已同步的文件夹。

暂时的网络错误会安排退避重试，账号级认证失败会暂停自动重试。可在「设置 → 邮箱账号」更新授权码并重新同步。

每个账号按 `SYNC_INTERVAL_MIN` 定时同步，逐文件夹执行四步：

1. **信头增量**：只拉 `UID > lastUid` 的新邮件，不重复解析历史邮件
2. **状态对齐**：拉取服务器 flags，把已读/星标变化写回本地（在其他客户端操作过的状态也会同步过来）
3. **删除检测**：服务器上已不存在的邮件，本地连同附件一并清理，不会留下"幽灵邮件"
4. **UIDVALIDITY 重建**：服务器重置 UID 空间时，清空本地该文件夹（含附件）后重新拉取

当某文件夹本地邮件数超过 `SYNC_FLAGS_MAX`（默认 2000）时，第 2 步只对齐最新的 N 封，并跳过第 3 步——
这是保守策略，避免超大邮箱每次同步都全量遍历。

正文与附件按需加载：打开邮件时才从服务器拉取原文，正文入库、附件落盘到
`data/attachments/<messageId>/`；解析失败不会标记为已加载，可重试。

POP3 账号走另一条路径：`UIDL` 列表与本地 `remote_id` 比对，只对新邮件发 `TOP n 0` 取信头
（不支持 `TOP` 的服务器回退 `RETR` 并顺手存下正文）；服务器上被删掉的邮件，整份 UIDL 列表比对后
本地清理。POP3 的邮件序号在删信后会前移，所以序号只用于本次会话定位，永远不当身份。

### 正文预取

全文索引只覆盖「已加载」的正文，纯懒加载会让搜索长期只命中主题。因此每轮同步会顺带预取
`BODY_PREFETCH_PER_SYNC`（默认 20）封最新未加载邮件，失败静默跳过。想立刻建满索引可以调大该值，
或对所有邮件逐个 `GET /api/messages/:id` 触发加载。

## 全文搜索（M4）

列表和搜索默认每批加载 50 条，点页尾「加载更多」继续。搜索结果页会显示当前范围内已加载的正文数量。API 可传 `cursor=start` 获取首批，再传响应里的 `nextCursor` 继续分页。省略 `cursor` 时仍可用旧版 `page` 参数。

- **索引**：SQLite FTS5 虚拟表 `messages_fts`，`external content` 模式直接引用 `messages` 表（正文不重复存储），
  由触发器维护，任何写入路径（新增/upsert/正文回填/删除）都不会漏同步；
  `UPDATE OF` 限定受索引的列，所以同步引擎刷新已读/星标时不会重建整篇正文的索引
- **分词**：`trigram`。默认的 `unicode61` 不切分中文，整段中文会被当成一个 token，中文邮件等于搜不到；
  trigram 按三字符滑窗建索引，中英文都支持子串匹配
- **短词回退**：trigram 要求查询词 ≥3 个字符，因此两字中文词（如「收据」「发票」）自动改用 `LIKE` 过滤，
  长短词混合查询会同时用两条路径（响应里的 `mode` 为 `fts` / `like` / `mixed`）
- **排序**：`bm25` 加权，主题 > 发件人 > 收件人/摘要 > 正文；纯 LIKE 回退时按时间倒序
- **范围**：单封邮件只索引正文前 20000 字符（trigram 索引约为文本量数倍，全量索引会让库膨胀）
- **重建**：`npm --prefix server run reindex`（换分词器或怀疑索引不一致时用）


## 里程碑

| 阶段 | 内容 | 状态 |
|---|---|---|
| M1 | 后端：账号接入 + IMAP 同步引擎 + API + DB | ✅ 完成（冒烟 12/12 + 真实 QQ 邮箱全链路验证通过） |
| M2 | Web 端：设置页 / 统一收件箱 / 阅读页（Expo web export，后端托管） | ✅ 完成（浏览器端到端验证通过；镜像内已包含 Web 产物） |
| M3 | iOS 端适配（安全区/下拉刷新/附件下载分享/无障碍）+ iOS 平台打包验证 | ✅ 完成（iPhone 真机经 Expo Go 跑通：安全区、下拉刷新、附件下载分享、搜索框均正常；独立安装包需 Apple Developer 账号，见 eas.json） |
| M4 | POP3 支持 + SQLite FTS5 全文搜索 | ✅ 完成（FTS 33 项 + POP3 16 项回归通过；真实 QQ 邮箱 POP3 48 封首次同步成功、重复同步 0 重复、附件下载实测通过） |
| M5 | 桌面壳 + Docker 最终交付（含 Web 构建进镜像） | ✅ 完成（Docker：Web 进镜像 + 健康检查 + 日志轮转；桌面端采用 **Electron**，支持托盘常驻、原生通知与主题同步标题栏） |
| 优化阶段 1–4 | 发信幂等与待确认状态、列表/搜索/草稿游标分页、同步状态细分与退避重试、NAS 免编译发布包与备份恢复演练 | ✅ 完成（详述见 [ROADMAP.md](./ROADMAP.md)） |
| 优化阶段 5 | 一键归档与键盘快捷键、新邮件通知推送（Bark / Webhook / 桌面原生）、Outlook OAuth2 设备码登录 | ✅ 完成 |
| 优化阶段 6 | 晨报 AI 汇总（OpenAI 兼容接口 + 本地规则模式 + 定时推送）、Gmail OAuth2（PKCE 自动回调/手动粘贴）、macOS 桌面端打包与标题栏/Dock 角标适配 | ✅ 完成（13 套回归测试 205 项 + 冒烟 12 项全通过） |
| 后续规划 | 原生 iOS APNs（当前用 Bark 零成本替代） | ⬜ 按需推进 |

## 已知限制

- **SMTP 接收结果待确认**：连接中断或服务重启时可查询发送状态并核对「已发送」。同一发送记录保留原标识，客户端不会自动重投。
- **搜索的覆盖范围取决于正文是否已加载**：未加载正文的邮件只能按主题/发件人/摘要命中；
  预取会逐步补齐（见「正文预取」）
- **搜索的中文短词**：两字词走 `LIKE` 全表扫描，个人规模（万封以内）够用，更大规模需换 CJK 分词方案
- **单封只索引前 20000 字符**：超长邮件尾部的正文搜不到（避免 trigram 索引体积失控）
- **POP3 的已读/星标仅本地**：协议不支持 flag 回传；也不支持文件夹（只有收件箱）
- **POP3 需在邮箱侧单独开启**：QQ / 163 的「POP3/SMTP 服务」与「IMAP/SMTP 服务」是两个独立开关，
  只开了 IMAP 的账号用 POP3 接入会认证失败；端口默认 995（SSL）/ 110
- **POP3 已用真实账号验证**：QQ 邮箱 `pop.qq.com:995` 实测通过——认证、48 封邮件首次同步、
  UIDL 去重（重复同步仍是 48 封、0 条重复）、正文懒加载、附件落盘与下载均正常
- **部分邮件会把附件声明成错误类型**：如 QQ 电子票据把 `.xls` / `.zip` 声明为 `text/html`。
  下载接口会按扩展名纠正 Content-Type 并加 `X-Content-Type-Options: nosniff`，不会在浏览器里被当页面渲染
- **Gmail OAuth2 测试态令牌周期**：Google Cloud OAuth 应用若处于「测试」状态，刷新令牌 7 天后会失效并触发重新授权提示；在 Google 控制台发布应用（个人自用）或改用应用专用密码可长期保持有效
- **搜索排序随首次查询锁定**：需要看到刚同步或刚补齐正文的邮件时，刷新结果。搜索游标约 15 分钟未继续使用会过期，服务重启后需重新查询。
- **单 Token 鉴权**：Token 等同于全部邮箱的读写权限，不要在公网明文暴露；建议只通过 Tailscale 或
  反向代理 + HTTPS 访问，并定期轮换 `data/token.txt`
