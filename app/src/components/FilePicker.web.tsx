/** 附件选择（Web / Electron）：隐藏的 file input + 一个自绘按钮 */
import { useRef } from 'react';
import { font } from '../theme';
import { useColors } from '../ThemeProvider';

export default function FilePicker({
  onPicked,
  disabled,
  label = '添加附件',
}: {
  onPicked: (files: File[]) => void;
  disabled?: boolean;
  label?: string;
}) {
  const colors = useColors();
  const inputRef = useRef<HTMLInputElement | null>(null);

  return (
    <>
      <button
        type="button"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          height: 30,
          padding: '0 11px',
          borderRadius: 8,
          border: `1px solid ${colors.line}`,
          background: colors.surface,
          color: disabled ? colors.faint : colors.ink2,
          fontFamily: font.family,
          fontSize: 12.5,
          fontWeight: 600,
          cursor: disabled ? 'default' : 'pointer',
        }}
      >
        {label}
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length > 0) onPicked(files);
          e.target.value = '';
        }}
      />
    </>
  );
}
