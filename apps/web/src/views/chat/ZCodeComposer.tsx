import {
  useCallback, useEffect, useRef, useState,
  type ChangeEvent, type ClipboardEvent, type CompositionEvent,
  type KeyboardEvent, type ReactNode, type RefObject,
} from 'react';
import { ArrowUp, ListPlus, Square } from 'lucide-react';
import type { GatewayModelEntry, ReasoningEffort } from '../../api/types';
import type { QueuedComposerMessage } from '../../hooks/streamCoalescer';
import { createImeCompositionGuard } from '../../lib/ime';
import {
  createPromptHistoryNavigator, sharedComposerHistoryStore, type ComposerHistoryStore,
} from './composerHistoryStore';
import { computeContextUsage } from './modelCatalog';
import {
  ClipboardChipStrip, ComposerQueueStrip, PermissionAutoConfirmBar, PermissionModePill,
  SelectionReferenceChipList,
} from './SelectionReferenceChip';
import { ThoughtLevelControl } from './ThoughtLevelControl';
import {
  createClipboardTextChip, extractPastedImageFile, getNextPermissionMode, isLongClipboardText,
  resolveComposerPlaceholder, useComposerDoubleEscStop, useComposerDraftSync,
  useComposerFocusSelectionRestore, useTextareaAutoHeight,
  type ClipboardTextChip, type ComposerPermissionMode, type ComposerSyntheticChangeEvent,
  type SelectionQuoteItem,
} from './zcodeComposerHelpers';
import { ZCodeModelSelector } from './ZCodeModelSelector';
import './zcode-chat.css';
import './chat-composer-zcode.css';

export interface ZCodeComposerProps {
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>;
  readonly draftKey?: string;
  readonly historyStore?: ComposerHistoryStore;
  readonly value: string;
  readonly placeholder: string;
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly isStreaming: boolean;
  readonly isDragOver?: boolean;
  readonly hasOpenOverlay?: boolean;
  readonly popoverSlot?: ReactNode;
  readonly bannerSlot?: ReactNode;
  readonly topSlot?: ReactNode;
  readonly leftActions?: ReactNode;
  readonly rightActions?: ReactNode;
  readonly executorChip?: ReactNode;
  readonly pendingAutoConfirmExternal?: boolean;
  readonly onPendingAutoConfirmExternalChange?: (open: boolean) => void;
  readonly recalledInterruptedPrompt?: string | null;
  readonly onConsumeInterruptedPrompt?: () => void;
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
  readonly onSteerSubmit?: () => void;
  readonly clipboardChips?: readonly ClipboardTextChip[];
  readonly onAddClipboardChip?: (chip: ClipboardTextChip) => void;
  readonly onRemoveClipboardChip?: (id: string) => void;
  readonly selectionQuotes?: readonly SelectionQuoteItem[];
  readonly onRemoveSelectionQuote?: (id: string) => void;
  readonly permissionMode?: ComposerPermissionMode;
  readonly onPermissionModeChange?: (mode: ComposerPermissionMode) => void;
  readonly showPermissionMode?: boolean;
  readonly onPasteImage?: (file: File) => void;
  readonly onChange: (e: ChangeEvent<HTMLTextAreaElement>) => void;
  readonly onPaste?: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  readonly onCompositionStart?: (e: CompositionEvent<HTMLTextAreaElement>) => void;
  readonly onCompositionEnd?: (e: CompositionEvent<HTMLTextAreaElement>) => void;
  readonly onKeyDown?: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
  readonly onSubmit: () => void;
  readonly onQueueSubmit?: () => void;
  readonly onStop?: () => void;
  readonly canSubmit?: boolean;
  readonly className?: string;
}

export function ZCodeComposer(props: ZCodeComposerProps) {
  const {
    textareaRef: externalRef, draftKey, historyStore = sharedComposerHistoryStore,
    value, placeholder, ariaLabel = '消息输入框', disabled = false, isStreaming,
    isDragOver = false, hasOpenOverlay = false, popoverSlot, bannerSlot, topSlot,
    leftActions, rightActions, executorChip, pendingAutoConfirmExternal,
    onPendingAutoConfirmExternalChange, recalledInterruptedPrompt, onConsumeInterruptedPrompt,
    models = [], selectedModelKey = '', recentModelKeys = [], fallbackModelLabel,
    hideModelSelector = false, onModelChange, reasoningEffort = 'off',
    supportedEffortLevels = [], onReasoningEffortChange, usedTokens, contextWindow,
    queuedMessages = [], onRemoveQueued, onClearQueued, onSteerQueued, onSteerSubmit,
    clipboardChips: controlledChips, onAddClipboardChip, onRemoveClipboardChip,
    selectionQuotes = [], onRemoveSelectionQuote, permissionMode: controlledPermMode,
    onPermissionModeChange, showPermissionMode = true, onPasteImage, onChange, onPaste,
    onCompositionStart, onCompositionEnd, onKeyDown, onSubmit, onQueueSubmit, onStop,
    canSubmit, className,
  } = props;

  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = externalRef ?? internalRef;
  const imeGuardRef = useRef(createImeCompositionGuard());
  const historyNavRef = useRef(createPromptHistoryNavigator(historyStore));
  const lastRecalledValueRef = useRef<string | null>(null);
  const [internalChips, setInternalChips] = useState<readonly ClipboardTextChip[]>([]);
  const [previewOpenIds, setPreviewOpenIds] = useState<ReadonlySet<string>>(() => new Set());
  const [internalPermMode, setInternalPermMode] = useState<ComposerPermissionMode>('ask');
  const [internalPendingAuto, setInternalPendingAuto] = useState(false);

  const activeChips = controlledChips ?? internalChips;
  const activePermMode = controlledPermMode ?? internalPermMode;
  const pendingAutoConfirm = pendingAutoConfirmExternal ?? internalPendingAuto;
  const setPendingAutoConfirm = useCallback(
    (next: boolean) => {
      if (pendingAutoConfirmExternal === undefined) setInternalPendingAuto(next);
      onPendingAutoConfirmExternalChange?.(next);
    },
    [onPendingAutoConfirmExternalChange, pendingAutoConfirmExternal],
  );
  const effectiveOverlayOpen = hasOpenOverlay || pendingAutoConfirm;

  useEffect(() => {
    if (!historyNavRef.current.isBrowsing()) { lastRecalledValueRef.current = null; return; }
    if (lastRecalledValueRef.current !== null && value !== lastRecalledValueRef.current) {
      historyNavRef.current.reset();
      lastRecalledValueRef.current = null;
    }
  }, [value]);

  const { escArmedHint, resetDoubleEsc } = useComposerDoubleEscStop({
    isStreaming, hasOpenOverlay: effectiveOverlayOpen, onStop, imeGuardRef,
  });
  const handleDraftKeyReset = useCallback(() => {
    imeGuardRef.current.reset();
    historyNavRef.current.reset();
    lastRecalledValueRef.current = null;
    resetDoubleEsc();
    setPendingAutoConfirm(false);
    if (!controlledChips) setInternalChips([]);
    setPreviewOpenIds(new Set());
  }, [controlledChips, resetDoubleEsc, setPendingAutoConfirm]);
  useComposerDraftSync({
    draftKey, value, onChange, onDraftKeyReset: handleDraftKeyReset, store: historyStore,
  });
  const { captureSelection } = useComposerFocusSelectionRestore({
    textareaRef, hasOpenOverlay: effectiveOverlayOpen, disabled,
  });
  useTextareaAutoHeight(textareaRef, value);
  const applyPermissionMode = useCallback(
    (next: ComposerPermissionMode) => {
      if (controlledPermMode === undefined) setInternalPermMode(next);
      onPermissionModeChange?.(next);
    },
    [controlledPermMode, onPermissionModeChange],
  );
  const requestCyclePermissionMode = useCallback(() => {
    const next = getNextPermissionMode(activePermMode);
    if (next === 'auto') { setPendingAutoConfirm(true); return; }
    setPendingAutoConfirm(false);
    applyPermissionMode(next);
  }, [activePermMode, applyPermissionMode, setPendingAutoConfirm]);

  const emitSilentChange = useCallback(
    (nextValue: string, caret: number) => {
      onChange({
        target: { value: nextValue, selectionStart: caret },
        suppressPopovers: true,
      } as ComposerSyntheticChangeEvent);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus?.();
        el.setSelectionRange?.(caret, caret);
      });
    },
    [onChange, textareaRef],
  );

  const handleRemoveChip = useCallback(
    (id: string) => {
      setPreviewOpenIds((prev) => { if (!prev.has(id)) return prev; const n = new Set(prev); n.delete(id); return n; });
      if (onRemoveClipboardChip) onRemoveClipboardChip(id);
      else setInternalChips((prev) => prev.filter((item) => item.id !== id));
    },
    [onRemoveClipboardChip],
  );
  const handleExpandChip = useCallback(
    (chip: ClipboardTextChip) => {
      handleRemoveChip(chip.id);
      const nextValue = value ? `${value}\n${chip.text}` : chip.text;
      emitSilentChange(nextValue, nextValue.length);
    },
    [emitSilentChange, handleRemoveChip, value],
  );
  const toggleChipPreview = useCallback((id: string) => {
    setPreviewOpenIds((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  }, []);

  const contextUsage = computeContextUsage(usedTokens, contextWindow);
  const hasDraft =
    canSubmit ?? (value.trim().length > 0 || activeChips.length > 0 || selectionQuotes.length > 0);
  const canQueue = isStreaming && hasDraft && Boolean(onQueueSubmit);
  const showStreamHint = isStreaming && Boolean(onQueueSubmit || onSteerSubmit || onSteerQueued);
  const effectivePlaceholder = resolveComposerPlaceholder(isStreaming, Boolean(onQueueSubmit), placeholder);

  const handleInputChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    historyNavRef.current.reset();
    onChange(e);
    captureSelection();
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    if (onPasteImage) {
      const imageFile = extractPastedImageFile(e.clipboardData);
      if (imageFile) { e.preventDefault(); onPasteImage(imageFile); return; }
    }
    const plainText = e.clipboardData?.getData('text/plain') ?? '';
    if (isLongClipboardText(plainText)) {
      e.preventDefault();
      const chip = createClipboardTextChip(plainText);
      if (onAddClipboardChip) onAddClipboardChip(chip); else setInternalChips((prev) => [...prev, chip]);
      return;
    }
    onPaste?.(e);
  };

  const triggerPrimarySubmit = () => {
    if (disabled || !hasDraft) return;
    historyNavRef.current.reset();
    if (value.trim()) historyStore.pushPrompt(value);
    onSubmit();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (imeGuardRef.current.shouldBlockKeyEvent(e)) return;
    if (pendingAutoConfirm && e.key === 'Escape') { e.preventDefault(); setPendingAutoConfirm(false); return; }
    if (e.repeat && (e.key === 'Enter' || e.key === 'Escape')) { e.preventDefault(); return; }
    if (!effectiveOverlayOpen && showPermissionMode && e.key === 'Tab' && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      requestCyclePermissionMode();
      return;
    }
    if (!effectiveOverlayOpen && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      if (e.key === 'ArrowUp' && value === '' && recalledInterruptedPrompt) {
        e.preventDefault();
        emitSilentChange(recalledInterruptedPrompt, recalledInterruptedPrompt.length);
        onConsumeInterruptedPrompt?.();
        return;
      }
      const el = e.currentTarget;
      const input = { value, selectionStart: el.selectionStart ?? value.length, selectionEnd: el.selectionEnd ?? value.length };
      const step = e.key === 'ArrowUp' ? historyNavRef.current.navigateUp(input) : historyNavRef.current.navigateDown(input);
      if (step) {
        e.preventDefault();
        lastRecalledValueRef.current = historyNavRef.current.isBrowsing() ? step.value : null;
        emitSilentChange(step.value, step.caret);
        return;
      }
    }
    if (isStreaming && e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (disabled) return;
      if (hasDraft && onSteerSubmit) {
        historyNavRef.current.reset();
        if (value.trim()) historyStore.pushPrompt(value);
        onSteerSubmit();
      } else if (!hasDraft && queuedMessages.length > 0 && onSteerQueued) {
        onSteerQueued(queuedMessages[0]);
      } else if (hasDraft && onQueueSubmit) {
        onQueueSubmit();
      }
      return;
    }
    onKeyDown?.(e);
    if (e.defaultPrevented) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      if (disabled || !hasDraft) return;
      if (isStreaming) { historyNavRef.current.reset(); if (value.trim()) historyStore.pushPrompt(value); onQueueSubmit?.(); }
      else { triggerPrimarySubmit(); }
    }
  };

  return (
    <div className={className ? `zcode-composer-region ${className}` : 'zcode-composer-region'}>
      <div className="zcode-composer-card" data-drag-over={isDragOver ? 'true' : undefined}>
        {popoverSlot}
        {bannerSlot}
        {pendingAutoConfirm ? (
          <PermissionAutoConfirmBar
            onCancel={() => setPendingAutoConfirm(false)}
            onConfirm={() => { setPendingAutoConfirm(false); applyPermissionMode('auto'); }}
          />
        ) : null}
        {selectionQuotes.length > 0 && onRemoveSelectionQuote ? (
          <SelectionReferenceChipList quotes={selectionQuotes} onRemove={onRemoveSelectionQuote} />
        ) : null}
        <ClipboardChipStrip chips={activeChips} previewOpenIds={previewOpenIds} onTogglePreview={toggleChipPreview} onExpand={handleExpandChip} onRemove={handleRemoveChip} />
        {topSlot}
        <ComposerQueueStrip queuedMessages={queuedMessages} isStreaming={isStreaming} onClearQueued={onClearQueued} onSteerQueued={onSteerQueued} onRemoveQueued={onRemoveQueued} />

        <textarea
          ref={textareaRef} key={draftKey ?? 'default'} className="zcode-composer-textarea" rows={1}
          value={value} placeholder={effectivePlaceholder} aria-label={ariaLabel} disabled={disabled}
          onChange={handleInputChange} onSelect={captureSelection} onKeyUp={captureSelection}
          onMouseUp={captureSelection} onFocus={captureSelection} onBlur={captureSelection}
          onCompositionStart={(e) => { imeGuardRef.current.onCompositionStart(); onCompositionStart?.(e); }}
          onCompositionEnd={(e) => { imeGuardRef.current.onCompositionEnd(); onCompositionEnd?.(e); }}
          onPaste={handlePaste} onKeyDown={handleKeyDown}
        />

        <div className="zcode-composer-toolbar">
          <div className="zcode-composer-toolbar-left">
            {leftActions}
            {executorChip ?? (
              <>
                {!hideModelSelector && onModelChange ? (
                  <ZCodeModelSelector models={models} value={selectedModelKey} recentKeys={recentModelKeys} disabled={disabled} fallbackLabel={fallbackModelLabel} onChange={onModelChange} />
                ) : null}
                {!hideModelSelector && onReasoningEffortChange && supportedEffortLevels.length > 0 ? (
                  <ThoughtLevelControl value={reasoningEffort} supportedLevels={supportedEffortLevels} disabled={disabled} onChange={onReasoningEffortChange} />
                ) : null}
                {showPermissionMode ? (
                  <PermissionModePill mode={activePermMode} disabled={disabled} onClick={requestCyclePermissionMode} />
                ) : null}
              </>
            )}
          </div>

          <div className="zcode-composer-toolbar-right">
            {escArmedHint ? <span className="zcode-context-pill" role="status">再按一次 Esc 停止</span> : null}
            {showStreamHint ? (
              <span className="zcode-stream-micro-hint" aria-label="流式发送快捷键">
                <kbd className="zcode-stream-kbd">Enter</kbd><span>排队</span>
                <kbd className="zcode-stream-kbd">⌘Enter</kbd><span>插队</span>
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
              <button type="button" className="zcode-queue-submit-btn tone-focus" aria-label="加入待发送队列" title="当前正在回复，加入队列稍后自动发送" onClick={onQueueSubmit}>
                <ListPlus size={13} strokeWidth={1.85} aria-hidden="true" />
                <span>排队</span>
              </button>
            ) : null}
            {isStreaming && onStop ? (
              <button type="button" className="composer-stop-circle-btn tone-focus" aria-label="停止生成" title="停止生成（或双击 Esc）" onClick={onStop}>
                <Square size={11} strokeWidth={2.2} fill="currentColor" />
              </button>
            ) : (
              <button type="button" className="composer-send-circle-btn tone-focus" aria-label="发送消息" title="发送消息 (Enter)" disabled={disabled || !hasDraft} onClick={triggerPrimarySubmit}>
                <ArrowUp size={16} strokeWidth={2.1} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
