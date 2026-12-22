"use client";
/* @tone-ui-primitive */

import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { resolveToneTransition, TONE_EXIT_TRANSITION, TONE_SPRING_GENTLE } from "@/lib/tone-motion";
import { useToneMotionMode } from "@/lib/tone-runtime";

/**
 * popLayout spring list container: siblings glide seamlessly into place when items enter or exit.
 */
export function ToneAnimatedList({
  className = "",
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={className}>
      <AnimatePresence mode="popLayout" initial={false}>
        {children}
      </AnimatePresence>
    </div>
  );
}

export const ToneAnimatedItem = React.forwardRef<
  HTMLDivElement,
  {
    children: React.ReactNode;
    className?: string;
    layoutId?: string;
  }
>(function ToneAnimatedItem({ children, className = "", layoutId }, ref) {
  const mode = useToneMotionMode();
  const reduced = mode !== "normal";
  const exitTransition = resolveToneTransition(TONE_EXIT_TRANSITION, mode);
  const enterTransition = resolveToneTransition(TONE_SPRING_GENTLE, mode);

  return (
    <motion.div
      ref={ref}
      layout={!reduced}
      layoutId={layoutId}
      initial={
        mode === "instant" ? false : reduced ? { opacity: 0 } : { opacity: 0, scale: 0.98, y: 6 }
      }
      animate={reduced ? { opacity: 1 } : { opacity: 1, scale: 1, y: 0 }}
      exit={
        reduced
          ? { opacity: 0, transition: exitTransition }
          : {
              opacity: 0,
              scale: 0.98,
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
});

ToneAnimatedItem.displayName = "ToneAnimatedItem";

export const AnimatedList = ToneAnimatedList;
export const AnimatedItem = ToneAnimatedItem;
