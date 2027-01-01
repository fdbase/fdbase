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
