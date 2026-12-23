"use client";
/* @tone-ui-primitive */

import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection } from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_EXIT_TRANSITION,
  TONE_PAGE_TRAVEL,
  TONE_SPRING_GENTLE,
} from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";

/**
 * Compositor-safe view transition panel with RTL-aware directional slide + opacity cross-fade.
 * Uses `layout="position"` projection and avoids animating CSS `height` per frame.
 */
export function ToneTransitionPanel({
  activeKey,
  direction = 1,
  className = "",
  style,
  children,
}: {
  activeKey: string | number;
  direction?: number;
  className?: string;
  style?: React.CSSProperties;
  children: React.ReactNode;
}) {
  const mode = useToneMotionMode();
  const reduced = mode !== "normal";
  const isRtl = resolveToneLocaleDirection(useToneLocale()) === "rtl";
  const dirSign = isRtl ? -1 : 1;

  const offset = (direction >= 0 ? TONE_PAGE_TRAVEL : -TONE_PAGE_TRAVEL) * dirSign;
  const enterTransition = resolveToneTransition(TONE_SPRING_GENTLE, mode);
  const exitTransition = resolveToneTransition(TONE_EXIT_TRANSITION, mode);

  return (
    <div className={toneCn("relative overflow-x-clip", className)} style={style}>
      <motion.div layout={reduced ? false : "position"} className="flow-root w-full">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={activeKey}
            initial={
              mode === "instant" ? false : reduced ? { opacity: 0 } : { opacity: 0, x: offset }
            }
            animate={{ opacity: 1, x: 0 }}
            exit={
              reduced
                ? { opacity: 0, transition: exitTransition }
                : {
                    opacity: 0,
                    x: -offset * 0.65,
                    transition: exitTransition,
                  }
            }
            transition={enterTransition}
          >
            {children}
          </motion.div>
        </AnimatePresence>
      </motion.div>
    </div>
  );
}

export const TransitionPanel = ToneTransitionPanel;
