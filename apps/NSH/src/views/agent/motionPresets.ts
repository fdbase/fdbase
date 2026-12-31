/**
 * Re-exports shared Tone UI `G2`, `MOTION`, and `animateLayout` from `../../ui`
 * alongside message/pill entrance motion helpers for Agent Workbench & Settings.
 */
import { createMotion } from "nsh";
import { animateLayout, G2, MOTION } from "../../ui";

export { G2 };
export const AGENT_MOTION = MOTION;
export const animateAgentLayout = animateLayout;

export function createMessageEnterMotion() {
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

export function createFloatingPillMotion() {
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
