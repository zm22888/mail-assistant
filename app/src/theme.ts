/**
 * 设计系统：色彩 / 间距 / 圆角 / 阴影 / 字体 + 格式化工具
 *
 * 视觉方向「安静的纸」：暖白画布 + 纯白卡片 + 发丝级分隔线，
 * 唯一的强调色是深钴蓝（操作）与琥珀色（星标），避免花哨。
 * 夜间版是同一套色相压暗，不是简单反色：画布比卡片更暗，
 * 分隔线用「抬亮」而不是「压黑」来表达层级。
 *
 * 组件不直接 import 颜色常量，而是通过 ThemeProvider 的
 * useColors() / useStyles() 取当前主题，切换时才有得重算。
 */
import { Platform, type ViewStyle } from 'react-native';
import type { Api } from './api';

export type ThemeMode = 'light' | 'dark';

export interface Palette {
  /** 画布底色 */
  canvas: string;
  /** 卡片 / 列表 / 阅读栏底色 */
  surface: string;
  /** 次级卡面：已读行、附件卡、账号行（比 surface 低半级） */
  surfaceAlt: string;
  /** 侧边栏底色 */
  rail: string;
  /** 悬停 / 选中底色 */
  hover: string;
  active: string;
  /** 输入框、搜索框底色 */
  field: string;
  /** 分段控件轨道这类「凹陷」区域 */
  sunken: string;
  /** 浮在卡片之上的一层（选中的分段、开关滑块），深色下必须比卡片更亮 */
  raised: string;

  ink: string;
  ink2: string;
  sub: string;
  faint: string;

  line: string;
  lineSoft: string;
  lineStrong: string;

  /** 文字 / 图标用的强调色（要能在当前底色上读清楚） */
  accent: string;
  /** 实心按钮 / 品牌块的填充色（要能压住白字） */
  accentFill: string;
  accentPressed: string;
  accentSoft: string;
  accentSoft2: string;

  star: string;
  starSoft: string;
  starOff: string;

  danger: string;
  dangerSoft: string;
  ok: string;
  okSoft: string;
  warn: string;

  /** 始终是纯白：只用于强调色背景上的文字与图标 */
  white: string;
}

export const lightColors: Palette = {
  canvas: '#F4F3EF',
  surface: '#FFFFFF',
  surfaceAlt: '#FCFBF9',
  rail: '#FAF9F6',
  hover: '#F1EFEA',
  active: '#E9E6DF',
  field: '#F7F6F3',
  sunken: '#F2F0EB',
  raised: '#FFFFFF',

  ink: '#191A1D',
  ink2: '#3F444C',
  sub: '#71767F',
  faint: '#9CA1A9',

  line: '#E7E4DE',
  lineSoft: '#F0EDE8',
  lineStrong: '#DAD5CC',

  accent: '#2E4CD8',
  accentFill: '#2E4CD8',
  accentPressed: '#233CAE',
  accentSoft: '#EEF1FE',
  accentSoft2: '#E0E6FD',

  star: '#E0A11B',
  starSoft: '#FDF6E7',
  starOff: '#C6C9CE',

  danger: '#C0392B',
  dangerSoft: '#FCF0EE',
  ok: '#2E7D5B',
  okSoft: '#EDF6F1',
  warn: '#B7791F',

  white: '#FFFFFF',
};

export const darkColors: Palette = {
  canvas: '#131416',
  surface: '#1A1C1F',
  surfaceAlt: '#17191B',
  rail: '#151618',
  hover: '#24262A',
  active: '#2C2F34',
  field: '#202226',
  sunken: '#101113',
  raised: '#2E3138',

  ink: '#E8E9EC',
  ink2: '#C3C7CE',
  sub: '#8F949D',
  faint: '#6B7079',

  line: '#2A2D32',
  lineSoft: '#23262A',
  lineStrong: '#3A3E45',

  accent: '#8AA0FF',
  accentFill: '#4356D8',
  accentPressed: '#3746BC',
  accentSoft: '#1F2438',
  accentSoft2: '#2A3050',

  star: '#F0B544',
  starSoft: '#2F2716',
  starOff: '#4A4F58',

  danger: '#F07A72',
  dangerSoft: '#2E1D1D',
  ok: '#5FC49A',
  okSoft: '#17281F',
  warn: '#E2B15F',

  white: '#FFFFFF',
};

export const palettes: Record<ThemeMode, Palette> = {
  light: lightColors,
  dark: darkColors,
};

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 28 };

export const radius = { sm: 6, md: 9, lg: 12, xl: 16, pill: 999 };

/**
 * 字体：Windows 上优先 Segoe UI Variable（有光学尺寸），
 * 中文回退到微软雅黑；原生端只能用单一字族，交给系统默认。
 */
export const font = {
  family: Platform.select({
    web:
      '"Segoe UI Variable Text", "Segoe UI", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif',
    default: undefined,
  }) as string | undefined,
  mono: Platform.select({
    web: 'ui-monospace, "Cascadia Mono", "SFMono-Regular", Consolas, monospace',
    default: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  }) as string,
};

/** 发丝线宽：web 用 1px（整数像素更锐利），原生用 hairline */
export const hairline = Platform.OS === 'web' ? 1 : 0.5;

export interface Shadows {
  /** 卡片浮起一级 */
  card: ViewStyle;
  /** 浮层 / 选中项 */
  pop: ViewStyle;
}

export const lightShadow: Shadows = {
  card: Platform.select<ViewStyle>({
    web: { boxShadow: '0 1px 2px rgba(25, 26, 29, 0.06), 0 1px 1px rgba(25, 26, 29, 0.04)' },
    default: {
      shadowColor: '#191A1D',
      shadowOpacity: 0.07,
      shadowRadius: 4,
      shadowOffset: { width: 0, height: 1 },
      elevation: 1,
    },
  }) as ViewStyle,
  pop: Platform.select<ViewStyle>({
    web: { boxShadow: '0 6px 20px rgba(25, 26, 29, 0.10), 0 2px 6px rgba(25, 26, 29, 0.06)' },
    default: {
      shadowColor: '#191A1D',
      shadowOpacity: 0.12,
      shadowRadius: 12,
      shadowOffset: { width: 0, height: 4 },
      elevation: 4,
    },
  }) as ViewStyle,
};

/** 夜间阴影要更重，否则在深底上完全看不出来 */
export const darkShadow: Shadows = {
  card: Platform.select<ViewStyle>({
    web: { boxShadow: '0 1px 2px rgba(0, 0, 0, 0.45), 0 1px 1px rgba(0, 0, 0, 0.3)' },
    default: {
      shadowColor: '#000000',
      shadowOpacity: 0.45,
      shadowRadius: 4,
      shadowOffset: { width: 0, height: 1 },
      elevation: 2,
    },
  }) as ViewStyle,
  pop: Platform.select<ViewStyle>({
    web: { boxShadow: '0 8px 24px rgba(0, 0, 0, 0.55), 0 2px 6px rgba(0, 0, 0, 0.4)' },
    default: {
      shadowColor: '#000000',
      shadowOpacity: 0.6,
      shadowRadius: 14,
      shadowOffset: { width: 0, height: 4 },
      elevation: 6,
    },
  }) as ViewStyle,
};

export const shadows: Record<ThemeMode, Shadows> = {
  light: lightShadow,
  dark: darkShadow,
};

// ---------------------------------------------------------------------------
// 格式化
// ---------------------------------------------------------------------------

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function pad(n: number) {
  return n < 10 ? `0${n}` : String(n);
}

function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 列表里的紧凑时间：今天 → 时:分；昨天 → 昨天；本周 → 周几；更早 → 月/日 */
export function fmtListTime(ms?: number | null): string {
  if (!ms) return '';
  const d = new Date(ms);
  const today = startOfDay(new Date());
  const day = startOfDay(d);
  const diffDays = Math.round((today - day) / 86_400_000);
  if (diffDays <= 0) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (diffDays === 1) return '昨天';
  if (diffDays < 7) return WEEK[d.getDay()];
  if (d.getFullYear() === new Date().getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())}`;
}

/** 阅读页的完整时间：2026年11月17日 15:29 */
export function fmtFullTime(ms?: number | null): string {
  if (!ms) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtTime(ms?: number | null): string {
  return fmtListTime(ms);
}

export function fmtSize(n?: number | null): string {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 摘要清洗：邮件摘要里常混进跟踪链接与压缩成一行的 HTML 残留，
 * 直接显示会是一大串 percent-encoded 地址，列表里非常难看。
 */
export function cleanSnippet(s?: string | null): string {
  if (!s) return '';
  const t = s
    .replace(/https?:\/\/\S+/gi, ' ')
    // 摘要里还常见没有 scheme 的裸链接，以及 MIME 残留的图片/内联地址
    .replace(/\b[\w.-]+\.(?:com|cn|net|org|io|co|me|tv|info|xyz|gov|edu)(?:\/\S*)?/gi, ' ')
    .replace(/\S+\.(?:png|jpe?g|gif|webp|css|js)\b/gi, ' ')
    .replace(/<[^>]{0,200}>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&[a-z]{2,8};/gi, ' ')
    .replace(/[\u00a0\u200b\u200c\u200d\u034f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[-–—_~·|,，。:：()[\]（）【】<>《》\s]+/, '')
    .trim();
  // 整段只剩标点（常见于只有跟踪链接的营销邮件）时视为空
  return /^[^\p{L}\p{N}]+$/u.test(t) ? '' : t;
}

/** 相对时间：刚刚 / 3 分钟前 / 2 小时前 / 昨天 */export function fmtRelative(ms?: number | null): string {
  if (!ms) return '从未同步';
  const diff = Date.now() - ms;
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 172_800_000) return '昨天';
  return fmtListTime(ms);
}

/** 发件人显示名：优先昵称，其次 @ 前缀 */
export function displayName(name?: string | null, addr?: string | null): string {
  const n = name?.trim();
  if (n) return n.replace(/^["']|["']$/g, '');
  const a = addr?.trim();
  if (a) return a.split('@')[0];
  return '未知发件人';
}

/** 头像首字：中文取首字，英文取首字母，邮箱取 @ 前首字母 */
export function initialOf(name?: string | null, addr?: string | null): string {
  const n = (name?.trim() || addr?.trim() || '?').replace(/^["']|["']$/g, '');
  const ch = Array.from(n)[0] ?? '?';
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch;
}

/** 由字符串稳定映射到一组低饱和头像底色（避免每封邮件颜色乱跳） */
interface Tint {
  bg: string;
  fg: string;
}

const AVATAR_TINTS: Record<ThemeMode, Tint[]> = {
  light: [
    { bg: '#E8ECFB', fg: '#2E4CD8' },
    { bg: '#FBEEDC', fg: '#A9691A' },
    { bg: '#E7F3EC', fg: '#2E7D5B' },
    { bg: '#F7E8EA', fg: '#AE4351' },
    { bg: '#EDE8F7', fg: '#6247AA' },
    { bg: '#E4F1F4', fg: '#246B7A' },
    { bg: '#F3EFE3', fg: '#8A6D2F' },
    { bg: '#EBEBEF', fg: '#4A4F58' },
  ],
  // 夜间版保持同一色相顺序，只把底压暗、字提亮，同一个人换主题仍是同一个颜色
  dark: [
    { bg: '#232A47', fg: '#A9BAFF' },
    { bg: '#33280F', fg: '#F0BE72' },
    { bg: '#17301F', fg: '#7FD3AC' },
    { bg: '#332026', fg: '#F090A0' },
    { bg: '#2A2340', fg: '#C0A8F0' },
    { bg: '#16303A', fg: '#79C7D8' },
    { bg: '#322B1B', fg: '#DCC084' },
    { bg: '#2A2C31', fg: '#B6BAC2' },
  ],
};

export function avatarTint(seed?: string | null, mode: ThemeMode = 'light'): Tint {
  const s = seed || '';
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) % 100_000;
  const table = AVATAR_TINTS[mode] ?? AVATAR_TINTS.light;
  return table[h % table.length];
}

// ---------------------------------------------------------------------------
// 组件 props
// ---------------------------------------------------------------------------

export interface MailBodyProps {
  html: string | null;
  text: string | null;
}

export interface AttachmentListProps {
  api: Api;
  attachments: import('./api').Attachment[];
}
