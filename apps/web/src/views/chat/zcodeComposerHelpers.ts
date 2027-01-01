import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type RefObject,
} from 'react';
import {
  classifyClipboardPaste,
  createDoubleEscController,
  DOUBLE_ESC_WINDOW_MS,
  sharedComposerDraftStore,
} from './approvalCopy';
import type { ImeCompositionGuard } from '../../lib/ime';

export const MAX_TEXTAREA_HEIGHT_PX = 180;

export function hasDomBlockingOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-popup-open]',
    ),
  );
}

export function resolveComposerPlaceholder(
  isStreaming: boolean,
  hasQueueSubmit: boolean,
  placeholder: string,
): string {
  if (!isStreaming) return placeholder;
  return hasQueueSubmit
    ? '正在回复中，输入消息加入队列，双击 Esc 停止生成…'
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
  const route = classifyClipboardPaste({
    hasImage: Boolean(imageFile),
    hasPlainText: plainText.length > 0,
  });
  return route === 'image' ? imageFile : null;
}

export function useComposerDoubleEscStop({
  isStreaming,
  hasOpenOverlay,
  onStop,
  imeGuardRef,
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
    if (!isStreaming || hasOpenOverlay) {
      resetDoubleEsc();
    }
  }, [hasOpenOverlay, isStreaming, resetDoubleEsc]);

  useEffect(() => {
    return () => {
      if (escHintTimerRef.current !== null) {
        window.clearTimeout(escHintTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!isStreaming || !onStop) return;
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const action = doubleEscRef.current.handleEscape({
        nowMs: Date.now(),
        isStreaming,
        hasBlockingOverlay: hasOpenOverlay || hasDomBlockingOverlay(),
        repeat: event.repeat,
        isComposing: imeGuardRef.current.shouldBlockKeyEvent(event),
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
  }, [hasOpenOverlay, imeGuardRef, isStreaming, onStop]);

  return { escArmedHint, resetDoubleEsc };
}

export function useComposerDraftSync({
  draftKey,
  value,
  onChange,
  onDraftKeyReset,
}: {
  readonly draftKey?: string;
  readonly value: string;
  readonly onChange: (e: ChangeEvent<HTMLTextAreaElement>) => void;
  readonly onDraftKeyReset: () => void;
}): void {
  const prevDraftKeyRef = useRef<string | undefined>(draftKey);

  useEffect(() => {
    if (!draftKey) return;
    if (prevDraftKeyRef.current !== draftKey) {
      prevDraftKeyRef.current = draftKey;
      onDraftKeyReset();
      const restored = sharedComposerDraftStore.get(draftKey);
      if (restored !== value) {
        onChange({
          target: { value: restored, selectionStart: restored.length },
        } as ChangeEvent<HTMLTextAreaElement>);
      }
      return;
    }
    sharedComposerDraftStore.set(draftKey, value);
  }, [draftKey, onChange, onDraftKeyReset, value]);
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
