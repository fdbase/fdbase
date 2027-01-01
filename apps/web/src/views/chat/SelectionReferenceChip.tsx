import {
  ChevronDown, ChevronUp, ClipboardType, CornerDownLeft, Expand,
  MessageSquareQuote, Shield, ShieldAlert, ShieldCheck, Upload, X,
} from 'lucide-react';
import type { QueuedComposerMessage } from '../../hooks/streamCoalescer';
import { formatFileSize } from './types';
import {
  PERMISSION_MODE_META,
  type ClipboardTextChip,
  type ComposerPermissionMode,
  type SelectionQuoteItem,
} from './zcodeComposerHelpers';
import './chat-composer-zcode.css';

export interface SelectionReferenceChipProps {
  readonly quote: SelectionQuoteItem;
  readonly onRemove: (id: string) => void;
}

export function SelectionReferenceChip({ quote, onRemove }: SelectionReferenceChipProps) {
  return (
    <span className="zcode-selection-chip" data-selection-quote-id={quote.id}>
      <span className="zcode-selection-chip-icon" aria-hidden="true">
        <MessageSquareQuote size={12} strokeWidth={1.8} />
      </span>
      <span className="zcode-selection-chip-text" title={quote.text}>
        “{quote.preview}”
      </span>
      <button
        type="button"
        className="zcode-selection-chip-remove tone-focus"
        aria-label={`移除引用：${quote.preview}`}
        onClick={() => onRemove(quote.id)}
      >
        <X size={11} strokeWidth={2} />
      </button>
    </span>
  );
}

export interface SelectionReferenceChipListProps {
  readonly quotes: readonly SelectionQuoteItem[];
  readonly onRemove: (id: string) => void;
}

export function SelectionReferenceChipList({ quotes, onRemove }: SelectionReferenceChipListProps) {
  if (quotes.length === 0) return null;
  return (
    <div className="zcode-selection-chips" aria-label="已选引用追问片段">
      {quotes.map((quote) => (
        <SelectionReferenceChip key={quote.id} quote={quote} onRemove={onRemove} />
      ))}
    </div>
  );
}

export function ClipboardChipStrip({
  chips,
  previewOpenIds,
  onTogglePreview,
  onExpand,
  onRemove,
}: {
  readonly chips: readonly ClipboardTextChip[];
  readonly previewOpenIds: ReadonlySet<string>;
  readonly onTogglePreview: (id: string) => void;
  readonly onExpand: (chip: ClipboardTextChip) => void;
  readonly onRemove: (id: string) => void;
}) {
  if (chips.length === 0) return null;
  return (
    <div className="zcode-clipboard-strip" aria-label="已折叠的长粘贴文本">
      {chips.map((chip) => {
        const previewOpen = previewOpenIds.has(chip.id);
        return (
          <div key={chip.id} className="zcode-clipboard-chip-wrap" data-clipboard-chip-id={chip.id}>
            <div className="zcode-clipboard-chip-row">
              <span className="zcode-clipboard-chip-icon" aria-hidden="true">
                <ClipboardType size={13} strokeWidth={1.8} />
              </span>
              <span className="zcode-clipboard-chip-meta">
                <span className="zcode-clipboard-chip-title">粘贴文本</span>
                <span className="zcode-clipboard-chip-stats">
                  {formatFileSize(chip.byteLength)} · {chip.lineCount} 行
                </span>
              </span>
              <span className="zcode-clipboard-chip-actions">
                <button
                  type="button"
                  className="zcode-clipboard-action-btn tone-focus"
                  onClick={() => onTogglePreview(chip.id)}
                >
                  {previewOpen ? <ChevronUp size={11} strokeWidth={2} /> : <ChevronDown size={11} strokeWidth={2} />}
                  <span>{previewOpen ? '收起' : '预览'}</span>
                </button>
                <button
                  type="button"
                  className="zcode-clipboard-action-btn tone-focus"
                  onClick={() => onExpand(chip)}
                >
                  <Expand size={11} strokeWidth={1.9} />
                  <span>展开回正文</span>
                </button>
                <button
                  type="button"
                  className="zcode-clipboard-remove-btn tone-focus"
                  aria-label="移除粘贴文本"
                  onClick={() => onRemove(chip.id)}
                >
                  <X size={11} strokeWidth={2} />
                </button>
              </span>
            </div>
            {previewOpen ? <pre className="zcode-clipboard-preview">{chip.preview}</pre> : null}
          </div>
        );
      })}
    </div>
  );
}

export function PermissionAutoConfirmBar({
  onCancel,
  onConfirm,
}: {
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <div className="zcode-perm-confirm" role="alertdialog" aria-label="确认切换至自动执行模式">
      <span className="zcode-perm-confirm-copy">
        <ShieldAlert size={14} strokeWidth={1.85} aria-hidden="true" />
        <span>切换至「自动执行」将自动运行工具与写入操作，确认开启？</span>
      </span>
      <span className="zcode-perm-confirm-actions">
        <button type="button" className="zcode-perm-cancel-btn tone-focus" onClick={onCancel}>
          取消
        </button>
        <button type="button" className="zcode-perm-confirm-btn tone-focus" onClick={onConfirm}>
          确认开启
        </button>
      </span>
    </div>
  );
}

export function ComposerQueueStrip({
  queuedMessages,
  isStreaming,
  onClearQueued,
  onSteerQueued,
  onRemoveQueued,
}: {
  readonly queuedMessages: readonly QueuedComposerMessage[];
  readonly isStreaming: boolean;
  readonly onClearQueued?: () => void;
  readonly onSteerQueued?: (item: QueuedComposerMessage) => void;
  readonly onRemoveQueued?: (id: string) => void;
}) {
  if (queuedMessages.length === 0) return null;
  return (
    <div className="zcode-queue-strip" role="status" aria-label="待发送消息队列">
      <div className="zcode-queue-head">
        <span className="tabular-nums">待发送队列 · {queuedMessages.length}</span>
        {onClearQueued ? (
          <button type="button" className="zcode-queue-clear-btn tone-focus" onClick={onClearQueued}>
            清空
          </button>
        ) : null}
      </div>
      <div className="zcode-queue-list">
        {queuedMessages.map((item) => (
          <div key={item.id} className="zcode-queue-item">
            <span className="zcode-queue-item-text">{item.text}</span>
            {isStreaming && onSteerQueued ? (
              <button
                type="button"
                className="zcode-queue-clear-btn tone-focus"
                onClick={() => onSteerQueued(item)}
              >
                <CornerDownLeft size={11} strokeWidth={2} aria-hidden="true" />
                <span>立即插队</span>
              </button>
            ) : null}
            {onRemoveQueued ? (
              <button
                type="button"
                className="zcode-queue-remove-btn tone-focus"
                aria-label="移出待发送队列"
                onClick={() => onRemoveQueued(item.id)}
              >
                <X size={11} strokeWidth={2} />
              </button>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}

export function ChatDropzoneOverlay({ visible }: { readonly visible: boolean }) {
  if (!visible) return null;
  return (
    <div className="zcode-dropzone-overlay" role="status" aria-live="polite">
      <div className="zcode-dropzone-frame">
        <span className="zcode-dropzone-icon" aria-hidden="true">
          <Upload size={18} strokeWidth={1.8} />
        </span>
        <span className="zcode-dropzone-title">松开附加文件到当前对话</span>
        <span className="zcode-dropzone-hint">支持图片、PDF、代码与办公文档（单次最多 8 个）</span>
      </div>
    </div>
  );
}

export function PermissionModePill({
  mode,
  disabled,
  onClick,
}: {
  readonly mode: ComposerPermissionMode;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const meta = PERMISSION_MODE_META[mode];
  return (
    <button
      type="button"
      className={`zcode-perm-pill tone-focus${mode === 'auto' ? ' is-auto' : ''}`}
      data-permission-mode={mode}
      aria-label={`执行权限模式：${meta.label}`}
      title={meta.description}
      disabled={disabled}
      onClick={onClick}
    >
      {mode === 'auto' ? (
        <ShieldAlert size={12} strokeWidth={1.9} aria-hidden="true" />
      ) : mode === 'guarded' ? (
        <ShieldCheck size={12} strokeWidth={1.9} aria-hidden="true" />
      ) : (
        <Shield size={12} strokeWidth={1.9} aria-hidden="true" />
      )}
      <span>{meta.label}</span>
    </button>
  );
}
