/**
 * Re-exports shared Tone UI `G2`, `MOTION`, and `animateLayout` from `../../ui`
 * alongside Live-Only message/pill entrance motion and 30Hz ambient loops (ZC-02/ZC-04/ZC-14/ZC-31).
 */
import { createMotion, type MotionSpec, reduceMotion, type ViewStyle } from "nsh";
import {
  animateLayout,
  createRestrainedBreathMotion,
  createRestrainedSpinMotion,
  G2,
  MOTION,
  resolveMotionStyle,
} from "../../ui";

export { G2, resolveMotionStyle };
export const AGENT_MOTION = MOTION;
export const animateAgentLayout = animateLayout;
export const COLLAPSIBLE_SPRING = MOTION.collapsibleSpring;

export interface LiveMotionBinding {
  style: ViewStyle;
}

const STATIC_MOTION: LiveMotionBinding = { style: {} };

/**
 * Live-Only entrance motion guard (ZC-14):
 * - When `isLive === false` (history / recycled `<List inverted>` rows) or `reduceMotion()` is enabled,
 *   returns a zero-cost static binding so historical messages NEVER replay entrance animations.
 * - When `isLive === true`, plays a crisp 160ms fade + 6px rise.
 */
export function createMessageEnterMotion(isLive = true): LiveMotionBinding {
  if (!isLive || reduceMotion()) {
    return STATIC_MOTION;
  }
  return createMotion({
    enter: {
      keyframes: {
        opacity: [0, 1],
        translateY: [6, 0],
      },
      duration: 160,
      easing: [0.23, 1, 0.32, 1],
    },
  });
}

/** Floating pill entrance motion (respects `reduceMotion()`). */
export function createFloatingPillMotion(enabled = true): LiveMotionBinding {
  if (!enabled || reduceMotion()) {
    return STATIC_MOTION;
  }
  return createMotion({
    enter: {
      keyframes: {
        opacity: [0, 1],
        translateY: [8, 0],
        scale: [0.96, 1],
      },
      duration: 160,
      easing: [0.22, 1, 0.36, 1],
    },
  });
}

/** One-shot 140ms first-token reveal after TTFT breathing indicator hands off (ZC-02). */
export function createFirstTokenRevealMotion(enabled = true): LiveMotionBinding {
  if (!enabled || reduceMotion()) {
    return STATIC_MOTION;
  }
  return createMotion({
    enter: {
      keyframes: {
        opacity: [0, 1],
      },
      duration: 140,
      easing: [0.22, 1, 0.36, 1],
    },
  });
}

/** 150ms completion check micro-pop for live tool completion transitions (ZC-04). */
export function createCompletionPopMotion(isLive = true): LiveMotionBinding {
  if (!isLive || reduceMotion()) {
    return STATIC_MOTION;
  }
  return createMotion({
    enter: {
      keyframes: {
        scale: [0.82, 1],
        opacity: [0.5, 1],
      },
      duration: 150,
      easing: [0.22, 1, 0.36, 1],
    },
  });
}

/** 30Hz restrained opacity breathing loop for TTFT slot & streaming pill indicator (ZC-02/ZC-31). */
export function createTtftBreathSpec(duration = 1400): MotionSpec {
  return createRestrainedBreathMotion(duration);
}

/** 30Hz restrained rotation loop for active tool spinners (ZC-04/ZC-31). */
export function createToolSpinSpec(duration = 900): MotionSpec {
  return createRestrainedSpinMotion(duration);
}

/** 850ms restrained caret pulse spec for active streaming tail (ZC-02). */
export function createStreamingCaretSpec(): MotionSpec {
  return {
    keyframes: { opacity: [0.25, 1, 0.25] },
    duration: 850,
    easing: "easeInOut",
    iterations: "infinite",
    frameRate: 30,
  };
}
