"use client";
/* @tone-ui-primitive */

import { AnimatePresence, LayoutGroup, motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection } from "@/lib/tone-format";
import { resolveToneTransition, TONE_EXIT_TRANSITION, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";

/**
 * Linear / Vercel style shared layoutId gliding hover background across lists, menus & navs.
 */
export function ToneHoverHighlight({
  items,
  activeId,
  onSelect,
  orientation = "vertical",
  role,
  ariaLabel,
  className = "",
}: {
  items: ReadonlyArray<{
    id: string;
    label: React.ReactNode;
    meta?: React.ReactNode;
    icon?: React.ReactNode;
  }>;
  activeId?: string;
  onSelect?: (id: string) => void;
  orientation?: "vertical" | "horizontal";
  /** Optional ARIA role (`"listbox"` switches items to `role="option"` with `aria-selected`). */
  role?: "listbox" | "menu" | "group";
  ariaLabel?: string;
  className?: string;
}) {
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

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (items.length === 0) return;
    const nextKey =
      orientation === "horizontal" ? (isRtl ? "ArrowLeft" : "ArrowRight") : "ArrowDown";
    const prevKey = orientation === "horizontal" ? (isRtl ? "ArrowRight" : "ArrowLeft") : "ArrowUp";
    let nextIdx: number | null = null;
    if (e.key === nextKey) nextIdx = (idx + 1) % items.length;
    else if (e.key === prevKey) nextIdx = (idx - 1 + items.length) % items.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = items.length - 1;
    if (nextIdx !== null) {
      e.preventDefault();
      itemRefs.current[nextIdx]?.focus();
    }
  };

  return (
    <LayoutGroup id={groupId}>
      <div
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
          const showHighlight = highlightId === item.id;
          return (
            <button
              key={item.id}
              ref={(el) => {
                itemRefs.current[idx] = el;
              }}
              type="button"
              role={isListbox ? "option" : undefined}
              aria-selected={isListbox ? isActive : undefined}
              aria-current={!isListbox && isActive ? "true" : undefined}
              onMouseEnter={() => setHoveredId(item.id)}
              onFocus={() => setHoveredId(item.id)}
              onBlur={() => setHoveredId((curr) => (curr === item.id ? null : curr))}
              onKeyDown={(e) => handleKeyDown(e, idx)}
              onClick={() => onSelect?.(item.id)}
              className={toneCn(
                "tone-focus tone-touch-target relative flex cursor-pointer items-center justify-between gap-2.5 rounded-[var(--tone-radius-md)] px-2.5 py-1.5 text-start text-[length:var(--tone-text-caption)] transition-colors duration-[var(--tone-dur-micro)]",
                isActive
                  ? "font-medium text-[var(--tone-ink)]"
                  : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]",
              )}
            >
              <AnimatePresence initial={false}>
                {showHighlight && (
                  <motion.span
                    key="shared-highlight-bg"
                    layoutId={reduced ? undefined : `${groupId}-highlight`}
                    initial={mode === "instant" ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0, transition: fadeExitTransition }}
                    transition={glideTransition}
                    className={toneCn(
                      "pointer-events-none absolute inset-0 rounded-[var(--tone-radius-md)]",
                      isActive
                        ? "bg-[var(--tone-bg-selected,var(--tone-bg-hover))]"
                        : "bg-[var(--tone-bg-hover)]",
                    )}
                  />
                )}
              </AnimatePresence>
              <span className="relative z-10 flex min-w-0 items-center gap-2">
                {item.icon && <span className="shrink-0 opacity-75">{item.icon}</span>}
                <span className="truncate">{item.label}</span>
              </span>
              {item.meta && (
                <span className="relative z-10 shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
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
