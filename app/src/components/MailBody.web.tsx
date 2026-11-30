/**
 * Web 端邮件正文渲染：iframe 沙箱（禁脚本）+ 注入基础排版样式。
 *
 * 三个细节：
 *  1. 邮件 HTML 经常带固定宽度表格/大图，注入 max-width 防止横向撑破阅读栏；
 *  2. `<base target="_blank">` 让邮件里的链接走弹窗请求，由主进程交给系统浏览器，
 *     而不是把 iframe 自己导航走（沙箱里没有 allow-scripts，无法在页面内拦点击）；
 *  3. 正文撑满阅读栏高度，长邮件在 iframe 内滚动，避免外层再套一层滚动条。
 *
 * 深色模式的处理：邮件正文一律放在浅色「纸」上，只把纸调暗一点点。
 * 营销邮件的版式是按白底设计的（白底 + 深字 + 白色 logo），强行反色会让
 * 整封邮件变成看不清的拼贴；这也是 Gmail / Apple Mail 的通行做法。
 */
import type { CSSProperties } from 'react';
import type { MailBodyProps, ThemeMode } from '../theme';
import { font } from '../theme';
import { useTheme } from '../ThemeProvider';

/** 正文纸面：夜间不用纯白，避免整屏刺眼，但仍足以让深色文字保持高对比 */
const PAPER: Record<ThemeMode, string> = {
  light: '#FFFFFF',
  dark: '#E9E7E2',
};
const PAPER_INK = '#20232A';

function baseCss(mode: ThemeMode): string {
  return `
:root { color-scheme: light; }
html, body { margin: 0 !important; padding: 0 !important; background: ${PAPER[mode]}; }
/* 万一还有压不下来的固定宽度版式，允许横向滚动去够到内容，而不是直接裁掉 */
html { overflow-x: auto; }
::-webkit-scrollbar { width: 10px; height: 10px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb {
  background: #C9C5BC; border-radius: 8px; border: 3px solid transparent; background-clip: content-box;
}
::-webkit-scrollbar-thumb:hover { background: #B5B0A6; background-clip: content-box; }
body {
  padding: 20px 22px 40px !important;
  font-family: ${font.family};
  font-size: 15px;
  line-height: 1.72;
  color: ${PAPER_INK};
  word-break: break-word;
  overflow-wrap: anywhere;
  -webkit-font-smoothing: antialiased;
}
/* 营销邮件常见固定宽度 600~750px 的表格/单元格；阅读栏比这窄时必须允许压下来，
   否则会出现横向滚动条、正文被切掉一半。max-width 只压不撑，不会改变原本更窄的版式 */
img, video { max-width: 100% !important; height: auto !important; }
table, thead, tbody, tr, td, th, center, div, p { max-width: 100% !important; }
[width], [style*="width"] { max-width: 100% !important; }
[style*="min-width"] { min-width: 0 !important; }
a { color: #2E4CD8; }
blockquote {
  margin: 12px 0; padding: 2px 0 2px 14px;
  border-left: 3px solid #E7E4DE; color: #5b6068;
}
pre, code { font-family: ui-monospace, Consolas, monospace; background: #F2F0EB; border-radius: 6px; }
pre { padding: 12px; overflow: auto; }
hr { border: none; border-top: 1px solid #E7E4DE; margin: 18px 0; }
`;
}

/** 把邮件 HTML 补成完整文档并注入基础样式 */
export function decorateMailHtml(html: string, mode: ThemeMode = 'light'): string {
  const head = `<base target="_blank"><style>${baseCss(mode)}</style>`;
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${head}</head>`);
  if (/<html[\s>]/i.test(html)) return html.replace(/<html([^>]*)>/i, `<html$1><head>${head}</head>`);
  return `<!doctype html><html><head><meta charset="utf-8">${head}</head><body>${html}</body></html>`;
}

const TEXT_STYLE: CSSProperties = {
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  fontFamily: font.family,
  fontSize: 15,
  lineHeight: 1.72,
  color: PAPER_INK,
  margin: 0,
};

export default function MailBody({ html, text }: MailBodyProps) {
  const { mode } = useTheme();

  if (html) {
    return (
      <iframe
        title="邮件正文"
        sandbox="allow-popups allow-popups-to-escape-sandbox"
        srcDoc={decorateMailHtml(html, mode)}
        referrerPolicy="no-referrer"
        style={{
          flex: 1,
          width: '100%',
          height: '100%',
          minHeight: 0,
          border: 'none',
          display: 'block',
          backgroundColor: PAPER[mode],
        }}
      />
    );
  }
  return (
    <div style={{ flex: 1, overflow: 'auto', padding: '20px 22px 40px', backgroundColor: PAPER[mode] }}>
      <div style={TEXT_STYLE}>{text || '（无正文）'}</div>
    </div>
  );
}
