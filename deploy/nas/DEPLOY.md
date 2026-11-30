# 邮件助手 · 后端部署指南（NAS / Docker）

适用：群晖 DSM 7+、威联通 QTS 5+、极空间 / 绿联 / 任意装有 Docker 的 Linux 机器。
架构：x86_64 与 arm64 都可以（镜像会按 NAS 的 CPU 架构自动构建）。

---

## 0. 先选一种方式（命令完全一样，区别只在构建耗时）

| | **方式 A：用本包（免编译）** | **方式 B：用仓库自带的 docker-compose.yml（源码构建）** |
|---|---|---|
| 上传内容 | `mail-assistant-nas-<版本>.zip` | `mail-assistant-src-<版本>.zip` |
| NAS 上做什么 | 安装锁定的生产依赖 | 安装锁定的依赖，再跑 Expo 导出和 TypeScript 编译 |
| 首次构建耗时 | **1～3 分钟** | **5～15 分钟**（看 NAS 的 CPU 和网速，群晖 J 系列可能更久） |
| 失败风险 | 低（只有依赖下载这一步） | 中（Expo/Metro 依赖多，任一包下载失败都要重来） |
| 适合谁 | 想尽快跑起来、NAS 性能一般 | 想直接在 NAS 上改源码、或在 CI 里自动构建 |
| 启动命令 | `docker compose up -d --build` | `docker compose up -d --build`（一模一样） |

两种部署方式使用相同的数据目录和环境变量。更换部署方式时按下文先备份并核对版本。

两个包都由 `node deploy/nas/build-release.mjs all` 生成，解压后**放法、命令、`.env` 完全一样**，
差别只是压缩包里有没有编译好的 `dist` 和 `web`。下面的正文按方式 A 写，
方式 B 把压缩包名换成 `mail-assistant-src-<版本>.zip` 即可，其余步骤一字不改。

---

## 1. 方式 A 的包内容

```
mail-assistant-nas/
├── Dockerfile            镜像配方（免编译版：直接用包里编译好的后端与网页）
├── docker-compose.yml    启动编排（端口、数据卷、环境变量）
├── .env.example          配置模板，复制成 .env 后修改
├── DEPLOY.md             本文件
├── release-manifest.json  源码标识、构建检查和文件 SHA-256
└── server/
    ├── package.json
    ├── package-lock.json   锁定依赖，容器只安装生产依赖
    ├── dist/               后端编译产物（TypeScript → JS）
    └── web/                Web 界面（Expo 导出，浏览器打开 http://NAS:3000 就是它）
```

和源码构建的区别：**镜像里不跑 Expo、不跑 tsc**。网页和后端都是现成的，
构建只做「装依赖 + 复制文件」，正常 1～3 分钟完成（首次因为要下载依赖会久一点）。

---

## 2. 部署前确认

在 NAS 的 SSH 里执行：

```bash
docker --version            # 需要 20.10 以上
docker compose version      # 需要 v2（输出 Docker Compose version v2.x）
uname -m                    # x86_64 或 aarch64，都支持
```

没有 `docker compose`（只有 `docker-compose`）也能用，把下面所有命令里的
`docker compose` 换成 `docker-compose` 即可。

需要能访问外网以下载 Node 基础镜像和锁定的 npm 依赖。若 NAS 完全断外网，
见文末「离线部署」。

---

## 3. 三步部署（SSH，推荐）

假设目录放在 `/volume1/docker/mail-assistant`（威联通常见为
`/share/Container/mail-assistant`，普通 Linux 用 `/opt/mail-assistant`）。

### 第一步：上传并解压

用 File Station / WinSCP 把压缩包和对应的 `.sha256` 文件上传到目标目录的上一级。下例校验 ZIP，使用 tar.gz 时把 `archive` 改为对应文件名。

```bash
archive=mail-assistant-nas-0.1.0.zip
awk -v file="$archive" '$2 == file { print }' mail-assistant-nas-0.1.0.sha256 | sha256sum -c -
```

校验成功后解压：

```bash
cd /volume1/docker
unzip mail-assistant-nas-0.1.0.zip          # 方式 B 换成 mail-assistant-src-0.1.0.zip
# 或用 tar：tar -xzf mail-assistant-nas-0.1.0.tar.gz

# 包里带一层版本号目录，重命名成固定名字，后面所有命令的路径就不用跟着版本变
mv mail-assistant-nas-0.1.0 mail-assistant
cd mail-assistant
ls        # 应看到 Dockerfile、docker-compose.yml、.env.example、server/
```

> 解压后如果发现多套了一层（`mail-assistant-nas-0.1.0/mail-assistant-nas-0.1.0/`），
> 说明解压工具按 zip 内的相对路径又建了一层，进到有 `Dockerfile` 的那一层再操作即可。

### 第二步：写配置

```bash
cp .env.example .env
vi .env
```

**要改的关键两项：**

```ini
# 客户端登录用的令牌，自己定一串 32 位随机字符
APP_TOKEN=换成你自己的随机字符串

# 邮箱授权码的加密主密钥，64 位十六进制
ENCRYPTION_KEY=换成你自己的

# 端口被占用就换一个
HOST_PORT=3000
```

生成随机值的命令（在 NAS 上直接跑）：

```bash
openssl rand -hex 32     # 给 ENCRYPTION_KEY 用
openssl rand -hex 16     # 给 APP_TOKEN 用
```

两项都**留空也能启动**：程序会自动生成并写入 `./data/token.txt` 与
`./data/secret.key`。但自动生成的 Token 不好记，建议自己设。

> **两个提醒**
> 1. `ENCRYPTION_KEY` 一旦开始用（添加过邮箱账号）就**不要再改**，否则已保存的
>    授权码全部解不开，只能删账号重新添加。
> 2. 别用 Windows 记事本改 `.env` 再传上去：记事本可能加 BOM 头，导致第一行
>    配置读不到。要改就用 NAS 上的 `vi`，或者用 VS Code 存成「UTF-8 无 BOM」。

### 第三步：构建并启动

```bash
docker compose up -d --build
```

第一次会拉 `node:24-bookworm-slim`（约 80MB）并装依赖，耐心等。看到
`Container mail-assistant  Started` 就成功了。

```bash
docker compose ps                 # STATUS 里出现 (healthy) 就完全就绪
docker compose logs -f --tail=50  # 看启动日志，Ctrl+C 退出查看（不会停容器）
```

日志里会打印监听地址和 Token 来源，类似：

```
mail-assistant listening on http://0.0.0.0:3000
APP_TOKEN: 已从环境变量读取
```

最后验证：

```bash
curl -s http://127.0.0.1:3000/api/health        # 期望 {"ok":true,...}
curl -s -H "Authorization: Bearer 你的TOKEN" http://127.0.0.1:3000/api/stats
```

---

## 4. 群晖 Container Manager（图形界面）

不想用命令行时：

1. 把压缩包上传到 `docker/mail-assistant/` 并解压（File Station 右键「解压到当前文件夹」）。
2. 打开 **Container Manager → 项目 → 新增**。
3. 路径选 `/docker/mail-assistant`，项目名填 `mail-assistant`。
4. 来源选「使用现有的 docker-compose.yml」，它会自动读到编排文件。
5. **先点「环境」标签**把 `APP_TOKEN`、`ENCRYPTION_KEY`、`HOST_PORT` 填上
   （等价于文件里的 `.env`；两边都写时以项目里的环境变量为准）。
6. 下一步 → 完成，等待构建结束。构建日志在项目详情里能实时看。

威联通 QTS：**Container Station → 应用程序 → 创建**，选「从 YAML 导入」，
把 `docker-compose.yml` 内容粘进去，同样先设好环境变量。

**图形界面下容易踩的三个点：**

1. **端口冲突改不了**：界面上只能改容器环境变量，改不了 `ports`。若 3000 被占用，
   到「项目 → 操作 → 停用」，用 File Station 打开项目里的 `docker-compose.yml`，
   把 `"${HOST_PORT:-3000}:3000"` 直接改成 `"3001:3000"`，再启动。
2. **`.env` 在图形界面下不生效**：项目由界面托管，不会读你手写的 `.env`。
   `APP_TOKEN` / `ENCRYPTION_KEY` 请在「环境」标签里填；都不填也能跑，
   Token 会在首次启动时写到项目目录下的 `data/token.txt`（`data` 就在
   `docker-compose.yml` 旁边，File Station 进去就能看到）。
3. **`data` 目录属主是 root**：容器以 root 运行，`data/` 里的文件在 File Station
   里可能显示无权限。这是正常的，通过 `docker exec` 或 SSH 操作即可。

---

## 5. 客户端怎么连

| 端 | 填什么 |
|---|---|
| 浏览器 | `http://NAS的IP:3000` —— 直接就是完整界面，不需要额外部署前端 |
| Windows 桌面端 | 服务地址 `http://NAS的IP:3000`，Token 填 `.env` 里的 `APP_TOKEN` |
| iOS App | 同上，建议走 HTTPS（见下节） |

桌面端 Token 填错会提示 401，重进设置页改即可。

**必须用 HTTPS 的场景**：iPhone 上的 App、以及从公网访问。两个简单做法：

- **Tailscale**（推荐）：NAS 和手机都装 Tailscale，用 `http://tailscale分配的IP:3000`
  或开启 MagicDNS 后的域名访问，不出公网、不用买证书。
- **反向代理 + 证书**：群晖「控制面板 → 登录门户 → 高级 → 反向代理」，来源
  `https://mail.你的域名:443` → 目的地 `http://127.0.0.1:3000`。注意要把
  `Upgrade` / `Connection` 头透传（默认就带），并把超时调到 300 秒以上
  （首次接入大邮箱的同步可能较久）。

---

## 6. 配置项说明

| 变量 | 默认 | 说明 |
|---|---|---|
| `APP_TOKEN` | 自动生成 | 客户端访问 API 的令牌，写入 `./data/token.txt` |
| `ENCRYPTION_KEY` | 自动生成 | 邮箱授权码的加密密钥，写入 `./data/secret.key`，**勿改** |
| `HOST_PORT` | `3000` | NAS 上对外端口，容器内固定 3000 |
| `MAIL_ASSISTANT_IMAGE` | `mail-assistant:latest` | 镜像名称和标签，发布或回退时可用独立标签 |
| `MAIL_ASSISTANT_CONTAINER` | `mail-assistant` | 容器名称，隔离验证时改为独立名称 |
| `MAIL_ASSISTANT_DATA_DIR` | `./data` | 挂载到容器 `/app/data` 的宿主目录 |
| `SYNC_INTERVAL_MIN` | `5` | 自动同步间隔（分钟）。邮箱多或邮件多可调大到 10–15 |
| `SYNC_FLAGS_MAX` | `2000` | 单轮对齐已读/星标的邮件上限，超出只处理最新 N 封 |
| `POP_FETCH_BATCH` | `500` | POP3 单轮取信头数量，首次接入大邮箱要分几轮补齐 |
| `BODY_PREFETCH_PER_SYNC` | `20` | 每轮预取多少封正文供全文搜索；填 `0` 关闭 |
| `TZ` | `Asia/Shanghai` | 时区，影响列表时间显示 |
| `NPM_REGISTRY` | 淘宝镜像 | 构建时的依赖源 |
| `BUILD_SQLITE_FROM_SOURCE` | 空 | 设为 `1` 时现场编译 better-sqlite3，见排错 |

---

## 7. 数据、备份与恢复

默认数据目录是项目目录里的 **./data**。如果设置了 **MAIL_ASSISTANT_DATA_DIR**，下列命令中的 **data** 要换成实际目录下的同等路径，或者进入其父目录归档，再按 **data/** 的结构恢复。备份至少包含：

| 内容 | 用途 |
|---|---|
| **data/mail.db** 以及停机后仍存在的 **mail.db-wal** / **mail.db-shm** | 账号、邮件、文件夹、草稿、发信记录和全文索引 |
| **data/attachments/** | 收件及已发送邮件的附件 |
| **data/outbox/** | 草稿与未决发送关联的暂存附件 |
| **data/secret.key** / **data/token.txt** | 服务自动生成的密钥与令牌 |
| 实际使用的 **.env**，以及部署平台额外注入的值 | 保留外置的 **ENCRYPTION_KEY**、**APP_TOKEN** 和部署参数 |

### 停机备份

从当前 Compose 项目目录执行。示例使用默认数据路径和已有的 **.env**，备份放在项目目录之外。包包含敏感数据，请限制访问并将副本放到另一块磁盘或受控备份位置。

```bash
umask 077
backup_dir="$(cd .. && pwd)/mail-assistant-backups"
mkdir -p "$backup_dir"
archive="mail-backup-$(date +%Y%m%d-%H%M%S).tar.gz"

test ! -e "$backup_dir/$archive" &&
docker compose stop &&
tar -czf "$backup_dir/$archive" data .env &&
(cd "$backup_dir" && sha256sum "$archive" > "$archive.sha256") &&
docker compose start
```

如果备份过程中有命令失败，先检查日志和归档文件。需要恢复原服务时，在原目录运行 **docker compose start**。若令牌或加密密钥由群晖界面或外部环境注入，请在受控位置一并保存当时实际生效的值。解密依赖原来的密钥。

运行中的 SQLite 在线快照可用于检查数据库。完整恢复需要附件和暂存附件与数据库来自同一份停机备份。

### 恢复到空目录

先把相应版本的程序包解压到新目录。在其中执行以下命令，**archive** 用上一步生成的绝对路径替换：

```bash
archive=/volume1/docker/mail-assistant-backups/mail-backup-YYYYMMDD-HHMMSS.tar.gz

(cd "$(dirname "$archive")" && sha256sum -c "$(basename "$archive").sha256") &&
test ! -e data && test ! -e .env &&
tar -xzf "$archive"
```

解压后核对 **data/mail.db**、已有的 **attachments** 与 **outbox**，并恢复外部注入的配置。找不到凭据时先停留在恢复实例上检查配置，避免修改备份中的账号。用模拟库验收时，隔离实例应使用不同的目录、容器名、项目名和端口。

---

## 8. 升级、验证与回退

1. 记录当前安装包来源、镜像标识及生效的配置，保存旧程序包和本次完整停机备份。比对新归档的 SHA-256，查看包内 **release-manifest.json** 确认版本和源码来源。
2. 在新的版本目录解压程序包，用升级前的备份恢复 **data** 和 **.env**。保留旧目录和旧镜像。采用独立镜像标签可让镜像与发布目录一一对应。
3. 用测试数据先启动隔离实例并走一遍验收。生产切换时，停止旧实例后做最后一次停机备份，使用该份备份在新目录启动正式实例。两个运行中的实例各自使用独立的数据目录。
4. 核对 **docker compose ps**、**docker compose logs --tail=50** 和 **/api/health**。打开 Web，检查最近邮件、旧附件、带附件的草稿、正文搜索，以及邮箱授权是否能解密和同步。

隔离验证示例，在新目录中把下面几项写入已恢复的 **.env**，然后执行 **docker compose -p mail-assistant-check up -d --build**：

```dotenv
HOST_PORT=3100
MAIL_ASSISTANT_CONTAINER=mail-assistant-check
MAIL_ASSISTANT_IMAGE=mail-assistant:release-check
MAIL_ASSISTANT_DATA_DIR=./data
```

### 回退

停止新实例并保留其目录。用旧程序包和升级前归档在新目录恢复 **data** 与 **.env**，再启动旧版。新版本运行期间写入的草稿和其他本地变更仅保留在新目录，需要时从该目录单独找回。将升级后的数据库交给旧版启动超出兼容范围。

Web 刷新后使用服务端提供的界面。Windows 桌面端需安装对应版本才能使用其内置的新界面。

### 构建方验收

在仓库根目录准备 Node.js 24、Python 3 和 **tar**，安装 **server** 与 **app** 的锁定依赖。以下命令重新编译免编译包，在临时目录独立安装生产依赖，并用旧发布包演练升级及回退：

```bash
node deploy/nas/build-release.mjs all --out release/nas-build
node deploy/nas/verify-release.mjs release/nas-build/mail-assistant-nas-0.1.0 release/mail-assistant-nas-0.1.0
```

验收结果写入发布目录的 **verification.json**。没有可以当基线的旧发布包时可省略第二个参数，只执行归档检查和空库启动。记录中的本机启动检查与 NAS 上的 Docker 镜像构建、架构兼容性和挂载权限检查各有对应范围。

---

## 9. 排错

| 现象 | 原因与处理 |
|---|---|
| `docker compose build` 卡在 `npm ci` 很久 | 换镜像源：`.env` 里 `NPM_REGISTRY=` 试试 `https://registry.npmmirror.com`；或临时设 `docker compose build --build-arg NPM_REGISTRY=https://registry.npmjs.org` |
| 构建报 better-sqlite3 下载失败 / `prebuild-install` 超时 | GitHub 被墙。改成现场编译：`.env` 里设 `BUILD_SQLITE_FROM_SOURCE=1`，再 `docker compose up -d --build`（会多花 3–5 分钟） |
| 拉基础镜像超时 | 给 Docker 配加速器（群晖：Container Manager → 注册表 → 设置 → 新增镜像仓库），或先在能上网的机器 `docker pull node:24-bookworm-slim` 再 `docker save`/`load` |
| 容器反复重启（`Restarting`） | `docker compose logs --tail=80` 看真实报错。最常见是 `data` 目录权限问题：`sudo chown -R 0:0 data` |
| 端口被占用 `address already in use` | 改 `.env` 的 `HOST_PORT=3001`，再 `docker compose up -d` |
| `docker compose ps` 一直 `(health: starting)` | 启动后要给 20 秒预热；超过 2 分钟仍是 starting 就看日志，可能是数据库文件损坏 |
| 浏览器打开是空白页 / 404 | 确认包里 `server/web/index.html` 存在；镜像里 `WEB_DIR=/app/web`。若是反代后空白，检查是否把 `/` 也转发到了 3000 |
| 桌面端提示 401 | Token 不对。`cat data/token.txt` 或看 `.env` 的 `APP_TOKEN`，注意别带引号和空格 |
| 桌面端提示连接失败 | 先在本机 `curl http://NAS的IP:3000/api/health`。通不了就是防火墙/NAS 安全策略没放行端口 |
| 邮件时间差 8 小时 | `.env` 里 `TZ=Asia/Shanghai`，改完 `docker compose up -d` 重建 |
| 已读状态改了但网页版邮箱没变 | POP3 账号不支持回传（协议限制）。IMAP 账号才同步已读/星标 |
| 新建的文件夹手机上看不到 | 文件夹是建在服务器上的，手机邮件客户端需要重新加载文件夹列表 |
| 日志报 `Unsupported state or unable to authenticate data` | `ENCRYPTION_KEY` 与数据库不匹配，恢复原来的 `secret.key` 或原密钥 |
| 磁盘占用一直涨 | 日志已限制 10MB×3。占用大头是 `data/attachments` 与 `mail.db`，可在设置里清理账号缓存 |
| `docker compose` 报 `services.mail-assistant.ports` 无效 | compose 版本太旧（v1）。改用 `docker-compose` 命令，或升级 Docker 到 20.10+ |
| `.env` 改了不生效 | compose 只在 `up` 时读取 `.env`。改完必须 `docker compose up -d`（不能只 `restart`）；若是用群晖项目管理，见第 4 节的说明 |
| `data/token.txt` 找不到 | `data` 是相对 `docker-compose.yml` 的目录（`./data`）。用 `docker compose config` 看实际路径，或 `docker exec mail-assistant cat /app/data/token.txt` |
| 发信报 `501 5.1.7 Invalid address` | **发件地址那一格不是完整地址**，跟收件人无关。最常见是只填了短名（`zhangsan`），服务器收到的是 `MAIL FROM:<zhangsan>`。新版会在保存时按收信域名自动补成 `zhangsan@example.com`；老库里存了短名的话，重启一次即自动修复（日志会打「已把 N 个账号的发件地址补成完整地址」）。手动确认：设置里发件地址必须是 `name@domain`，且多数邮箱要求它等于登录账号 |
| 想知道 501 到底卡在哪一步 | `docker exec mail-assistant npm run smtp:diag`（可带账号名：`... smtp:diag -- WorkMail`）。它只做握手/认证/`MAIL FROM`/`RCPT TO`，不发正文，收件人不会收到信，每一步的服务器原话都会打出来 |

发信排错的小抄：`501 5.1.7` 是“发件地址不合法”，`535` / `Invalid login` 是授权码不对，
`wrong version number` 是端口与加密方式配反，`ETIMEDOUT` 是端口被网络阻断。这四类问题的处理方式完全不同，
先用上面的 `smtp:diag` 确认是哪一类，再动手改配置。

常用命令：

```bash
docker compose ps                        # 状态与健康
docker compose logs -f --tail=100        # 实时日志
docker compose restart                   # 只重启
docker compose down                      # 停止并删除容器（data 保留）
docker compose up -d --build             # 重建镜像并启动
docker stats mail-assistant              # CPU / 内存占用
```

---

## 10. 离线部署（NAS 完全不能上网）

找一台能上网、且 CPU 架构相同的机器（同为 x86_64 或同为 arm64）：

```bash
# 在能上网的机器上，进入解压后的目录
docker compose build
docker save mail-assistant:latest | gzip > mail-assistant-image.tar.gz
```

把 `mail-assistant-image.tar.gz` 和整个 `mail-assistant-nas` 目录一起传到 NAS：

```bash
docker load < mail-assistant-image.tar.gz
cd mail-assistant-nas
cp .env.example .env && vi .env      # 填 APP_TOKEN / ENCRYPTION_KEY
# 关键：不要 build，直接用载入的镜像启动
docker compose up -d --no-build
```

> 注意宿主机架构必须一致（x86_64 机器构建的镜像不能在 arm64 NAS 上跑）。

---

## 11. 卸载 / 彻底重置

```bash
cd /volume1/docker/mail-assistant
docker compose down                # 停容器，data 还在
docker rmi mail-assistant:latest   # 删镜像（可选）

# 彻底清空（会删掉所有邮件缓存、账号、附件，不可恢复）
rm -rf data
```

重装后如果 `.env` 里 `ENCRYPTION_KEY` 还是原来那个，但 `data` 已删，
程序会用这个密钥重新建库，不影响使用；邮箱账号需要重新添加。

