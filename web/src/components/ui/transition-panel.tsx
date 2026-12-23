"use client";
/* @tone-ui-primitive */

import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection } from "@/lib/tone-format";
import {
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
  TONE_PAGE_TRAVEL,
  TONE_SPRING_FLUID,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";

export interface ToneTransitionPanelProps {
  activeKey: string | number;
  /** Spatial slide direction (`1` forward, `-1` backward, `0` calm opacity fade without horizontal travel). */
  direction?: number;
  /** Spring curve preset aligned to Tone UI single-source physics (`"snappy"` 240ms default, `"fluid"` 260ms). */
  spring?: "snappy" | "fluid";
  /** `"enter"` (default, zero-LOAF top-aligned immediate swap) or `"presence"` (sequential exit + enter). */
  mode?: "enter" | "presence";
  className?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}

/**
 * Top-aligned, compositor-only view transition panel with RTL-aware directional spring slide + opacity fade.
 * Uses official `snappy` (240ms) / `fluid` (260ms) physics, avoids FLIP/height reflows (LOAF = 0),
 * clears residual transforms on settle, and switches instantaneously under reduced/instant motion.
 */
export function ToneTransitionPanel({
  activeKey,
  direction = 1,
  spring = "snappy",
  mode: transitionMode = "enter",
  className = "",
  style,
  children,
}: ToneTransitionPanelProps) {
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const isRtl = resolveToneLocaleDirection(useToneLocale()) === "rtl";
  const dirSign = isRtl ? -1 : 1;
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const [hasMounted, setHasMounted] = React.useState(false);

  React.useEffect(() => {
    setHasMounted(true);
  }, []);

  if (reduced) {
    return (
      <div
        data-slot="transition-panel"
        className={toneCn("relative min-w-0 overflow-x-clip", className)}
        style={style}
      >
        <div className="flow-root w-full">{children}</div>
      </div>
    );
  }

  const offset =
    direction === 0 ? 0 : (direction > 0 ? TONE_PAGE_TRAVEL : -TONE_PAGE_TRAVEL) * dirSign;
  const springCurve = spring === "fluid" ? TONE_SPRING_FLUID : TONE_SPRING_SNAPPY;
  const enterTransition =
    offset === 0
      ? TONE_ENTER_TRANSITION
      : {
          x: springCurve,
          opacity: TONE_ENTER_TRANSITION,
        };

  const clearResidualTransform = () => {
    if (panelRef.current) {
      panelRef.current.style.transform = "";
    }
  };

  if (transitionMode === "presence") {
    return (
      <div
        data-slot="transition-panel"
        className={toneCn("relative min-w-0 overflow-x-clip", className)}
        style={style}
      >
        <div className="flow-root w-full">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              ref={panelRef}
              key={activeKey}
              initial={offset === 0 ? { opacity: 0 } : { opacity: 0, x: offset }}
              animate={{ opacity: 1, x: 0, transition: enterTransition }}
              exit={
                offset === 0
                  ? { opacity: 0, transition: TONE_EXIT_TRANSITION }
                  : {
                      opacity: 0,
                      x: -Math.round(offset * 0.55),
                      transition: TONE_EXIT_TRANSITION,
                    }
              }
              onAnimationComplete={clearResidualTransform}
              className="min-w-0"
            >
              {children}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
    );
  }

  return (
    <div
      data-slot="transition-panel"
      className={toneCn("relative min-w-0 overflow-x-clip", className)}
      style={style}
    >
      <div className="flow-root w-full">
        <motion.div
          ref={panelRef}
          key={activeKey}
          initial={hasMounted ? (offset === 0 ? { opacity: 0 } : { opacity: 0, x: offset }) : false}
          animate={{ opacity: 1, x: 0 }}
          transition={enterTransition}
          onAnimationComplete={clearResidualTransform}
          className="min-w-0"
        >
          {children}
        </motion.div>
      </div>
    </div>
  );
}

export const TransitionPanel = ToneTransitionPanel;
