import { useEffect, useState, type KeyboardEvent } from 'react';
import { BookmarkPlus, Check, X } from 'lucide-react';
import type {
  MemoryIngestRequest,
  MemoryKind,
  MemoryTier,
  SpaceId,
} from '../../api/types';
import { Popover, Select } from '../../primitives';
import './memory-inline.css';

export interface SuggestedMemoryDraft {
  content: string;
  kind: MemoryKind;
  tier: MemoryTier;
  topicPath: string;
  sourceUri: string;
}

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

export interface ImeKeyEventLike {
  key?: string;
  keyCode?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  nativeEvent?: { isComposing?: boolean };
  isComposing?: boolean;
}

/**
 * Chinese / CJK IME guard: returns true while an IME composition session is active
 * so Enter/Escape never prematurely submits or dismisses the popover.
 */
export function isImeComposingKeyEvent(event: ImeKeyEventLike): boolean {
  return Boolean(
    event.nativeEvent?.isComposing ||
      event.isComposing ||
      event.keyCode === 229,
  );
}

/**
 * Determines whether a keyboard event on the save popover textarea should submit.
 */
export function shouldSubmitMemorySaveKeyEvent(
  event: ImeKeyEventLike,
): boolean {
  if (isImeComposingKeyEvent(event)) return false;
  return event.key === 'Enter' && Boolean(event.metaKey || event.ctrlKey);
}

/**
 * Builds deterministic default draft fields for one-click "沉淀为记忆".
 */
export function buildSuggestedMemoryDraft(input: {
  spaceId: SpaceId;
  messageId: string;
  conversationId?: string;
  content: string;
  suggestedKind?: MemoryKind;
  suggestedTier?: MemoryTier;
  suggestedTopicPath?: string;
}): SuggestedMemoryDraft {
  const trimmed = input.content.trim();
  const kind: MemoryKind =
    input.suggestedKind ??
    (/偏好|习惯|称呼|风格/.test(trimmed)
      ? 'preference'
      : /决定|方案|拍板|选型/.test(trimmed)
        ? 'decision'
        : /步骤|流程|规范/.test(trimmed)
          ? 'procedure'
          : 'fact');

  const tier: MemoryTier =
    input.suggestedTier ??
    (trimmed.length > 0 && trimmed.length <= 160 && (kind === 'preference' || kind === 'decision')
      ? 'hot_index'
      : 'cold_note');

  const defaultTopicByKind: Record<MemoryKind, string> = {
    fact: 'facts/chat',
    preference: 'preferences/workflow',
    decision: 'decisions/chat',
    procedure: 'procedures/chat',
    episode: 'episodes/chat',
  };

  const topicPath =
    input.suggestedTopicPath?.trim() || defaultTopicByKind[kind];

  const sourceUri = input.conversationId
    ? `fdb://${input.spaceId}/conversations/${input.conversationId}/messages/${input.messageId}`
    : `fdb://${input.spaceId}/messages/${input.messageId}`;

  return {
    content: trimmed,
    kind,
    tier,
    topicPath,
    sourceUri,
  };
}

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
    } catch {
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

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className={triggerClass}
        aria-label="沉淀为记忆"
        data-testid="memory-inline-save-trigger"
      >
        {phase.kind === 'saved' ? (
          <Check size={12} strokeWidth={1.9} aria-hidden="true" />
        ) : (
          <BookmarkPlus size={12} strokeWidth={1.8} aria-hidden="true" />
        )}
        <span>{phase.kind === 'saved' ? '已沉淀' : '沉淀为记忆'}</span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner side="top" align="end" sideOffset={8}>
          <Popover.Popup
            className="mem-save-popover-popup"
            aria-label="沉淀为空间记忆"
            data-testid="memory-inline-save-popover"
          >
            <div className="mem-save-popover-head">
              <h3 className="mem-save-popover-title">沉淀为空间记忆</h3>
              <button
                type="button"
                className="mem-save-close-btn tone-focus"
                aria-label="关闭沉淀弹窗"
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
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
