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

export function computeScrollAnchorMode(metrics: ScrollMetrics): ScrollAnchorMode {
  if (metrics.clientHeight <= 0) return 'pinned';
  const threshold = metrics.thresholdPx ?? DEFAULT_SCROLL_THRESHOLD_PX;
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold
    ? 'pinned'
    : 'detached';
}

export function resolveScrollYieldState(input: ScrollYieldInput): ScrollAnchorMode {
  if (input.clientHeight <= 0 || input.programmatic) return input.currentMode;
  if (input.scrollTop < input.lastScrollTop - UPWARD_YIELD_DELTA_PX) return 'detached';
  return computeScrollAnchorMode({
    scrollTop: input.scrollTop,
    scrollHeight: input.scrollHeight,
    clientHeight: input.clientHeight,
    thresholdPx: input.thresholdPx,
  });
}

export function computeHistoryPrependCompensation(
  prevOffsetTop: number,
  nextOffsetTop: number,
  currentScrollTop: number,
): number {
  const moved = nextOffsetTop - prevOffsetTop;
  return !Number.isFinite(moved) || moved <= 0 ? currentScrollTop : currentScrollTop + moved;
}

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
  const smoothScrollActiveRef = useRef<boolean>(false);
  const smoothSettleTimerRef = useRef<number | null>(null);
  const toggledRowRef = useRef<HTMLElement | null>(null);
  const historyAnchorRef = useRef<{ el: HTMLElement; offsetTop: number } | null>(null);
  const [anchorMode, setAnchorMode] = useState<ScrollAnchorMode>('pinned');
  const [isQuiet, setIsQuiet] = useState<boolean>(true);

  const clearSmoothScrollLock = useCallback(() => {
    smoothScrollActiveRef.current = false;
    programmaticScrollRef.current = false;
    if (smoothSettleTimerRef.current !== null) {
      window.clearTimeout(smoothSettleTimerRef.current);
      smoothSettleTimerRef.current = null;
    }
  }, []);

  const scheduleSmoothSettleFallback = useCallback(
    (delayMs: number) => {
      if (smoothSettleTimerRef.current !== null) {
        window.clearTimeout(smoothSettleTimerRef.current);
      }
      smoothSettleTimerRef.current = window.setTimeout(() => {
        smoothSettleTimerRef.current = null;
        smoothScrollActiveRef.current = false;
        programmaticScrollRef.current = false;
      }, delayMs);
    },
    [],
  );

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

      if (behavior === 'smooth') {
        programmaticScrollRef.current = true;
        smoothScrollActiveRef.current = true;
        lastScrollTopRef.current = el.scrollTop;
        if (typeof el.scrollTo === 'function') {
          el.scrollTo({ top: targetTop, behavior: 'smooth' });
        } else {
          el.scrollTop = targetTop;
        }
        if (shouldDetachForToggledRow) {
          anchorModeRef.current = 'detached';
          setAnchorMode('detached');
        }
        // Keep programmatic lock until arrival, scrollend, user upward scroll, or fallback timeout.
        scheduleSmoothSettleFallback(700);
        return;
      }

      clearSmoothScrollLock();
      programmaticScrollRef.current = true;
      el.scrollTop = targetTop;
      lastScrollTopRef.current = el.scrollTop;

      if (shouldDetachForToggledRow) {
        anchorModeRef.current = 'detached';
        setAnchorMode('detached');
      }

      queueMicrotask(() => {
        if (!smoothScrollActiveRef.current) {
          programmaticScrollRef.current = false;
        }
      });
    },
    [clearSmoothScrollLock, scheduleSmoothSettleFallback, syncQuietClass],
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

  const scrollToBottomIfPinned = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      if (anchorModeRef.current !== 'pinned') return;
      const el = containerRef.current;
      if (!el) return;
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
        if (!smoothScrollActiveRef.current) {
          programmaticScrollRef.current = false;
        }
      });
    }
  }, []);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el || el.clientHeight <= 0) return;
    syncQuietClass(el);

    const currentTop = el.scrollTop;

    if (smoothScrollActiveRef.current) {
      // User actively scrolled upward during smooth scroll -> yield immediately.
      if (currentTop < lastScrollTopRef.current - UPWARD_YIELD_DELTA_PX) {
        clearSmoothScrollLock();
        anchorModeRef.current = 'detached';
        setAnchorMode('detached');
        lastScrollTopRef.current = currentTop;
        return;
      }
      const reachedBottom =
        computeScrollAnchorMode({
          scrollTop: currentTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          thresholdPx,
        }) === 'pinned';
      lastScrollTopRef.current = currentTop;
      if (reachedBottom) {
        clearSmoothScrollLock();
      } else {
        scheduleSmoothSettleFallback(180);
      }
      return;
    }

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
  }, [clearSmoothScrollLock, scheduleSmoothSettleFallback, syncQuietClass, thresholdPx]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onScrollEnd = () => {
      if (smoothScrollActiveRef.current) {
        clearSmoothScrollLock();
      }
    };
    el.addEventListener('scrollend', onScrollEnd);
    return () => {
      el.removeEventListener('scrollend', onScrollEnd);
      clearSmoothScrollLock();
    };
  }, [clearSmoothScrollLock, resetKey]);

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
    scrollToBottomIfPinned,
    pinToBottom,
    captureHistoryAnchor,
    restoreHistoryAnchor,
  };
}
