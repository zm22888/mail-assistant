/**
 * 邮件助理 · 桌面端主进程（Electron）
 *
 * 设计要点：
 *  1. UI 直接用 app/server/web（Expo web export）的产物，打包时复制到 desktop/web。
 *  2. 用本地 HTTP 服务托管静态文件，而不是 file:// —— Expo 产物里的资源是
 *     /_expo/static/... 这种绝对路径，file:// 下会 404；本地 http 还能让
 *     localStorage 的 origin 保持稳定（端口固定，占用时顺延并记住）。
 *  3. 后端仍在 NAS 上，由应用内设置页配置地址，桌面端只负责窗口 / 托盘 / 外链。
 */
const { app, BrowserWindow, Tray, Menu, Notification, shell, nativeImage, nativeTheme } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');

const WEB_DIR = path.join(__dirname, 'web');
const APP_ICON = path.join(__dirname, 'assets', 'icon.png');
const DEFAULT_PORT = 49531;
/** 窗口底色：首屏渲染前的画布色，跟界面主题保持一致，避免开窗闪一下白 */
const BG = { light: '#F4F3EF', dark: '#131416' };
/**
 * 标题栏方案：Windows 的原生窗口边框由 DWM 绘制，Electron 只能通过
 * nativeTheme 影响页面里的 prefers-color-scheme，画不到边框上（实测深色页面
 * 配白色标题栏）。所以改成 titleBarStyle:'hidden' + titleBarOverlay ——
 * 标题栏背景与最小化/最大化/关闭按钮的颜色都可以自己指定。
 */
const TB_HEIGHT = 40;
/** 窗口控件（最小化/最大化/关闭）符号色，跟着主题走 */
const TB_SYMBOL = { light: '#3F444C', dark: '#CFD3DA' };
/** 调试/自检时可用环境变量避开正在运行的另一份实例 */
const FORCED_PORT = Number(process.env.MAIL_DESKTOP_PORT) || 0;

/**
 * 原生窗口外观（Windows/Linux 的标题栏、边框、系统菜单，macOS 的标题栏）由
 * nativeTheme 控制，和页面的 CSS 完全无关 —— 只改 CSS 的话深色模式下会留下
 * 一条白色标题栏。
 *
 * pinned = true 表示用户在应用里手动选过主题，此时把标题栏主题钉死；
 * pinned = false 表示「跟随系统」，交还给系统，日落自动切换时两边同步。
 */
function applyNativeTheme(mode, pinned = true) {
  try {
    nativeTheme.themeSource = pinned ? (mode === 'dark' ? 'dark' : 'light') : 'system';
  } catch {
    /* 老版本 Electron 没有这个属性时忽略 */
  }
}

const IS_MAC = process.platform === 'darwin';

/** 标题栏（overlay）配色：随主题切换，不重建窗口 */
function applyTitleBar(mode, pinned = true) {
  applyNativeTheme(mode, pinned);
  if (!win || win.isDestroyed() || IS_MAC) return;
  try {
    win.setTitleBarOverlay({ color: BG[mode], symbolColor: TB_SYMBOL[mode], height: TB_HEIGHT });
  } catch {
    /* 非 overlay 窗口（比如 macOS）忽略 */
  }
}

let win = null;
let tray = null;
let server = null;
let port = 0;
let quitting = false;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
};

function configPath() {
  return path.join(app.getPath('userData'), 'desktop.json');
}

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    return {};
  }
}

function writeConfig(patch) {
  try {
    const next = { ...readConfig(), ...patch };
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(next, null, 2));
  } catch {
    /* 配置写不进去不影响使用 */
  }
}

/** 顺序尝试端口，避开已被占用的（EADDRINUSE 时顺延） */
function listen(server, startPort, attempts = 10) {
  return new Promise((resolve, reject) => {
    let tried = 0;
    const tryPort = (p) => {
      const onError = (err) => {
        if (err.code === 'EADDRINUSE' && tried < attempts) {
          tried += 1;
          server.removeListener('error', onError);
          tryPort(p + 1);
          return;
        }
        reject(err);
      };
      server.once('error', onError);
      server.listen(p, '127.0.0.1', () => {
        server.removeListener('error', onError);
        resolve(p);
      });
    };
    tryPort(startPort);
  });
}

function startStaticServer() {
  return new Promise(async (resolve, reject) => {
    if (!fs.existsSync(path.join(WEB_DIR, 'index.html'))) {
      reject(new Error(`找不到 Web 产物：${WEB_DIR}\n请先执行 npm run sync:web`));
      return;
    }
    server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        // 界面切换明暗时回调：换成对应窗口底色，缩放/重绘时不会露出旧色
        if (reqUrl.pathname === '/__shell/theme') {
          const mode = reqUrl.searchParams.get('m') === 'dark' ? 'dark' : 'light';
          const pinned = reqUrl.searchParams.get('pin') !== '0';
          try {
            if (win && !win.isDestroyed()) win.setBackgroundColor(BG[mode]);
            applyTitleBar(mode, pinned);
            writeConfig({ theme: mode, themePinned: pinned });
          } catch {
            /* 窗口已销毁时忽略 */
          }
          res.writeHead(204).end();
          return;
        }
        // 桌面原生系统通知（由渲染层检测到新邮件事件时 POST 触发）
        if (reqUrl.pathname === '/__shell/notify' && req.method === 'POST') {
          let raw = '';
          req.on('data', (chunk) => {
            if (raw.length < 16_384) raw += chunk.toString('utf8');
          });
          req.on('end', () => {
            try {
              const payload = raw ? JSON.parse(raw) : {};
              const title = String(payload.title || '邮件助理').slice(0, 120);
              const body = String(payload.body || '').slice(0, 240);
              const messageId = typeof payload.messageId === 'string' && payload.messageId ? payload.messageId : null;
              if (Notification.isSupported()) {
                const n = new Notification({
                  title,
                  body,
                  icon: fs.existsSync(APP_ICON) ? APP_ICON : undefined,
                });
                n.on('click', () => {
                  if (win && !win.isDestroyed()) {
                    if (win.isMinimized()) win.restore();
                    win.show();
                    win.focus();
                    if (messageId) {
                      void win.webContents
                        .executeJavaScript(`window.__mailOpenMessage && window.__mailOpenMessage(${JSON.stringify(messageId)})`)
                        .catch(() => {});
                    }
                  }
                });
                n.show();
              }
            } catch {
              /* 忽略畸形载荷 */
            }
            res.writeHead(204).end();
          });
          return;
        }
        // 托盘未读数提示更新（macOS 同步 Dock 角标）
        if (reqUrl.pathname === '/__shell/badge') {
          const unread = Math.max(0, Math.trunc(Number(reqUrl.searchParams.get('unread')) || 0));
          try {
            if (tray) tray.setToolTip(unread > 0 ? `邮件助理（${unread} 封未读）` : '邮件助理');
            if (IS_MAC && app.dock) app.dock.setBadge(unread > 0 ? (unread > 99 ? '99+' : String(unread)) : '');
          } catch {
            /* 托盘未创建时忽略 */
          }
          res.writeHead(204).end();
          return;
        }
        const rawPath = decodeURIComponent(reqUrl.pathname || '/');
        const rel = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '');
        const target = path.resolve(WEB_DIR, rel);
        // 目录穿越防护
        if (!target.startsWith(path.resolve(WEB_DIR) + path.sep) && target !== path.resolve(WEB_DIR, 'index.html')) {
          res.writeHead(403).end('forbidden');
          return;
        }
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
          const ext = path.extname(target).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=3600',
          });
          fs.createReadStream(target).pipe(res);
          return;
        }
        // 单页应用兜底
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        fs.createReadStream(path.join(WEB_DIR, 'index.html')).pipe(res);
      } catch (err) {
        res.writeHead(500).end(String(err));
      }
    });
    try {
      const saved = FORCED_PORT || Number(readConfig().port) || DEFAULT_PORT;
      port = await listen(server, saved);
      if (saved !== port) writeConfig({ port });
      resolve(port);
    } catch (err) {
      reject(err);
    }
  });
}

function trayIcon() {
  const candidates = [APP_ICON, path.join(WEB_DIR, 'favicon.ico')];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) return img.resize({ width: 16, height: 16 });
    }
  }
  return nativeImage.createEmpty();
}

function createWindow() {
  const forcedSize = (process.env.MAIL_DESKTOP_SIZE || '').split('x').map(Number);
  const cfg = readConfig();
  const presetTheme = process.env.MAIL_DESKTOP_THEME;
  const savedTheme = presetTheme === 'dark' || presetTheme === 'light' ? presetTheme : cfg.theme === 'dark' ? 'dark' : 'light';
  /** 没记录过用户选择时按「跟随系统」处理，交给 OS 决定标题栏明暗 */
  const savedPinned = presetTheme ? true : cfg.themePinned !== undefined ? Boolean(cfg.themePinned) : Boolean(cfg.theme);
  // 必须在建窗之前设好，否则首帧标题栏还是上一次/系统的配色
  applyNativeTheme(savedTheme, savedPinned);
  win = new BrowserWindow({
    width: forcedSize[0] || 1440,
    height: forcedSize[1] || 920,
    minWidth: 420,
    minHeight: 560,
    title: '邮件助理',
    backgroundColor: BG[savedTheme],
    autoHideMenuBar: true,
    // Windows/Linux 用 hidden + titleBarOverlay 自定义配色；macOS 用 hiddenInset 让红绿灯居中于 40px 顶部拖动条内
    titleBarStyle: IS_MAC ? 'hiddenInset' : 'hidden',
    ...(IS_MAC
      ? { trafficLightPosition: { x: 14, y: 12 } }
      : { titleBarOverlay: { color: BG[savedTheme], symbolColor: TB_SYMBOL[savedTheme], height: TB_HEIGHT } }),
    icon: fs.existsSync(APP_ICON) ? APP_ICON : path.join(WEB_DIR, 'favicon.ico'),
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  win.loadURL(`http://127.0.0.1:${port}/`);
  win.once('ready-to-show', () => win.show());

  // 邮件里的链接一律交给系统浏览器，不在应用内打开
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${port}`)) {
      event.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });

  // 关闭窗口 = 收进托盘；真正退出走托盘菜单或 Cmd/Ctrl+Q
  win.on('close', (event) => {
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });

  /**
   * 调试辅助：非自检模式下也允许注入后端地址/主题，便于手工核对界面。
   * （正常启动时这两个环境变量都不存在，不会执行）
   */
  if (!process.env.MAIL_DESKTOP_SMOKE) {
    const presetTheme = process.env.MAIL_DESKTOP_THEME;
    const seeds = [];
    if (presetTheme === 'dark' || presetTheme === 'light') {
      seeds.push(`localStorage.setItem('mail-assistant-theme', '${presetTheme}')`);
    }
    if (process.env.MAIL_DESKTOP_PRESET) {
      seeds.push(`localStorage.setItem('mail-assistant-settings', ${JSON.stringify(process.env.MAIL_DESKTOP_PRESET)})`);
    }
    if (seeds.length) {
      win.webContents.once('did-finish-load', () => {
        void win.webContents.executeJavaScript(`${seeds.join('; ')}; location.reload();`).catch(() => {});
      });
    }
  }

  /**
   * 自检模式（仅用于自动化验证，正常使用不会触发）：
   *   MAIL_DESKTOP_SMOKE=<截图路径> [MAIL_DESKTOP_PRESET='{"baseUrl":"...","token":"..."}']
   * 会写入设置、重载页面、截图并打印 DOM 摘要，然后退出。
   */
  if (process.env.MAIL_DESKTOP_SMOKE) {
    win.webContents.once('did-finish-load', async () => {
      try {
        const preset = process.env.MAIL_DESKTOP_PRESET;
        /** 可选：预设主题，用于自动化截取深色界面 */
        const presetTheme = process.env.MAIL_DESKTOP_THEME;
        const seeds = [];
        if (presetTheme === 'dark' || presetTheme === 'light') {
          seeds.push(`localStorage.setItem('mail-assistant-theme', '${presetTheme}')`);
        }
        if (preset) {
          seeds.push(`localStorage.setItem('mail-assistant-settings', ${JSON.stringify(preset)})`);
        }
        if (seeds.length) {
          await win.webContents.executeJavaScript(`${seeds.join('; ')}; location.reload();`);
          await new Promise((r) => setTimeout(r, 7000));
        } else {
          await new Promise((r) => setTimeout(r, 2500));
        }
        // 可选：放大页面便于检查像素级细节（默认归位到 1，避免上一次的缩放被记住）
        win.webContents.setZoomFactor(Number(process.env.MAIL_DESKTOP_ZOOM) || 1);
        // 可选：在截图前执行一段页面脚本（用于自动化验证交互态，如选中邮件）
        const extra = process.env.MAIL_DESKTOP_SMOKE_JS;
        if (extra) {
          await win.webContents.executeJavaScript(extra);
          await new Promise((r) => setTimeout(r, 2200));
        }
        const out = process.env.MAIL_DESKTOP_SMOKE;
        if (out && out !== '1') {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(out, img.toPNG());
        }
        const info = await win.webContents.executeJavaScript(
          `JSON.stringify({ title: document.title, url: location.href, text: ((document.querySelector('#root')||{}).innerText||'').replace(/\\s+/g,' ').slice(0,200) })`,
        );
        console.log('[smoke]', info);
      } catch (err) {
        console.error('[smoke] 失败:', err && err.message ? err.message : err);
      } finally {
        quitting = true;
        app.quit();
      }
    });
  }
}

function createMacMenu() {
  if (!IS_MAC) return;
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about', label: '关于邮件助理' },
        { type: 'separator' },
        { role: 'hide', label: '隐藏邮件助理' },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        {
          label: '退出邮件助理',
          accelerator: 'Command+Q',
          click: () => {
            quitting = true;
            app.quit();
          },
        },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        {
          label: '重新加载界面',
          accelerator: 'Command+R',
          click: () => {
            if (win && !win.isDestroyed()) win.webContents.reloadIgnoringCache();
          },
        },
        { role: 'togglefullscreen', label: '切换全屏' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { role: 'close', label: '关闭窗口' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  try {
    tray = new Tray(trayIcon());
  } catch {
    return;
  }
  const menu = Menu.buildFromTemplate([
    { label: '显示邮件助理', click: () => { win.show(); win.focus(); } },
    { label: '重新加载界面', click: () => win.webContents.reloadIgnoringCache() },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setToolTip('邮件助理');
  tray.setContextMenu(menu);
  tray.on('click', () => {
    if (win.isVisible() && !win.isMinimized()) win.hide();
    else { win.show(); win.focus(); }
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });

  app.setAppUserModelId('com.grgzt.mailassistant');
  app.setName('邮件助理');

  app.whenReady().then(async () => {
    try {
      await startStaticServer();
    } catch (err) {
      const { dialog } = require('electron');
      dialog.showErrorBox('启动失败', String(err && err.message ? err.message : err));
      app.quit();
      return;
    }
    createMacMenu();
    createWindow();
    createTray();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
      else if (win) win.show();
    });
  });

  app.on('before-quit', () => {
    quitting = true;
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      /* 有托盘常驻，不随窗口关闭退出 */
    }
  });
  app.on('quit', () => {
    if (server) server.close();
  });
}
