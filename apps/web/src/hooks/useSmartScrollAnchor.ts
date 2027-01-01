import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export const DEFAULT_SCROLL_THRESHOLD_PX = 12;
export const UPWARD_YIELD_DELTA_PX = 1;

export interface ScrollMetrics {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly thresholdPx?: number;
}

export type ScrollAnchorMode = 'pinned' | 'detached';

export interface ScrollYieldInput {
  readonly currentMode: ScrollAnchorMode;
  readonly lastScrollTop: number;
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly programmatic: boolean;
  readonly thresholdPx?: number;
}

/**
 * Pure scroll-bottom distance calculation.
 * Returns 'pinned' when the viewport is within thresholdPx (default 12px) of the bottom.
 */
export function computeScrollAnchorMode(metrics: ScrollMetrics): ScrollAnchorMode {
  if (metrics.clientHeight <= 0) return 'pinned';
  const threshold = metrics.thresholdPx ?? DEFAULT_SCROLL_THRESHOLD_PX;
  const distance = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return distance <= threshold ? 'pinned' : 'detached';
}

/**
 * Single-ownership scroll transition:
 * - Any user upward scroll > 1px immediately yields follow ownership.
 * - Programmatic scrolls never cause spurious detachment.
 * - Reaching within thresholdPx (12px) of the bottom re-pins follow ownership.
 */
export function resolveScrollYieldState(input: ScrollYieldInput): ScrollAnchorMode {
  if (input.clientHeight <= 0) return input.currentMode;
  if (input.programmatic) return input.currentMode;

  if (input.scrollTop < input.lastScrollTop - UPWARD_YIELD_DELTA_PX) {
    return 'detached';
  }

  return computeScrollAnchorMode({
    scrollTop: input.scrollTop,
    scrollHeight: input.scrollHeight,
    clientHeight: input.clientHeight,
    thresholdPx: input.thresholdPx,
  });
}

/**
 * Computes compensated scrollTop after prepending earlier history rows at the top.
 */
export function computeHistoryPrependCompensation(
  prevOffsetTop: number,
  nextOffsetTop: number,
  currentScrollTop: number,
): number {
  const moved = nextOffsetTop - prevOffsetTop;
  if (!Number.isFinite(moved) || moved <= 0) return currentScrollTop;
  return currentScrollTop + moved;
}

/**
 * Computes the maximum scrollTop allowed when an expanded `[data-toggles-row]` block
 * grows at the bottom so its top edge never scrolls above the viewport top inset.
 */
export function computeToggledRowMaxScrollTop(
  rowTopRelativeToScrollContent: number,
  topInsetPx = 8,
): number {
  return Math.max(0, rowTopRelativeToScrollContent - topInsetPx);
}

export interface SmartScrollAnchorOptions {
  readonly resetKey: string | null;
  readonly contentSignature: string | number;
  readonly thresholdPx?: number;
  readonly historyAnchorCount?: number;
}

/**
 * Single-ownership scroll controller for streaming chat lists:
 * - 12px bottom-pin threshold + >1px upward scroll immediate yield
 * - ResizeObserver same-frame follow (no rAF 1-frame jitter)
 * - Short-chat `.is-quiet` state (no overflow -> zero layout jump)
 * - Top history prepend `offsetTop` compensation
 * - `[data-toggles-row]` expanded tall block top-edge protection
 */
export function useSmartScrollAnchor({
  resetKey,
  contentSignature,
  thresholdPx = DEFAULT_SCROLL_THRESHOLD_PX,
  historyAnchorCount,
}: SmartScrollAnchorOptions) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const anchorModeRef = useRef<ScrollAnchorMode>('pinned');
  const lastScrollTopRef = useRef<number>(0);
  const programmaticScrollRef = useRef<boolean>(false);
  const toggledRowRef = useRef<HTMLElement | null>(null);
  const historyAnchorRef = useRef<{ el: HTMLElement; offsetTop: number } | null>(null);
  const [anchorMode, setAnchorMode] = useState<ScrollAnchorMode>('pinned');
  const [isQuiet, setIsQuiet] = useState<boolean>(true);

  const syncQuietClass = useCallback((el: HTMLElement) => {
    const quiet = el.clientHeight <= 0 || el.scrollHeight <= el.clientHeight + 1;
    el.classList.toggle('is-quiet', quiet);
    setIsQuiet((prev) => (prev === quiet ? prev : quiet));
  }, []);

  const applyPinnedScrollSync = useCallback(
    (el: HTMLElement, behavior: ScrollBehavior = 'auto') => {
      if (el.clientHeight <= 0) return;
      syncQuietClass(el);

      const desiredTop = Math.max(0, el.scrollHeight - el.clientHeight);
      let targetTop = desiredTop;
      let shouldDetachForToggledRow = false;

      const toggledRow = toggledRowRef.current;
      if (toggledRow && el.contains(toggledRow)) {
        const containerRect = el.getBoundingClientRect();
        const rowRect = toggledRow.getBoundingClientRect();
        const rowTopInContent = rowRect.top - containerRect.top + el.scrollTop;
        const maxTop = computeToggledRowMaxScrollTop(rowTopInContent, 8);
        if (desiredTop > maxTop) {
          targetTop = maxTop;
          shouldDetachForToggledRow = true;
        }
      }

      programmaticScrollRef.current = true;
      if (behavior === 'auto') {
        el.scrollTop = targetTop;
      } else {
        el.scrollTo({ top: targetTop, behavior });
      }
      lastScrollTopRef.current = targetTop;

      if (shouldDetachForToggledRow) {
        anchorModeRef.current = 'detached';
        setAnchorMode('detached');
      }

      queueMicrotask(() => {
        programmaticScrollRef.current = false;
      });
    },
    [syncQuietClass],
  );

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      const el = containerRef.current;
      if (!el) return;
      toggledRowRef.current = null;
      anchorModeRef.current = 'pinned';
      setAnchorMode('pinned');
      applyPinnedScrollSync(el, behavior);
    },
    [applyPinnedScrollSync],
  );

  const pinToBottom = useCallback(() => {
    anchorModeRef.current = 'pinned';
    setAnchorMode('pinned');
  }, []);

  const captureHistoryAnchor = useCallback(() => {
    const el = containerRef.current;
    if (!el || el.clientHeight <= 0) return;
    const contentRoot = el.firstElementChild ?? el;
    const firstVisible = contentRoot.querySelector<HTMLElement>(
      '[data-history-row], .chat-turn-group',
    );
    if (firstVisible) {
      historyAnchorRef.current = {
        el: firstVisible,
        offsetTop: firstVisible.offsetTop,
      };
    }
  }, []);

  const restoreHistoryAnchor = useCallback(() => {
    const el = containerRef.current;
    const anchor = historyAnchorRef.current;
    historyAnchorRef.current = null;
    if (!el || !anchor || !el.contains(anchor.el)) return;
    const compensated = computeHistoryPrependCompensation(
      anchor.offsetTop,
      anchor.el.offsetTop,
      el.scrollTop,
    );
    if (compensated !== el.scrollTop) {
      programmaticScrollRef.current = true;
      el.scrollTop = compensated;
      lastScrollTopRef.current = compensated;
      queueMicrotask(() => {
        programmaticScrollRef.current = false;
      });
    }
  }, []);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el || el.clientHeight <= 0) return;
    syncQuietClass(el);

    const currentTop = el.scrollTop;
    const nextMode = resolveScrollYieldState({
      currentMode: anchorModeRef.current,
      lastScrollTop: lastScrollTopRef.current,
      scrollTop: currentTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      programmatic: programmaticScrollRef.current,
      thresholdPx,
    });

    if (nextMode !== anchorModeRef.current) {
      anchorModeRef.current = nextMode;
      setAnchorMode(nextMode);
    }
    lastScrollTopRef.current = currentTop;
  }, [syncQuietClass, thresholdPx]);

  // Track clicks on `[data-toggles-row]` expandable blocks while pinned.
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const handleClick = (event: MouseEvent) => {
      if (anchorModeRef.current !== 'pinned') return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const row = target.closest<HTMLElement>('[data-toggles-row]');
      if (!row || !el.contains(row)) return;
      toggledRowRef.current = row;

      const clearIfSame = () => {
        if (toggledRowRef.current === row) {
          toggledRowRef.current = null;
        }
      };
      const anims =
        typeof row.getAnimations === 'function'
          ? row.getAnimations({ subtree: true })
          : [];
      if (anims.length > 0) {
        void Promise.allSettled(anims.map((a) => a.finished)).then(clearIfSame);
      } else {
        window.setTimeout(clearIfSame, 360);
      }
    };

    el.addEventListener('click', handleClick, true);
    return () => el.removeEventListener('click', handleClick, true);
  }, [resetKey]);

  // ResizeObserver same-frame follow for both scroll container & content wrapper.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;

    const handleResize = () => {
      syncQuietClass(el);
      if (anchorModeRef.current === 'pinned') {
        applyPinnedScrollSync(el, 'auto');
      }
    };

    const observer = new ResizeObserver(handleResize);
    observer.observe(el);
    if (el.firstElementChild instanceof Element) {
      observer.observe(el.firstElementChild);
    }
    syncQuietClass(el);

    return () => observer.disconnect();
  }, [applyPinnedScrollSync, resetKey, syncQuietClass]);

  // Reset to pinned on conversation switch.
  useLayoutEffect(() => {
    toggledRowRef.current = null;
    historyAnchorRef.current = null;
    anchorModeRef.current = 'pinned';
    setAnchorMode('pinned');
    const el = containerRef.current;
    if (!el) return;
    syncQuietClass(el);
    if (el.scrollHeight > el.clientHeight + 1) {
      applyPinnedScrollSync(el, 'auto');
    }
  }, [applyPinnedScrollSync, resetKey, syncQuietClass]);

  // Restore top history offsetTop anchor if caller captured one before prepending.
  useLayoutEffect(() => {
    if (historyAnchorRef.current) {
      restoreHistoryAnchor();
    }
  }, [historyAnchorCount, restoreHistoryAnchor]);

  // Follow content changes synchronously in layout effect ONLY when pinned.
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    syncQuietClass(el);
    if (anchorModeRef.current !== 'pinned') return;
    applyPinnedScrollSync(el, 'auto');
  }, [applyPinnedScrollSync, contentSignature, syncQuietClass]);

  return {
    containerRef,
    isPinned: anchorMode === 'pinned',
    isQuiet,
    showScrollBottom: anchorMode === 'detached' && !isQuiet,
    handleScroll,
    scrollToBottom,
    pinToBottom,
    captureHistoryAnchor,
    restoreHistoryAnchor,
  };
}
