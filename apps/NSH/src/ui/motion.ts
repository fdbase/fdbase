/**
 * Shared NSH v0.12 Motion & Apple G² Continuous Curvature System — Tone UI P1-09 & ZC-31.
 * - `G2` activates native macOS `CALayer.cornerCurve = .continuous` via `borderCurve: "continuous"`.
 * - Multi-property transitions ALWAYS use explicit `transitionProperty` lists (never `transition-all`).
 * - All durations are interruptible and <= 250ms; `spring(420, 34)` is critically damped (zero bounce).
 * - Looping ambient animations run at `frameRate: 30` and pause cleanly when window loses focus
 *   via `setWindowActiveForMotion` / `isWindowActiveForMotion` (never global `animation: none`).
 * - `animateLayout()` and `resolveMotionStyle()` guard on native `reduceMotion()`.
 */
import {
  LayoutAnimation,
  type MotionSpec,
  type Placement,
  reduceMotion,
  signal,
  type ViewStyle,
} from "nsh";
import { Scrollbar, type ScrollbarTheme, type ToastMotion } from "nsh/base";

/** Native Apple hardware G² continuous curvature (`CALayer.cornerCurve = .continuous`). */
export const G2 = {
  borderCurve: "continuous",
} as const satisfies ViewStyle;

/** Reactive window-active state for component-level loop/timer pausing when unfocused. */
const _windowActiveForMotion = signal(true);

/** Updates whether the active desktop window is focused/visible for motion loops and timers. */
export function setWindowActiveForMotion(active: boolean): void {
  _windowActiveForMotion.set(Boolean(active));
}

/** Reactive reader indicating whether the desktop window is currently active for motion loops. */
export function isWindowActiveForMotion(): boolean {
  return _windowActiveForMotion();
}

export interface DirectionalPopupClasses {
  startingClass: string;
  endingClass: string;
}

export interface PopoverSlideMotion extends DirectionalPopupClasses {
  style: ViewStyle;
}

const POPOVER_DIRECTION_OFFSET: Record<Placement, string> = {
  top: "translate-y-1",
  bottom: "-translate-y-1",
  left: "translate-x-1",
  right: "-translate-x-1",
};

/**
 * Returns direction-aware starting/ending classes for `<Popover>` / `<Tooltip>` entrances:
 * subtle 4px travel away from trigger + `scale-[0.98]` + opacity fade.
 * When `reduceMotion()` is active, returns opacity-only classes with zero spatial shift.
 */
export function directionalPopupClasses(placement: Placement = "bottom"): DirectionalPopupClasses {
  if (reduceMotion()) {
    return {
      startingClass: "opacity-0",
      endingClass: "opacity-0",
    };
  }
  const offset = POPOVER_DIRECTION_OFFSET[placement] ?? POPOVER_DIRECTION_OFFSET.bottom;
  const cls = `opacity-0 scale-[0.98] ${offset}`;
  return {
    startingClass: cls,
    endingClass: cls,
  };
}

/**
 * Strips CSS transition properties when `reduceMotion()` is active while preserving `G2`
 * continuous corner curvature and non-transition visual properties.
 */
export function resolveMotionStyle(style: ViewStyle): ViewStyle {
  if (!reduceMotion()) return style;
  const next: ViewStyle = { ...style };
  delete next.transitionProperty;
  delete next.transitionDuration;
  delete next.transitionTimingFunction;
  delete next.transitionDelay;
  return next;
}

/** Creates a restrained 30Hz infinite rotation motion spec for busy spinners. */
export function createRestrainedSpinMotion(duration = 900): MotionSpec {
  return {
    keyframes: { rotate: [0, 360] },
    duration,
    easing: "linear",
    iterations: "infinite",
    frameRate: 30,
  };
}

/** Creates a restrained 30Hz infinite opacity breath spec for TTFT waiting indicators. */
export function createRestrainedBreathMotion(duration = 1400): MotionSpec {
  return {
    keyframes: { opacity: [0.42, 0.92, 0.42] },
    duration,
    easing: "easeInOut",
    iterations: "infinite",
    frameRate: 30,
  };
}

export const TONE_SCROLLBAR_THEME: ScrollbarTheme = {
  mode: "scrolling",
  minThumbLength: 48,
  motion: {
    idle: 900,
    enter: 120,
    exit: 220,
    entrance: "fade",
  },
  vertical: {
    class: "absolute inset-y-0 right-0 w-2.5 p-0.5",
    thumbClass: "w-full rounded-full bg-foreground/22 hover:bg-foreground/38 active:bg-foreground/50",
  },
  horizontal: {
    class: "absolute inset-x-0 bottom-0 h-2.5 p-0.5",
    thumbClass: "h-full rounded-full bg-foreground/22 hover:bg-foreground/38 active:bg-foreground/50",
  },
};

/**
 * Applies the unified Tone UI GPUI scrollbar theme (`mode: "scrolling"`, `minThumbLength: 48`,
 * `idle: 900`, `enter: 120`, `exit: 220`) via native `Scrollbar.setTheme()`.
 * Safe to invoke in headless test harnesses; returns `true` when applied.
 */
export function initToneScrollbarTheme(overrides?: Partial<ScrollbarTheme>): boolean {
  try {
    if (typeof Scrollbar?.setTheme !== "function") {
      return false;
    }
    const merged: ScrollbarTheme = {
      ...TONE_SCROLLBAR_THEME,
      ...overrides,
      motion: {
        ...TONE_SCROLLBAR_THEME.motion,
        ...(overrides?.motion ?? {}),
      },
    };
    Scrollbar.setTheme(merged);
    return true;
  } catch {
    return false;
  }
}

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

  /** Floating popover entrance & exit (scale + opacity + slight directional slide) + G² corners. */
  popover: {
    borderCurve: "continuous",
    transitionProperty: "opacity, transform",
    transitionDuration: 140,
    transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
  } satisfies ViewStyle,

  /** Bottom-right toast arrival & swipe/exit transition + G² corners. */
  toast: {
    borderCurve: "continuous",
    transitionProperty: "opacity, transform",
    transitionDuration: 180,
    transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
  } satisfies ViewStyle,

  /** Native `<ToastStack motion={...}>` timing tokens (ZC-31). */
  toastStack: {
    duration: 180,
    exitDuration: 150,
    collapsedPeek: 10,
    expandedGap: 8,
    collapsedScaleStep: 0.04,
    collapsedVisible: 3,
  } satisfies ToastMotion,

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

  /** Power-saving 30Hz loop timing preset for ProMotion 120Hz displays (-75% wakeups). */
  loop30Hz: {
    frameRate: 30,
    iterations: "infinite" as const,
  },

  /** Native `<Collapsible reveal revealSpring={MOTION.collapsibleSpring}>` critically damped spring. */
  collapsibleSpring: {
    stiffness: 420,
    damping: 34,
  },

  /**
   * Direction-aware popover entrance/exit bundle (4px micro-slide + `scale(0.98 -> 1)` + 140ms).
   * Pass the live `placement` (synced via `<Popover onPosition>`) for flip-safe motion.
   */
  popoverSlide(placement: Placement = "bottom"): PopoverSlideMotion {
    const classes = directionalPopupClasses(placement);
    return {
      style: resolveMotionStyle({
        borderCurve: "continuous",
        transitionProperty: "opacity, transform",
        transitionDuration: 140,
        transitionTimingFunction: "cubic-bezier(0.22, 1, 0.36, 1)",
      }),
      startingClass: classes.startingClass,
      endingClass: classes.endingClass,
    };
  },
} as const;

/**
 * Schedules a native GPU/UI-thread layout animation for the next reactive commit
 * (used before toggling sidebar, inspector, search bar reveal, or section expansion).
 * Strictly no-ops when native `reduceMotion()` is enabled.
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
