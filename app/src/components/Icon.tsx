/**
 * 线性图标集（stroke 1.7，圆角端点），统一 24×24 视框。
 *
 * 不用 emoji / 字体图标：跨端渲染差异太大，而且在不同系统字体下会「跳」。
 * SVG 描边图标在 Electron 与手机上都能保持同样的粗细和圆角。
 */
import Svg, { Circle, Line, Path, Rect } from 'react-native-svg';
import { useColors } from '../ThemeProvider';

export type IconName =
  | 'inbox'
  | 'mail'
  | 'star'
  | 'search'
  | 'sync'
  | 'settings'
  | 'paperclip'
  | 'back'
  | 'download'
  | 'upload'
  | 'close'
  | 'check'
  | 'server'
  | 'clock'
  | 'alert'
  | 'user'
  | 'chevronRight'
  | 'chevronDown'
  | 'sparkle'
  | 'sun'
  | 'moon'
  | 'send'
  | 'reply'
  | 'forward'
  | 'pencil'
  | 'trash'
  | 'unread'
  | 'folder'
  | 'folderPlus'
  | 'mailOpen'
  | 'square'
  | 'squareCheck'
  | 'more'
  | 'signature'
  | 'archive'
  | 'keyboard'
  | 'bell';

export default function Icon({
  name,
  size = 18,
  color,
  strokeWidth = 1.7,
  filled = false,
}: {
  name: IconName;
  size?: number;
  color?: string;
  strokeWidth?: number;
  filled?: boolean;
}) {
  const colors = useColors();
  const stroke = color ?? colors.sub;
  const common = {
    stroke,
    strokeWidth,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    fill: 'none',
  };

  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      {name === 'inbox' ? (
        <>
          <Path d="M22 12h-6l-2 3h-4l-2-3H2" {...common} />
          <Path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z" {...common} />
        </>
      ) : null}

      {name === 'mail' ? (
        <>
          <Rect x="2" y="4.5" width="20" height="15" rx="2.5" {...common} />
          <Path d="m3.2 7.2 7.85 5.36a2 2 0 0 0 2.1 0L21 7.2" {...common} />
        </>
      ) : null}

      {name === 'unread' ? (
        <>
          <Rect x="2" y="4.5" width="20" height="15" rx="2.5" {...common} />
          <Path d="m3.2 7.2 7.85 5.36a2 2 0 0 0 2.1 0L21 7.2" {...common} />
          <Circle cx="18" cy="5" r="3.2" fill={stroke} stroke="none" />
        </>
      ) : null}

      {name === 'star' ? (
        <Path
          d="M12 3.2l2.72 5.52 6.09.89-4.4 4.29 1.04 6.06L12 17.1l-5.45 2.86 1.04-6.06-4.4-4.29 6.09-.89L12 3.2Z"
          {...common}
          fill={filled ? stroke : 'none'}
        />
      ) : null}

      {name === 'search' ? (
        <>
          <Circle cx="11" cy="11" r="7.5" {...common} />
          <Path d="m20.5 20.5-3.9-3.9" {...common} />
        </>
      ) : null}

      {name === 'sync' ? (
        <>
          <Path d="M20.5 12a8.5 8.5 0 1 1-2.5-6" {...common} />
          <Path d="M20.8 3.6v5.2h-5.2" {...common} />
        </>
      ) : null}

      {name === 'settings' ? (
        <>
          <Path d="M21 5.5h-6M9.5 5.5H3M21 12h-9M7 12H3M21 18.5h-4M9.5 18.5H3" {...common} />
          <Circle cx="11.8" cy="5.5" r="2.3" {...common} />
          <Circle cx="16.2" cy="12" r="2.3" {...common} />
          <Circle cx="11.8" cy="18.5" r="2.3" {...common} />
        </>
      ) : null}

      {name === 'paperclip' ? (
        <Path
          d="m20.5 11.2-8.6 8.6a5.6 5.6 0 0 1-7.9-7.9l8.1-8.1a3.7 3.7 0 0 1 5.3 5.3l-8.1 8.1a1.9 1.9 0 0 1-2.6-2.6l7.4-7.4"
          {...common}
        />
      ) : null}

      {name === 'back' ? (
        <>
          <Path d="M19 12H5" {...common} />
          <Path d="m11.5 18.5-6.5-6.5 6.5-6.5" {...common} />
        </>
      ) : null}

      {name === 'upload' ? (
        <>
          <Path d="M20.5 15.5v3a2.5 2.5 0 0 1-2.5 2.5H6a2.5 2.5 0 0 1-2.5-2.5v-3" {...common} />
          <Path d="m7.5 8.5 4.5-4.5 4.5 4.5" {...common} />
          <Path d="M12 4v12" {...common} />
        </>
      ) : null}

      {name === 'download' ? (
        <>
          <Path d="M20.5 15.5v3a2.5 2.5 0 0 1-2.5 2.5H6a2.5 2.5 0 0 1-2.5-2.5v-3" {...common} />
          <Path d="m7.5 10.5 4.5 4.5 4.5-4.5" {...common} />
          <Path d="M12 15V3" {...common} />
        </>
      ) : null}

      {name === 'close' ? (
        <>
          <Path d="M18 6 6 18" {...common} />
          <Path d="m6 6 12 12" {...common} />
        </>
      ) : null}

      {name === 'check' ? <Path d="m20 6.5-10.5 11L4 11.8" {...common} /> : null}

      {name === 'server' ? (
        <>
          <Rect x="2.5" y="3.5" width="19" height="7" rx="2.2" {...common} />
          <Rect x="2.5" y="13.5" width="19" height="7" rx="2.2" {...common} />
          <Line x1="6.5" y1="7" x2="6.6" y2="7" {...common} strokeWidth={2.4} />
          <Line x1="6.5" y1="17" x2="6.6" y2="17" {...common} strokeWidth={2.4} />
        </>
      ) : null}

      {name === 'clock' ? (
        <>
          <Circle cx="12" cy="12" r="8.5" {...common} />
          <Path d="M12 7.5V12l3 1.9" {...common} />
        </>
      ) : null}

      {name === 'alert' ? (
        <>
          <Circle cx="12" cy="12" r="8.5" {...common} />
          <Path d="M12 7.8v4.7" {...common} />
          <Line x1="12" y1="15.9" x2="12" y2="16" {...common} strokeWidth={2.2} />
        </>
      ) : null}

      {name === 'user' ? (
        <>
          <Circle cx="12" cy="8" r="3.8" {...common} />
          <Path d="M19 20.5v-1.4a5.1 5.1 0 0 0-5.1-5.1h-3.8A5.1 5.1 0 0 0 5 19.1v1.4" {...common} />
        </>
      ) : null}

      {name === 'chevronRight' ? <Path d="m9.5 5.5 6.5 6.5-6.5 6.5" {...common} /> : null}

      {name === 'chevronDown' ? <Path d="m5.5 9.5 6.5 6.5 6.5-6.5" {...common} /> : null}

      {name === 'sparkle' ? (
        <>
          <Path d="M12 3.5l1.8 4.9 4.9 1.8-4.9 1.8L12 16.9l-1.8-4.9-4.9-1.8 4.9-1.8L12 3.5Z" {...common} />
          <Path d="M18.5 15.5l.9 2.3 2.3.9-2.3.9-.9 2.3-.9-2.3-2.3-.9 2.3-.9.9-2.3Z" {...common} />
        </>
      ) : null}

      {name === 'sun' ? (
        <>
          <Circle cx="12" cy="12" r="4.2" {...common} />
          <Path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2" {...common} />
          <Path d="M5.4 5.4 7 7M17 17l1.6 1.6M18.6 5.4 17 7M7 17l-1.6 1.6" {...common} />
        </>
      ) : null}

      {name === 'moon' ? (
        <Path
          d="M20.5 14.2A8.6 8.6 0 0 1 9.8 3.5a8.6 8.6 0 1 0 10.7 10.7Z"
          {...common}
          fill={filled ? stroke : 'none'}
        />
      ) : null}

      {/* 纸飞机：发信 */}
      {name === 'send' ? <Path d="M3.2 11.4 20.6 4l-4.3 16.4-4.7-5.6-5.2 3.2 1-4.6-4.2-2Z" {...common} /> : null}

      {/* 左弯箭头：回复 */}
      {name === 'reply' ? (
        <>
          <Path d="M9 8.5 4 13l5 4.5" {...common} />
          <Path d="M4.4 13h8.2c4 0 7 2.5 7.4 6.2" {...common} />
        </>
      ) : null}

      {/* 右弯箭头：转发 */}
      {name === 'forward' ? (
        <>
          <Path d="m15 8.5 5 4.5-5 4.5" {...common} />
          <Path d="M19.6 13h-8.2c-4 0-7 2.5-7.4 6.2" {...common} />
        </>
      ) : null}

      {/* 铅笔：写邮件 / 编辑草稿 */}
      {name === 'pencil' ? (
        <>
          <Path d="M4 20h4l10-10a2.5 2.5 0 0 0-3.5-3.5L4.5 16.5 4 20Z" {...common} />
          <Path d="m13.8 7.2 3 3" {...common} />
        </>
      ) : null}

      {name === 'trash' ? (
        <>
          <Path d="M4.5 7h15" {...common} />
          <Path d="M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7" {...common} />
          <Path d="M6.5 7l.8 12.1a1.4 1.4 0 0 0 1.4 1.3h6.6a1.4 1.4 0 0 0 1.4-1.3L17.5 7" {...common} />
          <Path d="M10.4 11v5.4M13.6 11v5.4" {...common} />
        </>
      ) : null}

      {name === 'folder' ? (
        <Path
          d="M3 7.6A2.6 2.6 0 0 1 5.6 5h3.1a2 2 0 0 1 1.6.8l1.1 1.4h7A2.6 2.6 0 0 1 21 9.8v8.6A2.6 2.6 0 0 1 18.4 21H5.6A2.6 2.6 0 0 1 3 18.4V7.6Z"
          {...common}
        />
      ) : null}

      {name === 'folderPlus' ? (
        <>
          <Path
            d="M3 7.6A2.6 2.6 0 0 1 5.6 5h3.1a2 2 0 0 1 1.6.8l1.1 1.4h7A2.6 2.6 0 0 1 21 9.8v8.6A2.6 2.6 0 0 1 18.4 21H5.6A2.6 2.6 0 0 1 3 18.4V7.6Z"
            {...common}
          />
          <Path d="M12 12.2v5M9.5 14.7h5" {...common} />
        </>
      ) : null}

      {name === 'mailOpen' ? (
        <>
          <Path d="M3.2 10.4 12 4.2l8.8 6.2" {...common} />
          <Path d="M4.6 10.2v8.4a1.4 1.4 0 0 0 1.4 1.4h12a1.4 1.4 0 0 0 1.4-1.4v-8.4" {...common} />
          <Path d="m4.8 10.6 6.3 4.5a1.6 1.6 0 0 0 1.8 0l6.3-4.5" {...common} />
        </>
      ) : null}

      {name === 'square' ? <Rect x="4" y="4" width="16" height="16" rx="3.4" {...common} /> : null}

      {name === 'squareCheck' ? (
        <>
          <Rect x="4" y="4" width="16" height="16" rx="3.4" {...common} fill={stroke} />
          <Path d="m8 12.2 2.6 2.6L16 9.4" {...common} stroke={colors.white} />
        </>
      ) : null}

      {name === 'more' ? (
        <>
          <Circle cx="6" cy="12" r="1.4" fill={stroke} stroke="none" />
          <Circle cx="12" cy="12" r="1.4" fill={stroke} stroke="none" />
          <Circle cx="18" cy="12" r="1.4" fill={stroke} stroke="none" />
        </>
      ) : null}

      {/* 签名：一道手写笔迹压在横线上 */}
      {name === 'signature' ? (
        <>
          <Path d="M4 15.5c2.6 0 3.2-6.5 5.2-6.5 1.5 0 .9 4.6 2.6 4.6 1.1 0 1.5-2.4 2.8-2.4 1 0 1.1 1.9 2.4 1.9" {...common} />
          <Path d="M4 19.5h16" {...common} />
        </>
      ) : null}

      {/* 归档箱 */}
      {name === 'archive' ? (
        <>
          <Rect x="3" y="4.5" width="18" height="4.2" rx="1.4" {...common} />
          <Path d="M4.8 8.7v9.6A2.2 2.2 0 0 0 7 20.5h10a2.2 2.2 0 0 0 2.2-2.2V8.7" {...common} />
          <Path d="M9.8 13.4h4.4" {...common} />
        </>
      ) : null}

      {/* 键盘快捷键 */}
      {name === 'keyboard' ? (
        <>
          <Rect x="2.5" y="5.5" width="19" height="13" rx="2.4" {...common} />
          <Path d="M6.5 10h.01M10 10h.01M13.5 10h.01M17 10h.01M6.5 13.5h.01M17 13.5h.01M9.5 14h5" {...common} strokeWidth={1.9} />
        </>
      ) : null}

      {/* 通知铃铛 */}
      {name === 'bell' ? (
        <>
          <Path d="M18 9.5a6 6 0 0 0-12 0c0 5.5-2.2 7.2-2.2 7.2h16.4S18 15 18 9.5Z" {...common} />
          <Path d="M10.2 19.8a2 2 0 0 0 3.6 0" {...common} />
        </>
      ) : null}
    </Svg>
  );
}
