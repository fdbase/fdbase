"use client";
/* @tone-ui-primitive */

import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import {
  resolveToneTransition,
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import { useToneMotionMode } from "@/lib/tone-runtime";

/** Restrained stagger envelope: 28ms default step (clamped to <= 36ms) and total wave <= 120ms so entrance stays <= 240ms. */
export const TONE_ANIMATED_LIST_DEFAULTS = {
  staggerMs: 28,
  minStaggerMs: 24,
  maxStaggerMs: 36,
  maxTotalMs: 120,
  hardMaxTotalMs: 140,
} as const;

/**
 * Computes a bounded stagger delay in seconds for list/card entrance choreography.
 * Clamps `staggerMs` to `<= 36ms` and total stagger wave to `<= 140ms` so total choreography
 * never delays user interaction.
 */
export function resolveToneStaggerDelay(
  index: number,
  staggerMs: number = TONE_ANIMATED_LIST_DEFAULTS.staggerMs,
  maxTotalMs: number = TONE_ANIMATED_LIST_DEFAULTS.maxTotalMs,
): number {
  if (!Number.isFinite(index) || index <= 0) return 0;
  const clampedStepMs = Math.min(
    TONE_ANIMATED_LIST_DEFAULTS.maxStaggerMs,
    Math.max(0, Number.isFinite(staggerMs) ? staggerMs : TONE_ANIMATED_LIST_DEFAULTS.staggerMs),
  );
  const clampedCapMs = Math.min(
    TONE_ANIMATED_LIST_DEFAULTS.hardMaxTotalMs,
    Math.max(0, Number.isFinite(maxTotalMs) ? maxTotalMs : TONE_ANIMATED_LIST_DEFAULTS.maxTotalMs),
  );
  if (clampedStepMs <= 0 || clampedCapMs <= 0) return 0;
  const delayMs = Math.min(index * clampedStepMs, clampedCapMs);
  return Math.round((delayMs / 1000) * 10000) / 10000;
}

interface ToneAnimatedListContextValue {
  staggerMs: number;
  maxTotalMs: number;
  disableLayout: boolean;
}

const ToneAnimatedListContext = React.createContext<ToneAnimatedListContextValue>({
  staggerMs: TONE_ANIMATED_LIST_DEFAULTS.staggerMs,
  maxTotalMs: TONE_ANIMATED_LIST_DEFAULTS.maxTotalMs,
  disableLayout: false,
});

export interface ToneAnimatedListProps {
  className?: string;
  /** Per-item stagger step in milliseconds (default `28`, clamped to `<= 36`). */
  staggerMs?: number;
  /** Maximum cumulative stagger delay in milliseconds (default `120`, clamped to `<= 140`). */
  maxTotalMs?: number;
  /** Animate staggered entrance on initial mount (default `true`; suppressed under reduced/instant motion). */
  animateOnMount?: boolean;
  /** Disable `layout="position"` projection for static entrance-only card grids (zero FLIP cost). */
  disableLayout?: boolean;
  children: React.ReactNode;
}

/**
 * Compositor-safe spring list container with restrained stagger choreography (`<= 36ms` step,
 * total settle `<= 240ms`) and seamless sibling glide on item enter/exit.
 */
export function ToneAnimatedList({
  className = "",
  staggerMs = TONE_ANIMATED_LIST_DEFAULTS.staggerMs,
  maxTotalMs = TONE_ANIMATED_LIST_DEFAULTS.maxTotalMs,
  animateOnMount = true,
  disableLayout = false,
  children,
}: ToneAnimatedListProps) {
  const mode = useToneMotionMode();
  const reduced = mode !== "normal";
  const ctxValue = React.useMemo(
    () => ({ staggerMs, maxTotalMs, disableLayout }),
    [staggerMs, maxTotalMs, disableLayout],
  );

  return (
    <ToneAnimatedListContext.Provider value={ctxValue}>
      <div data-slot="animated-list" className={className}>
        <AnimatePresence
          mode={disableLayout || reduced ? "sync" : "popLayout"}
          initial={!reduced && animateOnMount}
        >
          {children}
        </AnimatePresence>
      </div>
    </ToneAnimatedListContext.Provider>
  );
}

export interface ToneAnimatedItemProps {
  children: React.ReactNode;
  className?: string;
  layoutId?: string;
  /** Optional bounded stagger index for entrance choreography (clamped to `<= 36ms/item`, total `<= 120ms`). */
  staggerIndex?: number;
  /** Optional per-item stagger step override in ms (clamped to `<= 36`). */
  staggerMs?: number;
  /** Optional cap override in ms (clamped to `<= 140`). */
  maxTotalMs?: number;
  /** Disable `layout="position"` projection on this item. */
  disableLayout?: boolean;
}

export const ToneAnimatedItem = React.forwardRef<HTMLDivElement, ToneAnimatedItemProps>(
  function ToneAnimatedItem(
    { children, className = "", layoutId, staggerIndex, staggerMs, maxTotalMs, disableLayout },
    ref,
  ) {
    const mode = useToneMotionMode();
    const reduced = mode !== "normal";
    const ctx = React.useContext(ToneAnimatedListContext);
    const effectiveDisableLayout = disableLayout ?? ctx.disableLayout;
    const delay =
      staggerIndex !== undefined && staggerIndex > 0 && !reduced
        ? resolveToneStaggerDelay(
            staggerIndex,
            staggerMs ?? ctx.staggerMs,
            maxTotalMs ?? ctx.maxTotalMs,
          )
        : 0;
    const exitTransition = resolveToneTransition(TONE_EXIT_TRANSITION, mode);
    const enterTransition = reduced
      ? resolveToneTransition(TONE_ENTER_TRANSITION, mode)
      : {
          y: delay > 0 ? { ...TONE_SPRING_SNAPPY, delay } : TONE_SPRING_SNAPPY,
          opacity: delay > 0 ? { ...TONE_ENTER_TRANSITION, delay } : TONE_ENTER_TRANSITION,
          layout: TONE_SPRING_SNAPPY,
        };

    return (
      <motion.div
        ref={ref}
        data-slot="animated-item"
        layout={reduced || effectiveDisableLayout ? false : "position"}
        layoutId={reduced ? undefined : layoutId}
        initial={reduced ? false : { opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        exit={
          reduced
            ? { opacity: 0, transition: exitTransition }
            : {
                opacity: 0,
                y: -4,
                transition: exitTransition,
              }
        }
        transition={enterTransition}
        className={className}
      >
        {children}
      </motion.div>
    );
  },
);

ToneAnimatedItem.displayName = "ToneAnimatedItem";

export const AnimatedList = ToneAnimatedList;
export const AnimatedItem = ToneAnimatedItem;
