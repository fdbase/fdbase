/**
 * Shared NSH v0.12 Motion & Apple G² Continuous Curvature System — Tone UI P1-09 & ZC-31.
 * - `G2` activates native macOS `CALayer.cornerCurve = .continuous` via `borderCurve: "continuous"`.
 * - Multi-property transitions ALWAYS use explicit `transitionProperty` lists (never `transition-all`),
 *   avoiding NSH's Tailwind utility overwrite when combining two `transition-*` classes.
 * - All durations are interruptible and <= 220ms; `spring(420, 34)` is critically damped (zero bounce).
 * - All layout, directional popup, and 30Hz loop primitives honor `reduceMotion()`.
 */
import {
  createMotion,
  LayoutAnimation,
  type Placement,
  reduceMotion,
  type ViewStyle,
} from "nsh";

/** Native Apple hardware G² continuous curvature (`CALayer.cornerCurve = .continuous`). */
export const G2 = {
  borderCurve: "continuous",
} as const satisfies ViewStyle;

export const MOTION = {
  /** Subtle color/surface hover transitions (rows, list items, tabs) + G² continuous corners. */
  hover: {
    borderCurve: "continuous",
    transitionProperty: "background-color, color, border-color",
    transitionDuration: 120,
    transitionTimingFunction: "cubic-bezier(0.25, 0.1, 0.25, 1)",
  } satisfies ViewStyle,

  /** Tactile button / icon press transitions (`active:scale-*` + color + opacity) + G² corners. */
  press: {
    borderCurve: "continuous",
    transitionProperty: "background-color, color, transform, opacity",
    transitionDuration: 120,
    transitionTimingFunction: "cubic-bezier(0.23, 1, 0.32, 1)",
  } satisfies ViewStyle,

  /** Floating popover entrance & exit (scale + opacity + directional 4px lift) + G² corners. */
  popover: {
    borderCurve: "continuous",
    transitionProperty: "opacity, transform",
    transitionDuration: 150,
    transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
  } satisfies ViewStyle,

  /** Bottom-right toast arrival & swipe/exit transition + G² corners. */
  toast: {
    borderCurve: "continuous",
    transitionProperty: "opacity, transform",
    transitionDuration: 180,
    transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
  } satisfies ViewStyle,

  /** Smooth folder / accordion chevron rotation (`0deg` <-> `90deg`). */
  chevron: {
    transitionProperty: "transform",
    transitionDuration: 150,
    transitionTimingFunction: "cubic-bezier(0.23, 1, 0.32, 1)",
  } satisfies ViewStyle,

  /** Critically damped spring for floating panels/controls (zero overshoot, self-timed) + G² corners. */
  springPanel: {
    borderCurve: "continuous",
    transitionProperty: "opacity, transform",
    transitionTimingFunction: "spring(420, 34)",
  } satisfies ViewStyle,
} as const;

/**
 * Strips transition timing properties when system Reduce Motion is enabled,
 * preserving non-motion properties such as `borderCurve: "continuous"`.
 */
export function resolveMotionStyle(
  style: ViewStyle,
  reducedFallback?: ViewStyle,
): ViewStyle {
  if (!reduceMotion()) {
    return style;
  }
  const {
    transitionProperty: _prop,
    transitionDuration: _dur,
    transitionTimingFunction: _fn,
    ...rest
  } = style;
  return reducedFallback ? { ...rest, ...reducedFallback } : rest;
}

export interface DirectionalPopupClasses {
  startingClass: string;
  endingClass: string;
}

/**
 * Direction-aware 4px + scale-[0.98] popup entrance/exit classes (150ms [0.22, 1, 0.36, 1]).
 * Degrades to opacity-only when `reduceMotion()` is enabled.
 */
export function directionalPopupClasses(
  placement: Placement = "bottom",
): DirectionalPopupClasses {
  if (reduceMotion()) {
    return {
      startingClass: "opacity-0",
      endingClass: "opacity-0",
    };
  }
  if (placement.startsWith("top")) {
    return {
      startingClass: "opacity-0 translate-y-1 scale-[0.98]",
      endingClass: "opacity-0 translate-y-1 scale-[0.98]",
    };
  }
  if (placement.startsWith("right")) {
    return {
      startingClass: "opacity-0 -translate-x-1 scale-[0.98]",
      endingClass: "opacity-0 -translate-x-1 scale-[0.98]",
    };
  }
  if (placement.startsWith("left")) {
    return {
      startingClass: "opacity-0 translate-x-1 scale-[0.98]",
      endingClass: "opacity-0 translate-x-1 scale-[0.98]",
    };
  }
  return {
    startingClass: "opacity-0 -translate-y-1 scale-[0.98]",
    endingClass: "opacity-0 -translate-y-1 scale-[0.98]",
  };
}

export interface RestrainedLoopMotion {
  readonly style: ViewStyle;
  start: () => void;
  stop: () => void;
}

/**
 * Restrained 30Hz spin primitive for busy indicators (cuts 120Hz ProMotion wakeups by 75%).
 * Returns a static no-op handle when `reduceMotion()` is active.
 */
export function createRestrainedSpinMotion(options?: {
  duration?: number;
  autoStart?: boolean;
}): RestrainedLoopMotion {
  const duration = options?.duration ?? 900;
  const motion = createMotion();

  const start = (): void => {
    if (reduceMotion()) return;
    void motion.play({
      keyframes: { rotate: ["0deg", "360deg"] },
      duration,
      iterations: Infinity,
      easing: "linear",
      frameRate: 30,
    });
  };

  const stop = (): void => {
    try {
      motion.stop();
    } catch {
      // Headless test harnesses without native animation driver degrade silently.
    }
  };

  if (options?.autoStart) {
    start();
  }

  return {
    get style(): ViewStyle {
      return reduceMotion() ? {} : motion.style;
    },
    start,
    stop,
  };
}

/**
 * Restrained 30Hz monochrome opacity breathing primitive (TTFT / subtle activity indicator).
 * Returns a static no-op handle when `reduceMotion()` is active.
 */
export function createRestrainedBreathMotion(options?: {
  duration?: number;
  minOpacity?: number;
  maxOpacity?: number;
  autoStart?: boolean;
}): RestrainedLoopMotion {
  const duration = options?.duration ?? 1400;
  const minOpacity = options?.minOpacity ?? 0.42;
  const maxOpacity = options?.maxOpacity ?? 0.92;
  const motion = createMotion();

  const start = (): void => {
    if (reduceMotion()) return;
    void motion.play({
      keyframes: { opacity: [minOpacity, maxOpacity, minOpacity] },
      duration,
      iterations: Infinity,
      easing: "easeInOut",
      frameRate: 30,
    });
  };

  const stop = (): void => {
    try {
      motion.stop();
    } catch {
      // Headless test harnesses without native animation driver degrade silently.
    }
  };

  if (options?.autoStart) {
    start();
  }

  return {
    get style(): ViewStyle {
      return reduceMotion() ? {} : motion.style;
    },
    start,
    stop,
  };
}

/**
 * Schedules a native GPU/UI-thread layout animation for the next reactive commit
 * (used before toggling sidebar, inspector, search bar reveal, or section expansion).
 * Guarded by `reduceMotion()` so reduced-motion users never trigger layout interpolation.
 */
export function animateLayout(duration = 200): void {
  if (reduceMotion()) return;
  try {
    LayoutAnimation.configureNext({
      duration,
      update: { type: "bezier", bezier: [0.22, 1, 0.36, 1] },
      create: { type: "easeOut", property: "opacity", duration: 140 },
      delete: { type: "easeOut", property: "opacity", duration: 110 },
    });
  } catch {
    // Headless test harnesses without native layout animator degrade silently.
  }
}
