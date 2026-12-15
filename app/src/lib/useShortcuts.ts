/**
 * Web / Electron 桌面端全局快捷键监听。
 *
 * 原生端（iOS）自动跳过；在输入框、富文本编辑区打字时自动忽略单键快捷键，
 * 只放行明确声明 allowInInput 的组合键（如 Ctrl+Enter 发送、Ctrl+S 存草稿、Esc 关闭）。
 */
import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';

export interface ShortcutHandlers {
  /** 单键或 Shift 键（如 'j'、'k'、'e'、'#'、'U'、'?'、'/'、'Delete'、'ArrowDown'、'Escape'） */
  keys?: Record<string, () => void>;
  /** 两键跳转组合：先按 'g'，900ms 内再按第二个键（如 'i'/'u'/'s'/'t'/'d'） */
  chords?: Record<string, () => void>;
  /** 即使焦点在输入框/富文本编辑器内也响应的按键（支持 'Mod+Enter'、'Mod+s'、'Escape'） */
  inInput?: Record<string, () => void>;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as HTMLElement;
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  if (typeof el.closest === 'function' && el.closest('[contenteditable="true"]')) return true;
  return false;
}

export function useShortcuts(handlers: ShortcutHandlers, enabled = true): void {
  const ref = useRef(handlers);
  ref.current = handlers;

  useEffect(() => {
    if (!enabled || Platform.OS !== 'web' || typeof window === 'undefined') return;

    let pendingChord: string | null = null;
    let chordTimer: ReturnType<typeof setTimeout> | null = null;

    const clearChord = () => {
      pendingChord = null;
      if (chordTimer) {
        clearTimeout(chordTimer);
        chordTimer = null;
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const cur = ref.current;
      const mod = e.ctrlKey || e.metaKey;

      // 组合键（Ctrl / Cmd + 键）与 Escape 优先检查 inInput
      if (mod && !e.altKey) {
        const combo = `Mod+${e.key.length === 1 ? e.key.toLowerCase() : e.key}`;
        const fn = cur.inInput?.[combo];
        if (fn) {
          e.preventDefault();
          clearChord();
          fn();
        }
        return;
      }
      if (e.altKey) return;

      const editing = isEditableTarget(e.target);
      if (editing) {
        const fn = cur.inInput?.[e.key];
        if (fn) {
          e.preventDefault();
          clearChord();
          fn();
        }
        return;
      }

      // 正在等待 g 组合键的第二键
      if (pendingChord === 'g') {
        const second = e.key.toLowerCase();
        clearChord();
        const chordFn = cur.chords?.[second];
        if (chordFn) {
          e.preventDefault();
          chordFn();
          return;
        }
      }

      if (e.key === 'g' && !e.shiftKey && cur.chords && Object.keys(cur.chords).length > 0) {
        pendingChord = 'g';
        chordTimer = setTimeout(clearChord, 900);
        return;
      }

      const fn = cur.keys?.[e.key] ?? (!e.shiftKey ? cur.keys?.[e.key.toLowerCase()] : undefined);
      if (fn) {
        e.preventDefault();
        clearChord();
        fn();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      clearChord();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [enabled]);
}
