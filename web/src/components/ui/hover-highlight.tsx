"use client";
/* @tone-ui-primitive */

import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection } from "@/lib/tone-format";
import { resolveToneTransition, TONE_EXIT_TRANSITION, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";

export interface ToneHoverHighlightItem {
  id: string;
  label: React.ReactNode;
  meta?: React.ReactNode;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  disabled?: boolean;
  className?: string;
}

export interface ToneHoverHighlightProps {
  items: ReadonlyArray<ToneHoverHighlightItem>;
  activeId?: string;
  onSelect?: (id: string) => void;
  orientation?: "vertical" | "horizontal";
  /** Optional ARIA role (`"listbox"` uses `role="option"`, `"tablist"` uses `role="tab"`). */
  role?: "listbox" | "menu" | "group" | "tablist" | "navigation";
  ariaLabel?: string;
  /** Render a gliding accent active rail (vertical left bar or horizontal bottom bar) synced to `activeId`. */
  showActiveIndicator?: boolean;
  itemClassName?: string;
  highlightClassName?: string;
  className?: string;
}

/**
 * Linear / Vercel style shared `layoutId` gliding physical spring highlight across sidebar navs,
 * approval lists, menus, and tab bars (`TONE_SPRING_SNAPPY` 240ms, zero flicker in reduced motion).
 */
export function ToneHoverHighlight({
  items,
  activeId,
  onSelect,
  orientation = "vertical",
  role,
  ariaLabel,
  showActiveIndicator = false,
  itemClassName = "",
  highlightClassName = "",
  className = "",
}: ToneHoverHighlightProps) {
  const groupId = React.useId();
  const locale = useToneLocale();
  const isRtl = resolveToneLocaleDirection(locale) === "rtl";
  const mode = useToneMotionMode();
  const reduced = mode !== "normal";
  const [hoveredId, setHoveredId] = React.useState<string | null>(null);
  const itemRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const glideTransition = resolveToneTransition(TONE_SPRING_SNAPPY, mode);
  const fadeExitTransition = resolveToneTransition(TONE_EXIT_TRANSITION, mode);
  const highlightId = hoveredId ?? activeId ?? null;
  const isListbox = role === "listbox";
  const isTablist = role === "tablist";

  const findNextEnabledIndex = (startIdx: number, delta: 1 | -1): number | null => {
    const len = items.length;
    for (let step = 1; step <= len; step++) {
      const candidate = (startIdx + delta * step + len) % len;
      if (!items[candidate]?.disabled) return candidate;
    }
    return null;
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (items.length === 0) return;
    const nextKey =
      orientation === "horizontal" ? (isRtl ? "ArrowLeft" : "ArrowRight") : "ArrowDown";
    const prevKey = orientation === "horizontal" ? (isRtl ? "ArrowRight" : "ArrowLeft") : "ArrowUp";
    let nextIdx: number | null = null;
    if (e.key === nextKey) nextIdx = findNextEnabledIndex(idx, 1);
    else if (e.key === prevKey) nextIdx = findNextEnabledIndex(idx, -1);
    else if (e.key === "Home") {
      const firstEnabled = items.findIndex((item) => !item.disabled);
      nextIdx = firstEnabled >= 0 ? firstEnabled : null;
    } else if (e.key === "End") {
      for (let i = items.length - 1; i >= 0; i--) {
        if (!items[i]?.disabled) {
          nextIdx = i;
          break;
        }
      }
    }
    if (nextIdx !== null) {
      e.preventDefault();
      itemRefs.current[nextIdx]?.focus();
    }
  };

  return (
    <LayoutGroup id={groupId}>
      <div
        data-slot="hover-highlight"
        data-orientation={orientation}
        role={role}
        aria-label={ariaLabel}
        aria-orientation={orientation}
        onMouseLeave={() => setHoveredId(null)}
        className={toneCn(
          orientation === "horizontal"
            ? "inline-flex items-center gap-0.5"
            : "flex flex-col gap-0.5",
          className,
        )}
      >
        {items.map((item, idx) => {
          const isActive = activeId === item.id;
          const isDisabled = Boolean(item.disabled);
          const showHighlight = !isDisabled && highlightId === item.id;
          const showAnchoredSelected = isActive && hoveredId !== null && hoveredId !== item.id;
          return (
            <button
              key={item.id}
              ref={(el) => {
                itemRefs.current[idx] = el;
              }}
              type="button"
              disabled={isDisabled}
              data-active={isActive ? "true" : undefined}
              data-disabled={isDisabled ? "true" : undefined}
              role={isListbox ? "option" : isTablist ? "tab" : undefined}
              aria-selected={isListbox || isTablist ? isActive : undefined}
              aria-current={!isListbox && !isTablist && isActive ? "true" : undefined}
              onMouseEnter={() => {
                if (!isDisabled) setHoveredId(item.id);
              }}
              onFocus={() => {
                if (!isDisabled) setHoveredId(item.id);
              }}
              onBlur={() => setHoveredId((curr) => (curr === item.id ? null : curr))}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              onClick={() => {
                if (!isDisabled) onSelect?.(item.id);
              }}
              className={toneCn(
                "tone-focus tone-touch-target tone-pressable relative flex items-center justify-between gap-2.5 rounded-[var(--tone-radius-md)] px-2.5 py-1.5 text-start text-[length:var(--tone-text-caption)] transition-colors duration-[var(--tone-dur-micro)]",
                isDisabled
                  ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
                  : "cursor-pointer",
                isActive
                  ? "font-medium text-[var(--tone-ink)]"
                  : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
                showAnchoredSelected && "bg-[var(--tone-bg-selected,var(--tone-bg-hover))]/60",
                itemClassName,
                item.className,
              )}
            >
              <AnimatePresence initial={false}>
                {showHighlight && (
                  <motion.span
                    key="shared-highlight-bg"
                    layoutId={reduced ? undefined : `${groupId}-highlight`}
                    initial={reduced ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: fadeExitTransition }}
                    transition={glideTransition}
                    className={toneCn(
                      "pointer-events-none absolute inset-0 rounded-[var(--tone-radius-md)]",
                      isActive
                        ? "bg-[var(--tone-bg-selected,var(--tone-bg-hover))]"
                        : "bg-[var(--tone-bg-hover)]",
                      highlightClassName,
                    )}
                  />
                )}
              </AnimatePresence>
              {showActiveIndicator && isActive && (
                <motion.span
                  aria-hidden="true"
                  layoutId={reduced ? undefined : `${groupId}-active-indicator`}
                  transition={glideTransition}
                  className={toneCn(
                    "pointer-events-none absolute z-10 rounded-full bg-[var(--tone-accent)]",
                    orientation === "horizontal"
                      ? "inset-x-2.5 bottom-0 h-[2px]"
                      : "inset-y-1.5 start-0.5 w-[2.5px]",
                  )}
                />
              )}
              <span className="relative z-10 flex min-w-0 items-center gap-2">
                {item.icon && (
                  <span
                    className={toneCn(
                      "shrink-0 transition-opacity duration-[var(--tone-dur-micro)]",
                      isActive ? "opacity-100" : "opacity-75",
                    )}
                  >
                    {item.icon}
                  </span>
                )}
                <span className="truncate">{item.label}</span>
              </span>
              {(item.badge || item.meta) && (
                <span className="relative z-10 flex shrink-0 items-center gap-1.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {item.badge}
                  {item.meta}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </LayoutGroup>
  );
}

export const HoverHighlight = ToneHoverHighlight;
