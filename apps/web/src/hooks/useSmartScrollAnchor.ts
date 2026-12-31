import { useCallback, useEffect, useRef, useState } from 'react';

export interface ScrollMetrics {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly thresholdPx?: number;
}

export type ScrollAnchorMode = 'pinned' | 'detached';

/**
 * Pure scroll-bottom distance calculation.
 * Returns 'pinned' when the viewport is within thresholdPx of the bottom.
 */
export function computeScrollAnchorMode(metrics: ScrollMetrics): ScrollAnchorMode {
  const threshold = metrics.thresholdPx ?? 56;
  const distance = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return distance <= threshold ? 'pinned' : 'detached';
}

export interface SmartScrollAnchorOptions {
  readonly resetKey: string | null;
  readonly contentSignature: string | number;
  readonly thresholdPx?: number;
}

/**
 * Tracks user scroll-up intent cleanly so streaming updates never hijack
 * a user who scrolled up to read earlier messages, while showing a floating
 * "Jump to latest" pill whenever detached.
 */
export function useSmartScrollAnchor({
  resetKey,
  contentSignature,
  thresholdPx = 56,
}: SmartScrollAnchorOptions) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const anchorModeRef = useRef<ScrollAnchorMode>('pinned');
  const lastScrollTopRef = useRef<number>(0);
  const programmaticScrollRef = useRef<boolean>(false);
  const [anchorMode, setAnchorMode] = useState<ScrollAnchorMode>('pinned');

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = containerRef.current;
    if (!el) return;
    anchorModeRef.current = 'pinned';
    setAnchorMode('pinned');
    programmaticScrollRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior });
    lastScrollTopRef.current = el.scrollHeight;
    requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
    });
  }, []);

  const pinToBottom = useCallback(() => {
    anchorModeRef.current = 'pinned';
    setAnchorMode('pinned');
  }, []);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const currentTop = el.scrollTop;
    const mode = computeScrollAnchorMode({
      scrollTop: currentTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      thresholdPx,
    });

    // Explicit upward scroll immediately detaches so streaming won't snap back.
    if (!programmaticScrollRef.current && currentTop < lastScrollTopRef.current - 4 && mode === 'detached') {
      anchorModeRef.current = 'detached';
      setAnchorMode('detached');
    } else if (mode !== anchorModeRef.current) {
      anchorModeRef.current = mode;
      setAnchorMode(mode);
    }
    lastScrollTopRef.current = currentTop;
  }, [thresholdPx]);

  useEffect(() => {
    anchorModeRef.current = 'pinned';
    setAnchorMode('pinned');
    const raf = requestAnimationFrame(() => scrollToBottom('auto'));
    return () => cancelAnimationFrame(raf);
  }, [resetKey, scrollToBottom]);

  useEffect(() => {
    if (anchorModeRef.current !== 'pinned') return;
    const raf = requestAnimationFrame(() => scrollToBottom('auto'));
    return () => cancelAnimationFrame(raf);
  }, [contentSignature, scrollToBottom]);

  return {
    containerRef,
    isPinned: anchorMode === 'pinned',
    showScrollBottom: anchorMode === 'detached',
    handleScroll,
    scrollToBottom,
    pinToBottom,
  };
}
