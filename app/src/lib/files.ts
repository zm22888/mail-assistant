/**
 * 文件读写与剪贴板（只对 Web / Electron 生效）。
 *
 * 账号配置要搬到另一台电脑，最顺手的载体就是一个 .json 文件。
 * RN 原生端没有 DOM，这些能力不可用，界面上要据此隐藏按钮（canUseFiles）。
 */
import { Platform } from 'react-native';

export const canUseFiles = Platform.OS === 'web' && typeof document !== 'undefined';

/** 触发浏览器/Electron 的下载。Electron 会弹保存对话框（没设 will-download 时用系统默认流程） */
export function downloadText(filename: string, text: string, mime = 'application/json'): boolean {
  if (!canUseFiles) return false;
  try {
    const blob = new Blob([text], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    // 立刻 revoke 在部分浏览器会让下载中断，留足时间再释放
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return true;
  } catch {
    return false;
  }
}

/** 选一个文本文件并读出内容；用户取消返回 null */
export function pickTextFile(accept = '.json,application/json'): Promise<{ name: string; text: string } | null> {
  return new Promise((resolve) => {
    if (!canUseFiles) {
      resolve(null);
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    let settled = false;
    const finish = (v: { name: string; text: string } | null) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) {
        finish(null);
        return;
      }
      const reader = new FileReader();
      reader.onload = () => finish({ name: file.name, text: String(reader.result ?? '') });
      reader.onerror = () => finish(null);
      reader.readAsText(file);
    };
    // 取消选择：Chrome 113+ / Electron 会触发 cancel，旧版本靠 settled 兜住重复回调
    (input as unknown as { oncancel: (() => void) | null }).oncancel = () => finish(null);
    input.click();
  });
}

/** 复制到剪贴板；navigator.clipboard 不可用时退回 execCommand */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续走回退方案
  }
  if (!canUseFiles) return false;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/** 导出文件名：mail-assistant-accounts-20261118-2144.json */
export function exportFileName(prefix = 'mail-assistant-accounts'): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${prefix}-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.json`;
}
