/* @tone-ui-primitive */
import * as React from "react";
import { createPortal } from "react-dom";
import { isImeComposing, isToneMotionReduced, useIsomorphicLayoutEffect } from "./runtime";

export function TonePortal({
  children,
  container,
}: {
  children: React.ReactNode;
  container?: HTMLElement | null;
}) {
  const [mounted, setMounted] = React.useState(false);

  useIsomorphicLayoutEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted || typeof document === "undefined") return null;
  const target = container ?? document.body;

  return createPortal(
    <div data-tone-portal-layer="true" style={{ display: "contents" }}>
      {children}
    </div>,
    target,
  );
}

/* --- Global Modal Stack Arbitration & Ref-Counted Scroll Lock (Tone UI v1.3) --- */

interface ToneStackEntry {
  id: string;
  onEscape?: () => void;
}

const toneOverlayStack: ToneStackEntry[] = [];
const toneStackListeners = new Set<() => void>();
let toneGlobalKeyListenerBound = false;
let toneScrollLockCount = 0;
let toneScrollLocked = false;
let toneScrollUnlockTimer: number | null = null;
let toneSavedBodyOverflow = "";
let toneSavedBodyPaddingRight = "";

function emitStackChange() {
  toneStackListeners.forEach((fn) => fn());
}

function handleGlobalStackKeyDown(e: KeyboardEvent) {
  if (isImeComposing(e) || e.defaultPrevented) return;
  if (e.key !== "Escape") return;
  if (toneOverlayStack.length === 0) return;
  const top = toneOverlayStack[toneOverlayStack.length - 1];
  if (top?.onEscape) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    top.onEscape();
  }
}

function ensureGlobalStackListener() {
  if (typeof window === "undefined" || toneGlobalKeyListenerBound) return;
  window.addEventListener("keydown", handleGlobalStackKeyDown, true);
  toneGlobalKeyListenerBound = true;
}

function pushOverlayStack(entry: ToneStackEntry) {
  ensureGlobalStackListener();
  const idx = toneOverlayStack.findIndex((item) => item.id === entry.id);
  if (idx >= 0) toneOverlayStack.splice(idx, 1);
  toneOverlayStack.push(entry);
  emitStackChange();
}

function updateOverlayStackHandler(id: string, onEscape?: () => void) {
  const found = toneOverlayStack.find((item) => item.id === id);
  if (found) found.onEscape = onEscape;
}

function removeOverlayStack(id: string) {
  const idx = toneOverlayStack.findIndex((item) => item.id === id);
  if (idx >= 0) {
    toneOverlayStack.splice(idx, 1);
    emitStackChange();
  }
}

function clearPendingScrollUnlock() {
  if (toneScrollUnlockTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(toneScrollUnlockTimer);
    toneScrollUnlockTimer = null;
  }
}

function acquireBodyScrollLock() {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  clearPendingScrollUnlock();
  if (!toneScrollLocked) {
    toneScrollLocked = true;
    toneSavedBodyOverflow = document.body.style.overflow;
    toneSavedBodyPaddingRight = document.body.style.paddingInlineEnd;
    const scrollbarW = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.overflow = "hidden";
    if (scrollbarW > 0) {
      const currentPad = Number.parseFloat(getComputedStyle(document.body).paddingInlineEnd) || 0;
      document.body.style.paddingInlineEnd = `${currentPad + scrollbarW}px`;
    }
  }
  toneScrollLockCount += 1;
}

function finalizeBodyScrollUnlock() {
  if (typeof document === "undefined") return;
  if (toneScrollLockCount > 0 || !toneScrollLocked) return;
  toneScrollLocked = false;
  document.body.style.overflow = toneSavedBodyOverflow;
  document.body.style.paddingInlineEnd = toneSavedBodyPaddingRight;
}

function releaseBodyScrollLock(delayMs = 0) {
  if (typeof document === "undefined") return;
  toneScrollLockCount = Math.max(0, toneScrollLockCount - 1);
  if (toneScrollLockCount > 0) return;
  clearPendingScrollUnlock();
  if (delayMs > 0 && typeof window !== "undefined" && !isToneMotionReduced()) {
    toneScrollUnlockTimer = window.setTimeout(() => {
      toneScrollUnlockTimer = null;
      finalizeBodyScrollUnlock();
    }, delayMs);
    return;
  }
  finalizeBodyScrollUnlock();
}

export const TONE_Z_MODAL_BASE = 50;

export function useModalStack(
  open: boolean,
  onEscape?: () => void,
): { id: string; isTop: boolean; zIndex: number } {
  const id = React.useId();
  const onEscapeRef = React.useRef(onEscape);
  onEscapeRef.current = onEscape;

  const [stackState, setStackState] = React.useState<{ isTop: boolean; zIndex: number }>({
    isTop: false,
    zIndex: TONE_Z_MODAL_BASE,
  });

  const hasEscapeHandler = typeof onEscape === "function";

  useIsomorphicLayoutEffect(() => {
    if (!open) {
      setStackState((prev) =>
        !prev.isTop && prev.zIndex === TONE_Z_MODAL_BASE
          ? prev
          : { isTop: false, zIndex: TONE_Z_MODAL_BASE },
      );
      return;
    }

    const syncSnapshot = () => {
      const idx = toneOverlayStack.findIndex((item) => item.id === id);
      const next =
        idx < 0
          ? { isTop: false, zIndex: TONE_Z_MODAL_BASE }
          : {
              isTop: idx === toneOverlayStack.length - 1,
              zIndex: TONE_Z_MODAL_BASE + idx * 2,
            };
      setStackState((prev) =>
        prev.isTop === next.isTop && prev.zIndex === next.zIndex ? prev : next,
      );
    };

    toneStackListeners.add(syncSnapshot);
    pushOverlayStack({
      id,
      onEscape: hasEscapeHandler ? () => onEscapeRef.current?.() : undefined,
    });
    syncSnapshot();

    return () => {
      toneStackListeners.delete(syncSnapshot);
      removeOverlayStack(id);
    };
  }, [open, id, hasEscapeHandler]);

  React.useEffect(() => {
    if (open) {
      updateOverlayStackHandler(id, hasEscapeHandler ? () => onEscapeRef.current?.() : undefined);
    }
  }, [open, id, hasEscapeHandler]);

  return {
    id,
    isTop: open ? stackState.isTop : false,
    zIndex: open ? stackState.zIndex : TONE_Z_MODAL_BASE,
  };
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "textarea:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "summary",
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.getAttribute("aria-hidden") === "true" || el.hasAttribute("inert")) return false;
    const style = window.getComputedStyle(el);
    return style.display !== "none" && style.visibility !== "hidden";
  });
}

export function useDialogA11y(
  open: boolean,
  panelRef: React.RefObject<HTMLElement | null>,
  onClose: () => void,
  options?: {
    lockScroll?: boolean;
    restoreFocus?: boolean;
    closeOnEscape?: boolean;
    unlockDelayMs?: number;
    initialFocus?: "first" | "panel" | React.RefObject<HTMLElement | null>;
  },
): { id: string; isTop: boolean; zIndex: number } {
  const lockScroll = options?.lockScroll ?? true;
  const restoreFocus = options?.restoreFocus ?? true;
  const closeOnEscape = options?.closeOnEscape ?? true;
  const unlockDelayMs = options?.unlockDelayMs ?? 140;
  const initialFocus = options?.initialFocus ?? "first";
  const stack = useModalStack(open, closeOnEscape ? onClose : undefined);
  const prevFocusRef = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    if (!open || typeof document === "undefined") return;
    prevFocusRef.current = document.activeElement as HTMLElement | null;

    if (lockScroll) acquireBodyScrollLock();

    const rafId = window.requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const active = document.activeElement;
      if (active && panel.contains(active)) return;
      if (initialFocus === "panel") {
        if (!panel.hasAttribute("tabindex")) panel.setAttribute("tabindex", "-1");
        panel.focus({ preventScroll: true });
        return;
      }
      if (initialFocus && typeof initialFocus === "object" && initialFocus.current) {
        initialFocus.current.focus({ preventScroll: true });
        return;
      }
      const focusables = getFocusableElements(panel);
      if (focusables.length > 0) {
        focusables[0]?.focus({ preventScroll: true });
      } else {
        if (!panel.hasAttribute("tabindex")) panel.setAttribute("tabindex", "-1");
        panel.focus({ preventScroll: true });
      }
    });

    return () => {
      window.cancelAnimationFrame(rafId);
      if (lockScroll) releaseBodyScrollLock(unlockDelayMs);
      if (restoreFocus) {
        const prev = prevFocusRef.current;
        if (prev && prev.isConnected && typeof prev.focus === "function") {
          window.requestAnimationFrame(() => {
            prev.focus({ preventScroll: true });
          });
        }
      }
    };
  }, [open, panelRef, lockScroll, restoreFocus, unlockDelayMs, initialFocus]);

  React.useEffect(() => {
    if (!open || !stack.isTop) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = getFocusableElements(panel);
      if (focusables.length === 0) {
        e.preventDefault();
        panel.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || active === first || active === panel || !panel.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !panel.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, stack.isTop, panelRef]);

  return stack;
}
