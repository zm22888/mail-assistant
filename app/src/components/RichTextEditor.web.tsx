/**
 * 富文本正文编辑器（Web / Electron）。
 *
 * 用 contentEditable + document.execCommand 实现最朴素的一套样式（加粗/斜体/
 * 下划线/列表/链接）。之所以不上 ProseMirror/Slate：这里只需要"能写格式化的信"，
 * 引一个大编辑器（几百 KB + 一套受控状态模型）换不来对等收益，而且我们的正文
 * 最终只是转成 HTML 塞进 MIME，不需要协同编辑、撤销栈持久化这些能力。
 *
 * 与 React 的配合：内容区完全非受控（React 不管 children），只在 initialHtml
 * 变化且不是用户正在编辑时覆盖 innerHTML，避免每敲一个字就重置光标。
 */
import { useEffect, useRef, useState } from 'react';
import { font } from '../theme';
import { useColors } from '../ThemeProvider';
import { isBodyEmpty } from '../lib/signature';

interface Props {
  initialHtml: string;
  onChange: (html: string, text: string) => void;
  placeholder?: string;
  autoFocus?: boolean;
  minHeight?: number;
}

export default function RichTextEditor({ initialHtml, onChange, placeholder, autoFocus, minHeight = 220 }: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const colors = useColors();
  const [empty, setEmpty] = useState(() => isBodyEmpty(initialHtml));
  const lastHtml = useRef(initialHtml || '');
  const savedRange = useRef<Range | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');

  // 首次挂载时把初值写进编辑区：草稿正文、回复引文都是从这里来的，
  // 只在下面那个「变化」effect 里写会漏掉初始内容（lastHtml 一开始就等于初值）。
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (initialHtml && el.innerHTML !== initialHtml) el.innerHTML = initialHtml;
    setEmpty(isBodyEmpty(el.innerHTML));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 只在外部内容（切换草稿/回复对象）变化时重置，不干扰正在输入的光标
    if (initialHtml !== lastHtml.current && el.innerHTML !== initialHtml) {
      el.innerHTML = initialHtml || '';
      lastHtml.current = initialHtml || '';
      setEmpty(isBodyEmpty(el.innerHTML));
    }
  }, [initialHtml]);

  // 自动聚焦时光标放到正文**开头**：回复时开头是留白，用户能直接下笔；
  // 若只 focus 不带选区，浏览器会把光标丢到末尾（签名或引文中间）。
  useEffect(() => {
    if (!autoFocus) return;
    const t = setTimeout(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }, 80);
    return () => clearTimeout(t);
  }, [autoFocus]);

  function emit() {
    const el = ref.current;
    if (!el) return;
    lastHtml.current = el.innerHTML;
    setEmpty(isBodyEmpty(el.innerHTML));
    onChange(el.innerHTML, el.innerText);
  }

  function exec(cmd: string, value?: string) {
    const el = ref.current;
    if (!el) return;
    el.focus();
    try {
      document.execCommand(cmd, false, value);
    } catch {
      /* 个别命令在旧 Chromium 上不支持，忽略即可 */
    }
    emit();
  }

  /** 工具栏按下时不要把焦点从编辑区抢走，否则选区丢失、命令作用不到文字上 */
  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  function openLink() {
    const sel = window.getSelection();
    savedRange.current = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
    setLinkUrl('');
    setLinkOpen(true);
  }

  function applyLink() {
    const url = linkUrl.trim();
    if (!url) {
      setLinkOpen(false);
      return;
    }
    const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    const el = ref.current;
    el?.focus();
    const sel = window.getSelection();
    if (sel && savedRange.current) {
      sel.removeAllRanges();
      sel.addRange(savedRange.current);
    }
    document.execCommand('createLink', false, href);
    emit();
    setLinkOpen(false);
  }

  const btn = (label: string, title: string, onPress: () => void, bold = false) => (
    <button
      type="button"
      title={title}
      onMouseDown={keepFocus}
      onClick={onPress}
      style={{
        border: 'none',
        background: 'transparent',
        color: colors.sub,
        fontFamily: font.family,
        fontSize: 13,
        fontWeight: bold ? 700 : 500,
        lineHeight: '18px',
        height: 24,
        minWidth: 26,
        padding: '0 6px',
        borderRadius: 5,
        cursor: 'pointer',
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = colors.hover;
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = 'transparent';
      }}
    >
      {label}
    </button>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 2,
          padding: '4px 2px',
          borderBottom: `1px solid ${colors.lineSoft}`,
        }}
      >
        {btn('B', '加粗', () => exec('bold'), true)}
        {btn('I', '斜体', () => exec('italic'))}
        {btn('U', '下划线', () => exec('underline'))}
        <span style={{ width: 1, height: 14, background: colors.line, margin: '0 4px' }} />
        {btn('•', '无序列表', () => exec('insertUnorderedList'))}
        {btn('1.', '有序列表', () => exec('insertOrderedList'))}
        {btn('链接', '插入链接', openLink)}
        {btn('清除格式', '清除格式', () => exec('removeFormat'))}
      </div>

      {linkOpen ? (
        <div style={{ display: 'flex', gap: 6, padding: '6px 2px', alignItems: 'center' }}>
          <input
            autoFocus
            value={linkUrl}
            onChange={(e) => setLinkUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') applyLink();
              if (e.key === 'Escape') setLinkOpen(false);
            }}
            placeholder="https://example.com"
            style={{
              flex: 1,
              height: 26,
              padding: '0 8px',
              borderRadius: 6,
              border: `1px solid ${colors.line}`,
              background: colors.field,
              color: colors.ink,
              fontFamily: font.family,
              fontSize: 12.5,
              outline: 'none',
            }}
          />
          <button
            type="button"
            onClick={applyLink}
            style={{
              height: 26,
              padding: '0 10px',
              borderRadius: 6,
              border: 'none',
              background: colors.accentFill,
              color: '#fff',
              fontFamily: font.family,
              fontSize: 12.5,
              cursor: 'pointer',
            }}
          >
            确定
          </button>
        </div>
      ) : null}

      <div style={{ position: 'relative', flex: 1, display: 'flex' }}>
        {empty && placeholder ? (
          <div
            aria-hidden
            style={{
              position: 'absolute',
              top: 12,
              left: 2,
              color: colors.faint,
              fontFamily: font.family,
              fontSize: 14.5,
              lineHeight: 1.7,
              pointerEvents: 'none',
            }}
          >
            {placeholder}
          </div>
        ) : null}
        <div
          ref={ref}
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label="邮件正文"
          onInput={emit}
          onBlur={emit}
          onPaste={(e) => {
            // 只保留纯文本，避免把网页的字体/背景一起粘进来（对方客户端会很难看）
            const text = e.clipboardData.getData('text/plain');
            if (!text) return;
            e.preventDefault();
            document.execCommand('insertText', false, text);
            emit();
          }}
          style={{
            flex: 1,
            minHeight,
            padding: '12px 2px',
            outline: 'none',
            color: colors.ink,
            fontFamily: font.family,
            fontSize: 14.5,
            lineHeight: 1.7,
            overflowY: 'auto',
            whiteSpace: 'pre-wrap',
          }}
        />
      </div>
    </div>
  );
}
