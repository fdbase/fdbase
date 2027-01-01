import { File, FileCode2, FileSpreadsheet, FileText, Image as ImageIcon, Upload, X } from 'lucide-react';
import { formatFileSize, type ChatAttachment, type ChatAttachmentKind } from './types';

interface ChatAttachmentStripProps {
  readonly attachments: readonly ChatAttachment[];
  readonly onRemove: (id: string) => void;
}

function renderAttachmentIcon(kind: ChatAttachmentKind) {
  switch (kind) {
    case 'image':
      return <ImageIcon size={14} strokeWidth={1.75} aria-hidden="true" />;
    case 'pdf':
      return <FileText size={14} strokeWidth={1.75} aria-hidden="true" />;
    case 'code':
      return <FileCode2 size={14} strokeWidth={1.75} aria-hidden="true" />;
    case 'office':
      return <FileSpreadsheet size={14} strokeWidth={1.75} aria-hidden="true" />;
    default:
      return <File size={14} strokeWidth={1.75} aria-hidden="true" />;
  }
}

function kindBadgeLabel(kind: ChatAttachmentKind): string {
  switch (kind) {
    case 'image':
      return '图片';
    case 'pdf':
      return 'PDF';
    case 'code':
      return '代码';
    case 'office':
      return '文档';
    default:
      return '文件';
  }
}

export function ChatAttachmentStrip({
  attachments,
  onRemove,
}: ChatAttachmentStripProps) {
  if (attachments.length === 0) return null;

  return (
    <div className="chat-attachment-strip" aria-label="已附加文件">
      {attachments.map((att) => (
        <div key={att.id} className="chat-attachment-chip">
          {att.kind === 'image' && att.previewUrl ? (
            <img
              src={att.previewUrl}
              alt={att.name}
              className="chat-attachment-thumb"
            />
          ) : (
            <span className="chat-attachment-icon">
              {renderAttachmentIcon(att.kind)}
            </span>
          )}
          <span className="chat-attachment-meta">
            <span className="chat-attachment-name truncate" title={att.name}>
              {att.name}
            </span>
            <span className="chat-attachment-sub tabular-nums">
              {kindBadgeLabel(att.kind)} · {formatFileSize(att.sizeBytes)}
            </span>
          </span>
          <button
            type="button"
            className="chat-attachment-remove"
            aria-label={`移除附件 ${att.name}`}
            onClick={() => onRemove(att.id)}
          >
            <X size={11} strokeWidth={2} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function ChatDropOverlay({ visible }: { readonly visible: boolean }) {
  if (!visible) return null;
  return (
    <div className="chat-drop-overlay" role="status" aria-live="polite">
      <div className="chat-drop-overlay-card">
        <Upload size={20} strokeWidth={1.75} aria-hidden="true" />
        <span className="chat-drop-overlay-title">松开以附加文件到当前对话</span>
        <span className="chat-drop-overlay-hint">
          支持图片、PDF、代码源码与办公文档
        </span>
      </div>
    </div>
  );
}
