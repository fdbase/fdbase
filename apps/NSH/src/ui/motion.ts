/**
 * Shared NSH v0.12 Motion & Apple G² Continuous Curvature System — Tone UI P1-09 & Codync craft.
 * - `G2` activates native macOS `CALayer.cornerCurve = .continuous` via `borderCurve: "continuous"`.
 * - Multi-property transitions ALWAYS use explicit `transitionProperty` lists (never `transition-all`),
 *   avoiding NSH's Tailwind utility overwrite when combining two `transition-*` classes.
 * - All durations are interruptible and <= 220ms; `spring(420, 34)` is critically damped (zero bounce).
 */
import { LayoutAnimation, type ViewStyle } from "nsh";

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

  /** Floating popover entrance & exit (scale + opacity + slight Y lift) + G² corners. */
  popover: {
    borderCurve: "continuous",
    transitionProperty: "opacity, transform",
    transitionDuration: 160,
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
 * Schedules a native GPU/UI-thread layout animation for the next reactive commit
 * (used before toggling sidebar, inspector, search bar reveal, or section expansion).
 */
export function animateLayout(duration = 200): void {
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
