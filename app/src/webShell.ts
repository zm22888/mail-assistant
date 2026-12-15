/**
 * Web / Electron 外壳样式：滚动条、字体平滑、选中色、加载动画、主题变量。
 *
 * React Native Web 只负责组件内的样式，html/body 级别的观感（比如滚动条
 * 在 Windows 上是又宽又亮的方条）需要在这里补一刀。原生端直接跳过。
 *
 * 主题切换时只替换 #mail-theme-style 的内容，不重建节点，避免闪一下。
 */
import { Platform } from 'react-native';
import { font, palettes, type ThemeMode } from './theme';

const SHELL_ID = 'mail-shell-style';
const THEME_ID = 'mail-theme-style';
/** 与 desktop/main.js 里的 TB_HEIGHT 保持一致（单位：CSS px = DIP） */
const TB_H = 40;
/** 右上角窗口控件（最小化/最大化/关闭）占掉的宽度，拖动区域要避开 */
const TB_CONTROLS = 138;

/** 是否跑在 Electron 里（Electron 的 UA 一定带 Electron/x.y.z） */
function isElectron(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return /\bElectron\//.test((globalThis as any).navigator?.userAgent || '');
  } catch {
    return false;
  }
}

function isMacOS(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const nav = (globalThis as any).navigator;
    return /Mac|Darwin/i.test(nav?.platform || nav?.userAgent || '');
  } catch {
    return false;
  }
}

function doc(): Document | undefined {
  if (Platform.OS !== 'web') return undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (globalThis as any).document as Document | undefined;
}

/** 一次性注入：结构相关的样式（不随主题变化） */
export function installWebShell() {
  const d = doc();
  if (!d || d.getElementById(SHELL_ID)) return;

  const style = d.createElement('style');
  style.id = SHELL_ID;
  style.textContent = `
    html, body, #root { height: 100%; }
    body {
      margin: 0;
      -webkit-font-smoothing: antialiased;
      -moz-osx-font-smoothing: grayscale;
      text-rendering: optimizeLegibility;
      overscroll-behavior: none;
      transition: background-color 160ms ease;
    }
    *, *::before, *::after { box-sizing: border-box; }
    ::-webkit-scrollbar { width: 10px; height: 10px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb {
      border-radius: 8px;
      border: 3px solid transparent;
      background-clip: content-box;
      background-color: var(--scroll);
    }
    ::-webkit-scrollbar-thumb:hover { background-color: var(--scroll-hover); }
    ::-webkit-scrollbar-corner { background: transparent; }
    * { -webkit-tap-highlight-color: transparent; }
    input, textarea, button { font-family: ${font.family}; }
    input::placeholder, textarea::placeholder { color: var(--faint); }
    input:focus, textarea:focus { outline: none; }
    @keyframes spin { to { transform: rotate(360deg); } }

    /* 桌面端：窗口用 titleBarOverlay，顶部 TB_H 像素被系统标题栏占掉，
       这里给它让位，并铺一条可拖动区域（否则整个窗口拖不动）。 */
    html.is-electron body { padding-top: ${TB_H}px; overflow: hidden; }
    html.is-electron #mail-titlebar-drag {
      position: fixed;
      top: 0;
      left: 0;
      right: ${TB_CONTROLS}px;
      height: ${TB_H}px;
      -webkit-app-region: drag;
      z-index: 2147483646;
    }
    html.is-electron.is-mac #mail-titlebar-drag {
      left: 84px;
      right: 0;
    }
  `;
  d.head.appendChild(style);

  // Electron 里才装这个拖动条（手机上访问同一个后端时不受影响）
  if (isElectron()) {
    d.documentElement.classList.add('is-electron');
    if (isMacOS()) d.documentElement.classList.add('is-mac');
    if (!d.getElementById('mail-titlebar-drag')) {
      const bar = d.createElement('div');
      bar.id = 'mail-titlebar-drag';
      d.body.appendChild(bar);
    }
  }
}

/**
 * 主题相关：写 CSS 变量 + data-theme（方便调试与后续扩展），
 * 顺便告诉 Electron 主进程换窗口底色与原生标题栏配色。
 *
 * pinned = 用户是否手动选过主题：选过就把标题栏钉在该主题上；
 * 没选过则让主进程交还给系统，日落自动切换时标题栏与页面一起变。
 */
export function applyShellTheme(mode: ThemeMode, pinned = true) {
  const d = doc();
  if (!d) return;
  const c = palettes[mode];

  d.documentElement.dataset.theme = mode;
  // 让原生控件（滚动条、表单、默认对话框）跟着走暗色
  d.documentElement.style.colorScheme = mode;

  let style = d.getElementById(THEME_ID) as HTMLStyleElement | null;
  if (!style) {
    style = d.createElement('style');
    style.id = THEME_ID;
    d.head.appendChild(style);
  }
  style.textContent = `
    :root {
      --canvas: ${c.canvas};
      --surface: ${c.surface};
      --ink: ${c.ink};
      --faint: ${c.faint};
      --accent-soft: ${c.accentSoft2};
      --scroll: ${mode === 'dark' ? '#3A3E45' : '#D6D2C9'};
      --scroll-hover: ${mode === 'dark' ? '#4C5158' : '#C2BDB3'};
      color-scheme: ${mode};
    }
    body { background: ${c.canvas}; color: ${c.ink}; }
    ::selection { background: ${c.accentSoft2}; color: ${c.ink}; }
  `;

  // Electron：窗口底色 + 原生标题栏（Windows 的标题栏不吃 CSS，只能走 nativeTheme）
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loc = (globalThis as any).location as Location | undefined;
  if (loc && loc.protocol === 'http:' && /^127\.0\.0\.1|^localhost/.test(loc.hostname)) {
    void fetch(`/__shell/theme?m=${mode}&pin=${pinned ? '1' : '0'}`, { method: 'POST' }).catch(() => {});
  }
}

export function isElectronApp(): boolean {
  return Platform.OS === 'web' && isElectron();
}

function isLocalShell(): boolean {
  if (Platform.OS !== 'web') return false;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const loc = (globalThis as any).location as Location | undefined;
  return Boolean(isElectron() && loc && loc.protocol === 'http:' && /^127\.0\.0\.1|^localhost/.test(loc.hostname));
}

/** 推送桌面端原生通知（Electron 走 /__shell/notify；普通浏览器走 Web Notification API） */
export function showDesktopNotification(
  ev: { title: string; body: string; messageId?: string | null },
  onOpenMessage?: (id: string) => void,
): void {
  if (Platform.OS !== 'web') return;
  if (isLocalShell()) {
    void fetch('/__shell/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ev),
    }).catch(() => {});
    return;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const g = globalThis as any;
    if (typeof g.Notification === 'function' && g.Notification.permission === 'granted') {
      const n = new g.Notification(ev.title, { body: ev.body });
      n.onclick = () => {
        try {
          g.window?.focus?.();
        } catch {
          /* ignore */
        }
        if (ev.messageId) onOpenMessage?.(ev.messageId);
      };
    }
  } catch {
    /* 浏览器不支持通知时静默跳过 */
  }
}

export function browserNotificationPermission(): 'unsupported' | 'electron' | 'default' | 'granted' | 'denied' {
  if (Platform.OS !== 'web') return 'unsupported';
  if (isLocalShell()) return 'electron';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as any;
  if (typeof g.Notification !== 'function') return 'unsupported';
  return g.Notification.permission || 'default';
}

export async function requestBrowserNotificationPermission(): Promise<'granted' | 'denied' | 'default' | 'unsupported'> {
  if (Platform.OS !== 'web') return 'unsupported';
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as any;
  if (typeof g.Notification !== 'function') return 'unsupported';
  return (await g.Notification.requestPermission()) as 'granted' | 'denied' | 'default';
}

/** 更新托盘未读提示与浏览器标签页未读数 */
export function updateDesktopBadge(unread: number): void {
  const d = doc();
  if (!d) return;
  const n = Math.max(0, Math.trunc(unread || 0));
  d.title = n > 0 ? `(${n}) 邮件助理` : '邮件助理';
  if (isLocalShell()) {
    void fetch(`/__shell/badge?unread=${n}`, { method: 'POST' }).catch(() => {});
  }
}

/** 注册来自 Electron 通知点击的「打开邮件」回调 */
export function registerShellOpenMessage(handler: (id: string) => void): () => void {
  if (Platform.OS !== 'web') return () => {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as any;
  g.__mailOpenMessage = handler;
  return () => {
    if (g.__mailOpenMessage === handler) delete g.__mailOpenMessage;
  };
}
