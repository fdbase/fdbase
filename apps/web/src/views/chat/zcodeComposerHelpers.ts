import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type ChangeEvent, type RefObject,
} from 'react';
import type { ImeCompositionGuard } from '../../lib/ime';
import {
  classifyClipboardPaste, createDoubleEscController, DOUBLE_ESC_WINDOW_MS,
} from './approvalCopy';
import { sharedComposerHistoryStore, type ComposerHistoryStore } from './composerHistoryStore';
import { formatFileSize, type ChatAttachment } from './types';

export const MAX_TEXTAREA_HEIGHT_PX = 180;
export const LONG_PASTE_BYTES_THRESHOLD = 15 * 1024;
export const LONG_PASTE_CHARS_THRESHOLD = 15_000;
const CLIPBOARD_PREVIEW_MAX_CHARS = 1800;
const QUOTE_PREVIEW_MAX_CHARS = 72;

export type ComposerSyntheticChangeEvent = ChangeEvent<HTMLTextAreaElement> & {
  readonly suppressPopovers?: boolean;
};

/* ==========================================================================
   Long-Paste Clipboard Chips (>= 15KB) & Selection-to-Quote Chips
   ========================================================================== */

export interface ClipboardTextChip {
  readonly id: string;
  readonly text: string;
  readonly byteLength: number;
  readonly lineCount: number;
  readonly preview: string;
}

export function utf8ByteLength(text: string): number {
  return text ? new TextEncoder().encode(text).byteLength : 0;
}

export function isLongClipboardText(text: string): boolean {
  if (!text) return false;
  return text.length >= LONG_PASTE_CHARS_THRESHOLD || utf8ByteLength(text) >= LONG_PASTE_BYTES_THRESHOLD;
}

export function createClipboardTextChip(text: string, id?: string): ClipboardTextChip {
  const byteLength = utf8ByteLength(text);
  const lineCount = text.length === 0 ? 0 : text.split(/\r?\n/).length;
  const preview =
    text.length > CLIPBOARD_PREVIEW_MAX_CHARS
      ? `${text.slice(0, CLIPBOARD_PREVIEW_MAX_CHARS)}\n…`
      : text;
  return {
    id: id ?? `clip-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    text, byteLength, lineCount, preview,
  };
}

export function formatClipboardChipsContext(chips: readonly ClipboardTextChip[]): string {
  if (chips.length === 0) return '';
  return chips
    .map((c, idx) => `[粘贴文本 #${idx + 1} · ${formatFileSize(c.byteLength)} · ${c.lineCount} 行]\n${c.text}`)
    .join('\n\n');
}

export interface SelectionQuoteItem {
  readonly id: string;
  readonly text: string;
  readonly messageId?: string;
  readonly preview: string;
}

export function truncateQuotePreview(raw: string, maxChars = QUOTE_PREVIEW_MAX_CHARS): string {
  const compact = raw.replace(/\s+/g, ' ').trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars).trimEnd()}…`;
}

export function addSelectionQuoteDedup(
  existing: readonly SelectionQuoteItem[],
  incoming: { readonly text: string; readonly messageId?: string },
): readonly SelectionQuoteItem[] {
  const normalized = incoming.text.trim();
  if (!normalized || existing.some((item) => item.text === normalized)) return existing;
  return [
    ...existing,
    {
      id: `selq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      text: normalized,
      messageId: incoming.messageId,
      preview: truncateQuotePreview(normalized),
    },
  ];
}

export function formatSelectionQuotesPrefix(quotes: readonly SelectionQuoteItem[]): string {
  if (quotes.length === 0) return '';
  return quotes
    .map((q) => `[引用助手回复片段]\n${q.text.split(/\r?\n/).map((line) => `> ${line}`).join('\n')}`)
    .join('\n\n');
}

export function combineComposerContextBlocks(...blocks: readonly (string | null | undefined)[]): string {
  return blocks.map((b) => (b ?? '').trim()).filter(Boolean).join('\n\n');
}

export function buildLocalContextAttachment(extraBlocks: string): ChatAttachment {
  const bytes = utf8ByteLength(extraBlocks);
  const file = new File([extraBlocks], 'quoted-clipboard-context.md', { type: 'text/markdown' });
  return {
    id: `local-ctx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    file,
    name: '引用与粘贴上下文.md',
    sizeBytes: bytes,
    mimeType: 'text/markdown',
    kind: 'code',
    textSnippet: extraBlocks,
  };
}

/* ==========================================================================
   Permission Mode Cycle (Shift+Tab: ask -> guarded -> auto -> ask)
   ========================================================================== */

export type ComposerPermissionMode = 'ask' | 'guarded' | 'auto';

export interface PermissionModeMeta {
  readonly label: string;
  readonly description: string;
}

export const PERMISSION_MODE_META: Readonly<Record<ComposerPermissionMode, PermissionModeMeta>> = {
  ask: { label: '询问确认', description: '写入与外部工具调用前逐项确认（Shift+Tab 切换）' },
  guarded: { label: '受控执行', description: '低风险读取自动放行，高风险写入需审批（Shift+Tab 切换）' },
  auto: { label: '自动执行', description: '自动执行工具调用与文件变更，无需逐项确认（Shift+Tab 切换）' },
};

export function getNextPermissionMode(current: ComposerPermissionMode): ComposerPermissionMode {
  if (current === 'ask') return 'guarded';
  return current === 'guarded' ? 'auto' : 'ask';
}

/* ==========================================================================
   DOM Overlay & Paste Classification Helpers
   ========================================================================== */

export function hasDomBlockingOverlay(): boolean {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return false;
  return Boolean(
    document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-popup-open]'),
  );
}

export function resolveComposerPlaceholder(
  isStreaming: boolean, hasQueueSubmit: boolean, placeholder: string,
): string {
  if (!isStreaming) return placeholder;
  return hasQueueSubmit
    ? '正在回复中，Enter 排队 · ⌘Enter 插队，双击 Esc 停止…'
    : '正在回复中，双击 Esc 停止生成…';
}

export function extractPastedImageFile(data: DataTransfer | null): File | null {
  if (!data) return null;
  const plainText = data.getData('text/plain');
  let imageFile: File | null = null;
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      imageFile = item.getAsFile();
      if (imageFile) break;
    }
  }
  return classifyClipboardPaste({ hasImage: Boolean(imageFile), hasPlainText: plainText.length > 0 }) === 'image'
    ? imageFile
    : null;
}

/* ==========================================================================
   Hooks: Double-Esc Stop, Draft Sync, Focus Restore, Extras State, Auto-Height
   ========================================================================== */

export function useComposerDoubleEscStop({
  isStreaming, hasOpenOverlay, onStop, imeGuardRef,
}: {
  readonly isStreaming: boolean;
  readonly hasOpenOverlay: boolean;
  readonly onStop?: () => void;
  readonly imeGuardRef: RefObject<ImeCompositionGuard>;
}): { readonly escArmedHint: boolean; readonly resetDoubleEsc: () => void } {
  const doubleEscRef = useRef(createDoubleEscController(DOUBLE_ESC_WINDOW_MS));
  const escHintTimerRef = useRef<number | null>(null);
  const [escArmedHint, setEscArmedHint] = useState(false);

  const resetDoubleEsc = useCallback(() => {
    doubleEscRef.current.reset();
    if (escHintTimerRef.current !== null) {
      window.clearTimeout(escHintTimerRef.current);
      escHintTimerRef.current = null;
    }
    setEscArmedHint(false);
  }, []);

  useEffect(() => {
    if (!isStreaming || hasOpenOverlay) resetDoubleEsc();
  }, [hasOpenOverlay, isStreaming, resetDoubleEsc]);

  useEffect(() => () => {
    if (escHintTimerRef.current !== null) window.clearTimeout(escHintTimerRef.current);
  }, []);

  useEffect(() => {
    if (!isStreaming || !onStop) return;
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const action = doubleEscRef.current.handleEscape({
        nowMs: Date.now(), isStreaming,
        hasBlockingOverlay: hasOpenOverlay || hasDomBlockingOverlay(),
        repeat: event.repeat,
        isComposing: imeGuardRef.current.shouldBlockKeyEvent(event),
        defaultPrevented: event.defaultPrevented,
      });
      if (action === 'armed') {
        setEscArmedHint(true);
        if (escHintTimerRef.current !== null) window.clearTimeout(escHintTimerRef.current);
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
  }, [hasOpenOverlay, imeGuardRef, isStreaming, onStop]);

  return { escArmedHint, resetDoubleEsc };
}

export function useComposerDraftSync({
  draftKey, value, onChange, onDraftKeyReset, store = sharedComposerHistoryStore,
}: {
  readonly draftKey?: string;
  readonly value: string;
  readonly onChange: (e: ComposerSyntheticChangeEvent) => void;
  readonly onDraftKeyReset: () => void;
  readonly store?: ComposerHistoryStore;
}): void {
  const prevDraftKeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!draftKey) return;
    if (prevDraftKeyRef.current !== draftKey) {
      const isInitialMount = prevDraftKeyRef.current === undefined;
      prevDraftKeyRef.current = draftKey;
      if (!isInitialMount) onDraftKeyReset();
      const restored = store.getDraft(draftKey);
      if (restored !== value && (restored.length > 0 || !isInitialMount)) {
        onChange({
          target: { value: restored, selectionStart: restored.length },
          suppressPopovers: true,
        } as ComposerSyntheticChangeEvent);
      }
      return;
    }
    store.setDraft(draftKey, value);
  }, [draftKey, onChange, onDraftKeyReset, store, value]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleFlush = () => store.flushDrafts();
    window.addEventListener('beforeunload', handleFlush);
    window.addEventListener('pagehide', handleFlush);
    return () => {
      window.removeEventListener('beforeunload', handleFlush);
      window.removeEventListener('pagehide', handleFlush);
      store.flushDrafts();
    };
  }, [store]);
}

export function useComposerFocusSelectionRestore({
  textareaRef, hasOpenOverlay, disabled,
}: {
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly hasOpenOverlay: boolean;
  readonly disabled: boolean;
}): { readonly captureSelection: () => void } {
  const lastSelectionRef = useRef<{ readonly start: number; readonly end: number } | null>(null);
  const prevOverlayOpenRef = useRef(hasOpenOverlay);

  const captureSelection = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
    lastSelectionRef.current = { start, end };
  }, [textareaRef]);

  useEffect(() => {
    const wasOpen = prevOverlayOpenRef.current;
    prevOverlayOpenRef.current = hasOpenOverlay;
    if (!wasOpen || hasOpenOverlay || disabled) return;

    const snapshot = lastSelectionRef.current;
    const frameId = requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus?.();
      if (snapshot && typeof el.setSelectionRange === 'function') {
        const len = el.value?.length ?? 0;
        const start = Math.max(0, Math.min(snapshot.start, len));
        const end = Math.max(start, Math.min(snapshot.end, len));
        el.setSelectionRange(start, end);
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [disabled, hasOpenOverlay, textareaRef]);

  return { captureSelection };
}

export function useComposerExtrasState(
  conversationId: string | null,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
) {
  const [clipboardChips, setClipboardChips] = useState<readonly ClipboardTextChip[]>([]);
  const [selectionQuotes, setSelectionQuotes] = useState<readonly SelectionQuoteItem[]>([]);
  const [permissionMode, setPermissionMode] = useState<ComposerPermissionMode>('ask');

  useEffect(() => {
    setClipboardChips([]);
    setSelectionQuotes([]);
  }, [conversationId]);

  const addClipboardChip = useCallback((chip: ClipboardTextChip) => {
    setClipboardChips((prev) => [...prev, chip]);
  }, []);
  const removeClipboardChip = useCallback((id: string) => {
    setClipboardChips((prev) => prev.filter((item) => item.id !== id));
  }, []);
  const addSelectionQuote = useCallback(
    (payload: { readonly text: string; readonly messageId?: string }) => {
      setSelectionQuotes((prev) => addSelectionQuoteDedup(prev, payload));
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
    [textareaRef],
  );
  const removeSelectionQuote = useCallback((id: string) => {
    setSelectionQuotes((prev) => prev.filter((item) => item.id !== id));
  }, []);
  const clearAllExtras = useCallback(() => {
    setClipboardChips([]);
    setSelectionQuotes([]);
  }, []);
  const restoreExtras = useCallback(
    (chips: readonly ClipboardTextChip[], quotes: readonly SelectionQuoteItem[]) => {
      if (chips.length > 0) setClipboardChips(chips);
      if (quotes.length > 0) setSelectionQuotes(quotes);
    },
    [],
  );

  return {
    clipboardChips, selectionQuotes, permissionMode, setPermissionMode,
    addClipboardChip, removeClipboardChip, addSelectionQuote, removeSelectionQuote,
    clearAllExtras, restoreExtras,
  };
}

export function useTextareaAutoHeight(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  value: string,
): void {
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(Math.max(el.scrollHeight, 24), MAX_TEXTAREA_HEIGHT_PX);
    el.style.height = `${nextHeight}px`;
  }, [value, textareaRef]);
}
