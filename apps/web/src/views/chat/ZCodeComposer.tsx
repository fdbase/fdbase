import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { ArrowUp, CornerDownLeft, ListPlus, Square, X } from 'lucide-react';
import type { GatewayModelEntry, ReasoningEffort } from '../../api/types';
import type { QueuedComposerMessage } from '../../hooks/streamCoalescer';
import {
  classifyClipboardPaste,
  createDoubleEscController,
  DOUBLE_ESC_WINDOW_MS,
  sharedComposerDraftStore,
} from './approvalCopy';
import { computeContextUsage } from './modelCatalog';
import { ThoughtLevelControl } from './ThoughtLevelControl';
import { ZCodeModelSelector } from './ZCodeModelSelector';
import './zcode-chat.css';

export interface ZCodeComposerProps {
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>;
  readonly draftKey?: string;
  readonly value: string;
  readonly placeholder: string;
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly isStreaming: boolean;
  readonly hasOpenOverlay?: boolean;
  readonly popoverSlot?: ReactNode;
  readonly bannerSlot?: ReactNode;
  readonly topSlot?: ReactNode;
  readonly leftActions?: ReactNode;
  readonly rightActions?: ReactNode;
  readonly models?: readonly GatewayModelEntry[];
  readonly selectedModelKey?: string;
  readonly recentModelKeys?: readonly string[];
  readonly fallbackModelLabel?: string;
  readonly hideModelSelector?: boolean;
  readonly onModelChange?: (key: string) => void;
  readonly reasoningEffort?: ReasoningEffort;
  readonly supportedEffortLevels?: readonly ReasoningEffort[];
  readonly onReasoningEffortChange?: (effort: ReasoningEffort) => void;
  readonly usedTokens?: number | null;
  readonly contextWindow?: number | null;
  readonly queuedMessages?: readonly QueuedComposerMessage[];
  readonly onRemoveQueued?: (id: string) => void;
  readonly onClearQueued?: () => void;
  readonly onSteerQueued?: (item: QueuedComposerMessage) => void;
  readonly onPasteImage?: (file: File) => void;
  readonly onChange: (e: ChangeEvent<HTMLTextAreaElement>) => void;
  readonly onCompositionStart?: (e: CompositionEvent<HTMLTextAreaElement>) => void;
  readonly onCompositionEnd?: (e: CompositionEvent<HTMLTextAreaElement>) => void;
  readonly onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onSubmit: () => void;
  readonly onQueueSubmit?: () => void;
  readonly onStop?: () => void;
  readonly className?: string;
}

const MAX_TEXTAREA_HEIGHT_PX = 180;

function hasDomBlockingOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-popup-open]',
    ),
  );
}

/**
 * Unified ZCode-style single-box rounded composer shared across
 * core.chat (ChatCanvas) and core.bots (BotsMatrixView).
 */
export function ZCodeComposer({
  textareaRef: externalRef,
  draftKey,
  value,
  placeholder,
  ariaLabel = '消息输入框',
  disabled = false,
  isStreaming,
  hasOpenOverlay = false,
  popoverSlot,
  bannerSlot,
  topSlot,
  leftActions,
  rightActions,
  models = [],
  selectedModelKey = '',
  recentModelKeys = [],
  fallbackModelLabel,
  hideModelSelector = false,
  onModelChange,
  reasoningEffort = 'off',
  supportedEffortLevels = [],
  onReasoningEffortChange,
  usedTokens,
  contextWindow,
  queuedMessages = [],
  onRemoveQueued,
  onClearQueued,
  onSteerQueued,
  onPasteImage,
  onChange,
  onCompositionStart,
  onCompositionEnd,
  onKeyDown,
  onSubmit,
  onQueueSubmit,
  onStop,
  className,
}: ZCodeComposerProps) {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = externalRef ?? internalRef;
  const isComposingRef = useRef(false);
  const doubleEscRef = useRef(createDoubleEscController(DOUBLE_ESC_WINDOW_MS));
  const escHintTimerRef = useRef<number | null>(null);
  const prevDraftKeyRef = useRef<string | undefined>(draftKey);
  const [escArmedHint, setEscArmedHint] = useState(false);

  // Per-target-key draft isolation: restore saved draft when switching target key.
  useEffect(() => {
    if (!draftKey || prevDraftKeyRef.current === draftKey) return;
    prevDraftKeyRef.current = draftKey;
    isComposingRef.current = false;
    doubleEscRef.current.reset();
    setEscArmedHint(false);
    const restored = sharedComposerDraftStore.get(draftKey);
    if (restored !== value) {
      onChange({
        target: { value: restored, selectionStart: restored.length },
      } as ChangeEvent<HTMLTextAreaElement>);
    }
  }, [draftKey, onChange, value]);

  // Persist current draft under its target key.
  useEffect(() => {
    if (!draftKey) return;
    sharedComposerDraftStore.set(draftKey, value);
  }, [draftKey, value]);

  // Reset double-Esc armed state when streaming stops or overlays open.
  useEffect(() => {
    if (!isStreaming || hasOpenOverlay) {
      doubleEscRef.current.reset();
      setEscArmedHint(false);
    }
  }, [hasOpenOverlay, isStreaming]);

  useEffect(() => {
    return () => {
      if (escHintTimerRef.current !== null) {
        window.clearTimeout(escHintTimerRef.current);
      }
    };
  }, []);

  // Global 500ms double-Esc emergency stop (respecting overlay scope stack).
  useEffect(() => {
    if (!isStreaming || !onStop) return;
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const action = doubleEscRef.current.handleEscape({
        nowMs: Date.now(),
        isStreaming,
        hasBlockingOverlay: hasOpenOverlay || hasDomBlockingOverlay(),
        repeat: event.repeat,
        isComposing: isComposingRef.current || event.isComposing || event.keyCode === 229,
        defaultPrevented: event.defaultPrevented,
      });
      if (action === 'armed') {
        setEscArmedHint(true);
        if (escHintTimerRef.current !== null) {
          window.clearTimeout(escHintTimerRef.current);
        }
        escHintTimerRef.current = window.setTimeout(() => {
          escHintTimerRef.current = null;
          setEscArmedHint(false);
        }, DOUBLE_ESC_WINDOW_MS + 40);
      } else if (action === 'stop') {
        setEscArmedHint(false);
        event.preventDefault();
        onStop();
      }
    };
    window.addEventListener('keydown', handleWindowKeyDown);
    return () => window.removeEventListener('keydown', handleWindowKeyDown);
  }, [hasOpenOverlay, isStreaming, onStop]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 24), MAX_TEXTAREA_HEIGHT_PX);
    el.style.height = `${nextHeight}px`;
  }, [value, textareaRef]);

  const contextUsage = computeContextUsage(usedTokens, contextWindow);
  const hasDraft = value.trim().length > 0;
  const canQueue = isStreaming && hasDraft && Boolean(onQueueSubmit);
  const effectivePlaceholder = isStreaming
    ? onQueueSubmit
      ? '正在回复中，输入消息加入队列，双击 Esc 停止生成…'
      : '正在回复中，双击 Esc 停止生成…'
    : placeholder;

  const handleCompositionStart = (e: CompositionEvent<HTMLTextAreaElement>) => {
    isComposingRef.current = true;
    onCompositionStart?.(e);
  };

  const handleCompositionEnd = (e: CompositionEvent<HTMLTextAreaElement>) => {
    isComposingRef.current = false;
    onCompositionEnd?.(e);
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!onPasteImage) return;
    const data = e.clipboardData;
    if (!data) return;
    const plainText = data.getData('text/plain');
    let imageFile: File | null = null;
    for (const item of Array.from(data.items ?? [])) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        imageFile = item.getAsFile();
        if (imageFile) break;
      }
    }
    const route = classifyClipboardPaste({
      hasImage: Boolean(imageFile),
      hasPlainText: plainText.length > 0,
    });
    if (route === 'image' && imageFile) {
      e.preventDefault();
      onPasteImage(imageFile);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }
    if (e.repeat && (e.key === 'Enter' || e.key === 'Escape')) {
      e.preventDefault();
      return;
    }
    onKeyDown?.(e);
    if (e.defaultPrevented) {
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (disabled || !hasDraft) return;
      if (isStreaming) {
        onQueueSubmit?.();
      } else {
        onSubmit();
      }
    }
  };

  return (
    <div className={className ? `zcode-composer-region ${className}` : 'zcode-composer-region'}>
      <div className="zcode-composer-card">
        {popoverSlot}
        {bannerSlot}
        {topSlot}

        {queuedMessages.length > 0 ? (
          <div className="zcode-queue-strip" role="status" aria-label="待发送消息队列">
            <div className="zcode-queue-head">
              <span className="tabular-nums">待发送队列 · {queuedMessages.length}</span>
              {onClearQueued ? (
                <button
                  type="button"
                  className="zcode-queue-clear-btn tone-focus"
                  onClick={onClearQueued}
                >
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
        ) : null}

        <textarea
          ref={textareaRef}
          key={draftKey ?? 'default'}
          className="zcode-composer-textarea"
          rows={1}
          value={value}
          placeholder={effectivePlaceholder}
          aria-label={ariaLabel}
          disabled={disabled}
          onChange={onChange}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onPaste={handlePaste}
          onKeyDown={handleKeyDown}
        />

        <div className="zcode-composer-toolbar">
          <div className="zcode-composer-toolbar-left">
            {leftActions}

            {!hideModelSelector && onModelChange ? (
              <ZCodeModelSelector
                models={models}
                value={selectedModelKey}
                recentKeys={recentModelKeys}
                disabled={disabled}
                fallbackLabel={fallbackModelLabel}
                onChange={onModelChange}
              />
            ) : null}

            {!hideModelSelector &&
            onReasoningEffortChange &&
            supportedEffortLevels.length > 0 ? (
              <ThoughtLevelControl
                value={reasoningEffort}
                supportedLevels={supportedEffortLevels}
                disabled={disabled}
                onChange={onReasoningEffortChange}
              />
            ) : null}
          </div>

          <div className="zcode-composer-toolbar-right">
            {escArmedHint ? (
              <span className="zcode-context-pill" role="status">
                再按一次 Esc 停止
              </span>
            ) : null}

            {contextUsage ? (
              <span
                className={`zcode-context-pill tabular-nums${contextUsage.percent >= 85 ? ' is-high' : ''}`}
                title={`上下文窗口占用 ${contextUsage.percent}%（${contextUsage.label}）`}
              >
                {contextUsage.label}
              </span>
            ) : null}

            {rightActions}

            {canQueue ? (
              <button
                type="button"
                className="zcode-queue-submit-btn tone-focus"
                aria-label="加入待发送队列"
                title="当前正在回复，加入队列稍后自动发送"
                onClick={onQueueSubmit}
              >
                <ListPlus size={13} strokeWidth={1.85} aria-hidden="true" />
                <span>排队</span>
              </button>
            ) : null}

            {isStreaming && onStop ? (
              <button
                type="button"
                className="composer-stop-circle-btn tone-focus"
                aria-label="停止生成"
                title="停止生成（或双击 Esc）"
                onClick={onStop}
              >
                <Square size={11} strokeWidth={2.2} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className="composer-send-circle-btn tone-focus"
                aria-label="发送消息"
                title="发送消息 (Enter)"
                disabled={disabled || !hasDraft}
                onClick={onSubmit}
              >
                <ArrowUp size={16} strokeWidth={2.1} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
