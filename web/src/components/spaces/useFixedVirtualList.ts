import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface VirtualRangeInput {
  totalCount: number;
  rowHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
}

export interface VirtualRangeResult {
  startIndex: number;
  endIndex: number;
  offsetTop: number;
  totalHeight: number;
}

/**
 * Pure fixed-height virtual window math. Zero external deps, safe for 10,000+ rows.
 */
export function computeVirtualRange({
  totalCount,
  rowHeight,
  scrollTop,
  viewportHeight,
  overscan = 8,
}: VirtualRangeInput): VirtualRangeResult {
  const safeCount = Math.max(0, Math.trunc(totalCount));
  const safeRowHeight = Math.max(1, rowHeight);
  const totalHeight = safeCount * safeRowHeight;

  if (safeCount === 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      offsetTop: 0,
      totalHeight: 0,
    };
  }

  const safeOverscan = Math.max(0, Math.trunc(overscan));
  const clampedScrollTop = Math.max(0, Math.min(scrollTop, Math.max(0, totalHeight - 1)));
  const safeViewport = Math.max(safeRowHeight, viewportHeight);

  const visibleStart = Math.floor(clampedScrollTop / safeRowHeight);
  const visibleEnd = Math.ceil((clampedScrollTop + safeViewport) / safeRowHeight);

  const startIndex = Math.max(0, visibleStart - safeOverscan);
  const endIndex = Math.min(safeCount, visibleEnd + safeOverscan);

  return {
    startIndex,
    endIndex,
    offsetTop: startIndex * safeRowHeight,
    totalHeight,
  };
}

export interface UseFixedVirtualListOptions {
  totalCount: number;
  rowHeight?: number;
  overscan?: number;
  containerRef: RefObject<HTMLElement | null>;
}

export interface UseFixedVirtualListResult extends VirtualRangeResult {
  scrollToIndex: (index: number, align?: "nearest" | "center" | "start") => void;
}

export function useFixedVirtualList({
  totalCount,
  rowHeight = 32,
  overscan = 8,
  containerRef,
}: UseFixedVirtualListOptions): UseFixedVirtualListResult {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const syncMetrics = () => {
      setViewportHeight((prev) => (el.clientHeight > 0 ? el.clientHeight : prev));
      setScrollTop(el.scrollTop);
    };

    syncMetrics();

    const onScroll = () => {
      if (rafRef.current !== null) return;
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        if (containerRef.current) {
          setScrollTop(containerRef.current.scrollTop);
        }
      });
    };

    el.addEventListener("scroll", onScroll, { passive: true });

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        if (containerRef.current && containerRef.current.clientHeight > 0) {
          setViewportHeight(containerRef.current.clientHeight);
        }
      });
      observer.observe(el);
    }

    return () => {
      el.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [containerRef]);

  const range = useMemo(
    () =>
      computeVirtualRange({
        totalCount,
        rowHeight,
        scrollTop,
        viewportHeight,
        overscan,
      }),
    [overscan, rowHeight, scrollTop, totalCount, viewportHeight],
  );

  const scrollToIndex = useCallback(
    (index: number, align: "nearest" | "center" | "start" = "nearest") => {
      const el = containerRef.current;
      if (!el || totalCount <= 0) return;
      const clamped = Math.max(0, Math.min(totalCount - 1, index));
      const itemTop = clamped * rowHeight;
      const itemBottom = itemTop + rowHeight;
      const viewTop = el.scrollTop;
      const viewHeight = el.clientHeight || viewportHeight;
      const viewBottom = viewTop + viewHeight;

      let nextTop = viewTop;
      if (align === "start") {
        nextTop = itemTop;
      } else if (align === "center") {
        nextTop = Math.max(0, itemTop - Math.max(0, (viewHeight - rowHeight) / 2));
      } else {
        if (itemTop < viewTop) {
          nextTop = itemTop;
        } else if (itemBottom > viewBottom) {
          nextTop = Math.max(0, itemBottom - viewHeight);
        }
      }

      if (nextTop !== viewTop) {
        el.scrollTop = nextTop;
        setScrollTop(nextTop);
      }
    },
    [containerRef, rowHeight, totalCount, viewportHeight],
  );

  return {
    ...range,
    scrollToIndex,
  };
}
