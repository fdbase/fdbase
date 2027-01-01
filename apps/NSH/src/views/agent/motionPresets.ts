/**
 * Agent Workbench & Chat Stream motion primitives (ZC-02, ZC-04, ZC-14, ZC-31).
 *
 * - Re-exports shared Tone UI `G2`, `MOTION`, `animateLayout`, `resolveMotionStyle`,
 *   `directionalPopupClasses`, `createRestrainedSpinMotion`, and `createRestrainedBreathMotion`.
 * - Gates message / floating pill entrance motion via explicit `isLive` boolean +
 *   per-conversation `createSeenMessageIds` registry so inverted `<List>` recycling
 *   and history loads NEVER replay entrance animations.
 * - Exports `COLLAPSIBLE_REVEAL_SPRING` (`{ stiffness: 420, damping: 34 }`) for native
 *   0-JS `<Collapsible reveal revealSpring={...}>`.
 */
import { createMotion, reduceMotion, type ViewStyle } from "nsh";
import {
  animateLayout,
  createRestrainedBreathMotion,
  createRestrainedSpinMotion,
  directionalPopupClasses,
  G2,
  MOTION,
  resolveMotionStyle,
} from "../../ui";

export {
  createRestrainedBreathMotion,
  createRestrainedSpinMotion,
  directionalPopupClasses,
  G2,
  resolveMotionStyle,
};
export const AGENT_MOTION = MOTION;
export const animateAgentLayout = animateLayout;

/** Critically damped spring for native `<Collapsible reveal revealSpring={...}>` (0 JS frames). */
export const COLLAPSIBLE_REVEAL_SPRING = {
  stiffness: 420,
  damping: 34,
} as const;

export interface GatedMotionHandle {
  readonly style: ViewStyle;
  stop: () => void;
}

const STATIC_NOOP_MOTION: GatedMotionHandle = {
  style: {} as ViewStyle,
  stop: () => undefined,
};

/**
 * Live-only message & interactive card entrance motion (`ZC-14`).
 * When `enabled` is `false` (history / recycled `<List inverted>` item / fast scrolling)
 * or `reduceMotion()` is active, returns a static no-op handle with zero animation replay.
 */
export function createMessageEnterMotion(enabled = true): GatedMotionHandle {
  if (!enabled || reduceMotion()) {
    return STATIC_NOOP_MOTION;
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

/**
 * Live-only floating pill entrance motion (e.g. `ScrollToBottomPill`).
 * Degrades to static immediately when `enabled === false` or `reduceMotion()`.
 */
export function createFloatingPillMotion(enabled = true): GatedMotionHandle {
  if (!enabled || reduceMotion()) {
    return STATIC_NOOP_MOTION;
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

/**
 * Per-conversation seen-ID tracker (`ZC-14`) guaranteeing that history messages,
 * HITL approval cards, AskUserQuestion cards, and completed tool indicators never
 * replay entrance/completion animations when virtualized `<List inverted>` recycles rows.
 */
export interface SeenMessageIdsRegistry {
  has(id: string): boolean;
  markSeen(id: string): void;
  /**
   * Returns `true` ONLY the first time a live item is encountered (and marks it seen).
   * Returns `false` if already seen, if `isLiveHint === false`, or if `isUserScrolling === true`.
   */
  consumeLive(id: string, isLiveHint?: boolean, isUserScrolling?: boolean): boolean;
  /** Bulk-marks initial/paginated history IDs as seen without triggering live animations. */
  seedHistory(ids: readonly string[]): void;
  clear(): void;
  size(): number;
}

export function createSeenMessageIds(
  initialHistoryIds?: readonly string[],
): SeenMessageIdsRegistry {
  const seen = new Set<string>(initialHistoryIds ?? []);

  return {
    has(id: string): boolean {
      return Boolean(id) && seen.has(id);
    },
    markSeen(id: string): void {
      if (id) seen.add(id);
    },
    consumeLive(id: string, isLiveHint = true, isUserScrolling = false): boolean {
      if (!id) return false;
      if (seen.has(id)) return false;
      seen.add(id);
      if (!isLiveHint || isUserScrolling) return false;
      return true;
    },
    seedHistory(ids: readonly string[]): void {
      for (const id of ids) {
        if (id) seen.add(id);
      }
    },
    clear(): void {
      seen.clear();
    },
    size(): number {
      return seen.size;
    },
  };
}
