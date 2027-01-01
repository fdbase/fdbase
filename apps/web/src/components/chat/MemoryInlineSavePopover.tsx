import { useEffect, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { BookmarkPlus, Check, X } from 'lucide-react';
import type {
  MemoryIngestRequest,
  MemoryKind,
  MemoryTier,
  SpaceId,
} from '../../api/types';
import { Select } from '../../primitives';
import {
  buildSuggestedMemoryDraft,
  isImeComposingKeyEvent,
  shouldSubmitMemorySaveKeyEvent,
  type ImeKeyEventLike,
  type SuggestedMemoryDraft,
} from './memoryInlineHelpers';
import './memory-inline.css';

export type { ImeKeyEventLike, SuggestedMemoryDraft };

export interface MemoryInlineSavePopoverProps {
  spaceId: SpaceId;
  messageId: string;
  conversationId?: string;
  initialContent: string;
  suggestedKind?: MemoryKind;
  suggestedTier?: MemoryTier;
  suggestedTopicPath?: string;
  defaultOpen?: boolean;
  onSave: (req: MemoryIngestRequest) => Promise<boolean>;
  onSaved?: () => void;
  className?: string;
}

type SavePopoverPhase =
  | { kind: 'idle' }
  | { kind: 'saving' }
  | { kind: 'saved' }
  | { kind: 'error'; message: string };

const KIND_OPTIONS: ReadonlyArray<{ value: MemoryKind; label: string }> = [
  { value: 'fact', label: '事实' },
  { value: 'preference', label: '偏好' },
  { value: 'decision', label: '决策' },
  { value: 'procedure', label: '流程' },
  { value: 'episode', label: '情景' },
];

const TIER_OPTIONS: ReadonlyArray<{ value: MemoryTier; label: string }> = [
  { value: 'hot_index', label: '热层索引（开场注入）' },
  { value: 'cold_note', label: '冷层主题（按需召回）' },
];

export function MemoryInlineSavePopover({
  spaceId,
  messageId,
  conversationId,
  initialContent,
  suggestedKind,
  suggestedTier,
  suggestedTopicPath,
  defaultOpen = false,
  onSave,
  onSaved,
  className,
}: MemoryInlineSavePopoverProps) {
  const [open, setOpen] = useState<boolean>(defaultOpen);
  const [phase, setPhase] = useState<SavePopoverPhase>({ kind: 'idle' });

  const initialDraft = buildSuggestedMemoryDraft({
    spaceId,
    messageId,
    conversationId,
    content: initialContent,
    suggestedKind,
    suggestedTier,
    suggestedTopicPath,
  });

  const [content, setContent] = useState<string>(initialDraft.content);
  const [kind, setKind] = useState<MemoryKind>(initialDraft.kind);
  const [tier, setTier] = useState<MemoryTier>(initialDraft.tier);
  const [topicPath, setTopicPath] = useState<string>(initialDraft.topicPath);

  useEffect(() => {
    if (!open) return;
    const next = buildSuggestedMemoryDraft({
      spaceId,
      messageId,
      conversationId,
      content: initialContent,
      suggestedKind,
      suggestedTier,
      suggestedTopicPath,
    });
    setContent(next.content);
    setKind(next.kind);
    setTier(next.tier);
    setTopicPath(next.topicPath);
    setPhase({ kind: 'idle' });
  }, [
    conversationId,
    initialContent,
    messageId,
    open,
    spaceId,
    suggestedKind,
    suggestedTier,
    suggestedTopicPath,
  ]);

  useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const handleSubmit = async () => {
    const cleaned = content.trim();
    if (!cleaned || phase.kind === 'saving') return;
    setPhase({ kind: 'saving' });
    try {
      const ok = await onSave({
        content: cleaned,
        kind,
        tier,
        topic_path: topicPath.trim() || null,
        source_uri: initialDraft.sourceUri,
        source_label: '对话消息沉淀',
        author_kind: 'user',
      });
      if (ok) {
        setPhase({ kind: 'saved' });
        onSaved?.();
        setOpen(false);
      } else {
        setPhase({ kind: 'error', message: '写入记忆失败，请稍后重试。' });
      }
    } catch (err) {
      console.warn('[MemoryInlineSavePopover] Failed to save memory:', err);
      setPhase({ kind: 'error', message: '写入记忆失败，请检查网络连接。' });
    }
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (shouldSubmitMemorySaveKeyEvent(event)) {
      event.preventDefault();
      void handleSubmit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
    }
  };

  const handleTopicKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposingKeyEvent(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handleSubmit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
    }
  };

  const isSaving = phase.kind === 'saving';
  const triggerClass = className
    ? `mem-save-trigger tone-focus ${className}`
    : 'mem-save-trigger tone-focus';
  const titleId = `mem-save-modal-title-${messageId}`;

  const modalNode = open ? (
    <div
      className="mem-save-modal-backdrop"
      role="presentation"
      data-testid="memory-inline-save-backdrop"
      onClick={(event) => {
        if (event.target === event.currentTarget && !isSaving) {
          setOpen(false);
        }
      }}
    >
      <div
        className="mem-save-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="memory-inline-save-popover"
      >
        <div className="mem-save-popover-head">
          <h3 id={titleId} className="mem-save-popover-title">
            沉淀为空间记忆
          </h3>
          <button
            type="button"
            className="mem-save-close-btn tone-focus"
            aria-label="关闭沉淀弹窗"
            disabled={isSaving}
            onClick={() => setOpen(false)}
          >
            <X size={13} strokeWidth={1.8} />
          </button>
        </div>

        <div className="mem-save-field">
          <label
            className="mem-save-label"
            htmlFor={`mem-save-content-${messageId}`}
          >
            记忆内容
          </label>
          <textarea
            id={`mem-save-content-${messageId}`}
            className="mem-save-textarea"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onKeyDown={handleTextareaKeyDown}
            placeholder="编辑要沉淀的记忆内容（⌘/Ctrl + Enter 确认）…"
            disabled={isSaving}
          />
        </div>

        <div className="mem-save-grid">
          <div className="mem-save-field">
            <label
              className="mem-save-label"
              htmlFor={`mem-save-kind-${messageId}`}
            >
              类型
            </label>
            <Select
              id={`mem-save-kind-${messageId}`}
              ariaLabel="记忆类型"
              className="mem-save-select"
              value={kind}
              onChange={(next) => setKind(next as MemoryKind)}
              options={KIND_OPTIONS.map((opt) => ({
                value: opt.value,
                label: opt.label,
              }))}
              disabled={isSaving}
            />
          </div>

          <div className="mem-save-field">
            <label
              className="mem-save-label"
              htmlFor={`mem-save-tier-${messageId}`}
            >
              分层
            </label>
            <Select
              id={`mem-save-tier-${messageId}`}
              ariaLabel="记忆分层"
              className="mem-save-select"
              value={tier}
              onChange={(next) => setTier(next as MemoryTier)}
              options={TIER_OPTIONS.map((opt) => ({
                value: opt.value,
                label: opt.label,
              }))}
              disabled={isSaving}
            />
          </div>
        </div>

        <div className="mem-save-field">
          <label
            className="mem-save-label"
            htmlFor={`mem-save-topic-${messageId}`}
          >
            主题路径
          </label>
          <input
            id={`mem-save-topic-${messageId}`}
            type="text"
            className="mem-save-input mem-inline-mono"
            value={topicPath}
            onChange={(e) => setTopicPath(e.target.value)}
            onKeyDown={handleTopicKeyDown}
            placeholder="如 decisions/auth"
            disabled={isSaving}
          />
        </div>

        <div className="mem-save-field">
          <span className="mem-save-label">溯源门牌</span>
          <div
            className="mem-save-source-well mem-inline-mono"
            title={initialDraft.sourceUri}
          >
            {initialDraft.sourceUri}
          </div>
        </div>

        {phase.kind === 'error' ? (
          <div className="mem-save-error" role="alert">
            {phase.message}
          </div>
        ) : null}

        <div className="mem-save-actions">
          <button
            type="button"
            className="mem-inline-ghost-btn tone-focus"
            onClick={() => setOpen(false)}
            disabled={isSaving}
          >
            取消
          </button>
          <button
            type="button"
            className="mem-inline-primary-btn tone-focus"
            disabled={isSaving || !content.trim()}
            onClick={() => void handleSubmit()}
          >
            {isSaving ? '写入中…' : '确认沉淀'}
          </button>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <>
      <button
        type="button"
        className={triggerClass}
        aria-label="沉淀为记忆"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="memory-inline-save-trigger"
        onClick={() => setOpen(true)}
      >
        {phase.kind === 'saved' ? (
          <Check size={12} strokeWidth={1.9} aria-hidden="true" />
        ) : (
          <BookmarkPlus size={12} strokeWidth={1.8} aria-hidden="true" />
        )}
        <span>{phase.kind === 'saved' ? '已沉淀' : '沉淀为记忆'}</span>
      </button>

      {modalNode
        ? typeof document !== 'undefined' && document.body
          ? createPortal(modalNode, document.body)
          : modalNode
        : null}
    </>
  );
}
