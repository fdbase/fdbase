import type { KeyboardEvent } from 'react';
import { isKeyCaptureTarget } from './borrow-focus';

export interface ImeKeyEventLike {
  readonly key?: string;
  readonly keyCode?: number;
  readonly isComposing?: boolean;
  readonly nativeEvent?: {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  };
}

/**
 * Returns true when a keyboard event occurred during an active CJK / IME
 * composition session (e.g. selecting Chinese pinyin candidates).
 */
export function isImeComposingKeyEvent(
  event: ImeKeyEventLike | null | undefined,
): boolean {
  if (!event) return false;
  return Boolean(
    event.isComposing ||
      event.nativeEvent?.isComposing ||
      event.keyCode === 229 ||
      event.nativeEvent?.keyCode === 229,
  );
}

/**
 * Returns true when an `Escape` keydown inside a dialog should NOT dismiss the
 * dialog (either a CJK IME candidate menu is open, or a key-capturing surface
 * like a terminal/editor owns Escape).
 */
export function shouldIgnoreDialogEscape(
  event: ImeKeyEventLike & { readonly target?: EventTarget | null },
): boolean {
  if (event.key !== 'Escape') return false;
  return (
    isImeComposingKeyEvent(event) || isKeyCaptureTarget(event.target ?? null)
  );
}

/**
 * macOS Safari/WebKit fires `compositionend` immediately BEFORE the trailing
 * `keydown` (Enter/Escape, keyCode 13/27, isComposing=false) used to confirm
 * a Chinese/CJK IME candidate. Guarding keydown for a short window after
 * `compositionend` prevents accidental message sends or dialog dismissals.
 */
export const SAFARI_COMPOSITION_END_GUARD_MS = 50;

export function isWithinCompositionEndGuard(
  lastCompositionEndAt: number,
  nowMs: number = Date.now(),
  windowMs: number = SAFARI_COMPOSITION_END_GUARD_MS,
): boolean {
  if (lastCompositionEndAt <= 0) return false;
  const elapsed = nowMs - lastCompositionEndAt;
  return elapsed >= 0 && elapsed <= windowMs;
}

export interface ImeCompositionGuard {
  readonly isComposing: () => boolean;
  readonly onCompositionStart: () => void;
  readonly onCompositionEnd: (nowMs?: number) => void;
  readonly reset: () => void;
  readonly shouldBlockKeyEvent: (
    event: ImeKeyEventLike | null | undefined,
    nowMs?: number,
  ) => boolean;
}

export function createImeCompositionGuard(
  windowMs: number = SAFARI_COMPOSITION_END_GUARD_MS,
): ImeCompositionGuard {
  let composing = false;
  let lastEndedAt = 0;

  return {
    isComposing: () => composing,
    onCompositionStart: () => {
      composing = true;
    },
    onCompositionEnd: (nowMs: number = Date.now()) => {
      composing = false;
      lastEndedAt = nowMs;
    },
    reset: () => {
      composing = false;
      lastEndedAt = 0;
    },
    shouldBlockKeyEvent: (
      event: ImeKeyEventLike | null | undefined,
      nowMs: number = Date.now(),
    ) => {
      if (composing || isImeComposingKeyEvent(event)) return true;
      return isWithinCompositionEndGuard(lastEndedAt, nowMs, windowMs);
    },
  };
}

/**
 * Shared `<form onKeyDown={guardFormImeEnter}>` handler that blocks Enter from
 * implicitly submitting a form while a CJK IME composition is active.
 */
export function guardFormImeEnter(
  event: KeyboardEvent<HTMLFormElement>,
): void {
  if (event.key === 'Enter' && isImeComposingKeyEvent(event)) {
    event.preventDefault();
  }
}
