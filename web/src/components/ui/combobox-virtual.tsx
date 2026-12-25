"use client";
/* @tone-ui-primitive */

import { Combobox as BaseCombobox } from "@base-ui/react/combobox";
import { Check } from "lucide-react";
import * as React from "react";
import { ToneCheckboxIndicator } from "@/components/ui/checkbox";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneCn } from "@/lib/tone-cn";
import type { ToneComboboxOption } from "./combobox";

interface ToneVirtualItem {
  index: number;
  start: number;
  size: number;
}

export function useToneSimpleVirtualizer(options: {
  count: number;
  getScrollElement: () => HTMLElement | null;
  estimateSize: (index: number) => number;
  measureElement?: (el: HTMLElement) => number;
  overscan?: number;
}) {
  const { count, getScrollElement, estimateSize, overscan = 8 } = options;
  const [scrollState, setScrollState] = React.useState({ scrollTop: 0, viewportHeight: 320 });

  React.useEffect(() => {
    const el = getScrollElement();
    if (!el) return;
    const sync = () => {
      setScrollState((prev) => {
        const nextTop = el.scrollTop;
        const nextHeight = el.clientHeight || 320;
        if (prev.scrollTop === nextTop && prev.viewportHeight === nextHeight) return prev;
        return { scrollTop: nextTop, viewportHeight: nextHeight };
      });
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", sync);
      ro?.disconnect();
    };
  }, [getScrollElement, count]);

  const layout = React.useMemo(() => {
    const offsets: number[] = [];
    const sizes: number[] = [];
    let total = 0;
    for (let i = 0; i < count; i += 1) {
      offsets.push(total);
      const sz = estimateSize(i);
      sizes.push(sz);
      total += sz;
    }
    return { offsets, sizes, total };
  }, [count, estimateSize]);

  const virtualItems = React.useMemo<ToneVirtualItem[]>(() => {
    if (count === 0) return [];
    const { offsets, sizes } = layout;
    const viewTop = scrollState.scrollTop;
    const viewBottom = viewTop + scrollState.viewportHeight;
    let startIdx = 0;
    while (startIdx < count && offsets[startIdx]! + sizes[startIdx]! < viewTop) {
      startIdx += 1;
    }
    let endIdx = startIdx;
    while (endIdx < count && offsets[endIdx]! <= viewBottom) {
      endIdx += 1;
    }
    const from = Math.max(0, startIdx - overscan);
    const to = Math.min(count - 1, endIdx + overscan);
    const items: ToneVirtualItem[] = [];
    for (let i = from; i <= to; i += 1) {
      items.push({ index: i, start: offsets[i]!, size: sizes[i]! });
    }
    return items;
  }, [count, layout, overscan, scrollState.scrollTop, scrollState.viewportHeight]);

  const scrollToIndex = React.useCallback(
    (index: number, _opts?: { align?: "auto" | "start" | "center" | "end" }) => {
      const el = getScrollElement();
      if (!el || index < 0 || index >= count) return;
      const top = layout.offsets[index] ?? 0;
      const size = layout.sizes[index] ?? 32;
      if (top < el.scrollTop) {
        el.scrollTop = top;
      } else if (top + size > el.scrollTop + el.clientHeight) {
        el.scrollTop = Math.max(0, top + size - el.clientHeight);
      }
    },
    [count, getScrollElement, layout],
  );

  return React.useMemo(
    () => ({
      getTotalSize: () => layout.total,
      getVirtualItems: () => virtualItems,
      scrollToIndex,
      measureElement: (_el: HTMLElement | null) => {},
    }),
    [layout.total, scrollToIndex, virtualItems],
  );
}

export function VirtualizedComboboxItems({
  items,
  selectedValues,
  multiple,
}: {
  items: ReadonlyArray<ToneComboboxOption>;
  selectedValues: ReadonlyArray<string>;
  multiple: boolean;
}) {
  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const getScrollElement = React.useCallback(() => scrollRef.current, []);
  const estimateSize = React.useCallback((i: number) => (items[i]?.description ? 48 : 34), [items]);
  const virtualizer = useToneSimpleVirtualizer({
    count: items.length,
    getScrollElement,
    estimateSize,
    overscan: 8,
  });

  return (
    <div ref={scrollRef} className="tone-scrollbar max-h-56 overflow-y-auto p-1">
      <div
        style={{
          height: `${virtualizer.getTotalSize()}px`,
          position: "relative",
          width: "100%",
        }}
      >
        {virtualizer.getVirtualItems().map((vRow) => {
          const opt = items[vRow.index]!;
          const active = selectedValues.includes(opt.value);
          return (
            <div
              key={opt.value}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${vRow.start}px)`,
              }}
            >
              <BaseCombobox.Item
                value={opt.value}
                disabled={opt.disabled}
                className={toneCn(
                  "tone-focus flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2 py-1.5 text-start text-[length:var(--tone-text-caption)] text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] data-[highlighted]:bg-[var(--tone-bg-hover)]",
                  active && !multiple && "font-medium",
                  opt.disabled
                    ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                    : "cursor-pointer",
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {multiple && <ToneCheckboxIndicator checked={active} />}
                  {opt.icon}
                  <span className="min-w-0">
                    <span className="block truncate">{opt.label}</span>
                    {opt.description && (
                      <span className="block truncate text-[length:var(--tone-text-sm)] font-normal text-[var(--tone-ink-muted)]">
                        {opt.description}
                      </span>
                    )}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {opt.count !== undefined && (
                    <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                      {opt.count}
                    </span>
                  )}
                  {!multiple && active && (
                    <Check
                      size={14}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      className="shrink-0 text-[var(--tone-ink)]"
                    />
                  )}
                </span>
              </BaseCombobox.Item>
            </div>
          );
        })}
      </div>
    </div>
  );
}
