/** Web 端附件：卡片式，点击通过 Blob 下载 */
import { useCallback, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Api, Attachment } from '../api';
import type { AttachmentListProps } from '../theme';
import { font, fmtSize } from '../theme';
import { useColors } from '../ThemeProvider';

export default function AttachmentList({ api, attachments }: AttachmentListProps) {
  const colors = useColors();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  const download = useCallback(
    async (att: Attachment) => {
      setBusyId(att.id);
      setFailed(null);
      try {
        const res = await fetch(`${api.baseUrl}/api/messages/${att.messageId}/attachments/${att.id}`, {
          headers: { Authorization: `Bearer ${api.token}` },
        });
        if (!res.ok) throw new Error(`下载失败 (HTTP ${res.status})`);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = att.filename || 'attachment';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
      } catch (e) {
        setFailed(att.id);
        // eslint-disable-next-line no-alert
        window.alert(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyId(null);
      }
    },
    [api],
  );

  if (!attachments.length) return null;

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {attachments.map((att) => {
        const isBusy = busyId === att.id;
        return (
          <button
            key={att.id}
            type="button"
            onClick={() => void download(att)}
            disabled={busyId !== null}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              height: 46,
              padding: '0 12px',
              borderRadius: 10,
              border: `1px solid ${failed === att.id ? colors.danger : colors.line}`,
              background: colors.surfaceAlt,
              cursor: busyId ? 'default' : 'pointer',
              font: 'inherit',
              textAlign: 'left',
              maxWidth: 320,
              opacity: busyId && !isBusy ? 0.6 : 1,
              transition: 'background 120ms, border-color 120ms',
            } as CSSProperties}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = colors.surface;
              e.currentTarget.style.borderColor = colors.lineStrong;
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = colors.surfaceAlt;
              e.currentTarget.style.borderColor = colors.line;
            }}
          >
            <span
              style={{
                width: 26,
                height: 26,
                borderRadius: 8,
                background: colors.accentSoft,
                color: colors.accent,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flex: '0 0 auto',
              }}
            >
              {isBusy ? (
                <span
                  style={{
                    width: 12,
                    height: 12,
                    border: `2px solid ${colors.accentSoft2}`,
                    borderTopColor: colors.accent,
                    borderRadius: '50%',
                    animation: 'spin 700ms linear infinite',
                  }}
                />
              ) : (
                '↓'
              )}
            </span>
            <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
              <span
                style={{
                  fontFamily: font.family,
                  fontSize: 13,
                  color: colors.ink,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {att.filename || '（未命名附件）'}
              </span>
              <span style={{ fontFamily: font.family, fontSize: 11.5, color: colors.faint }}>
                {fmtSize(att.size)}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
