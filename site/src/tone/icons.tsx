/* @tone-ui-primitive */
import { AnimatePresence, motion, useReducedMotion as useMotionReducedMotion } from "motion/react";
import * as React from "react";
import { toneCn } from "./cn";
import { TONE_EASE_OUT, TONE_SPRING_SNAPPY, TONE_SPRING_TACTILE } from "./motion-tokens";
import { useToneInstantMotion } from "./runtime";

export interface ToneAnimatedIconProps {
  size?: number;
  strokeWidth?: number;
  absoluteStrokeWidth?: boolean;
  active?: boolean;
  hovered?: boolean;
  className?: string;
}

export const TONE_ICON_STROKE = 1.5;

function iconSw(size: number, sw: number, abs = true): number {
  return abs && size > 0 ? Number(((sw * 24) / size).toFixed(2)) : sw;
}

const ICON_INSTANT_TRANSITION = { duration: 0 } as const;

function useIconActive(hovered?: boolean, active?: boolean) {
  const [selfHover, setSelfHover] = React.useState(false);
  const motionReduced = Boolean(useMotionReducedMotion());
  const instant = useToneInstantMotion();
  return {
    isOn: active || hovered || selfHover,
    reduced: motionReduced || instant,
    handlers: {
      onMouseEnter: () => setSelfHover(true),
      onMouseLeave: () => setSelfHover(false),
    },
  };
}

/** Animated copy -> stroke-drawn checkmark icon from Tone UI v1.3. */
export function ToneIconCopy({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, false);
  return (
    <motion.svg
      {...handlers}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={iconSw(size, strokeWidth, abs)}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={toneCn("shrink-0", active && "text-[var(--tone-success)]", className)}
      aria-hidden="true"
    >
      <AnimatePresence mode="wait" initial={false}>
        {active ? (
          <motion.g
            key="checked"
            initial={reduced ? { opacity: 1 } : { opacity: 0, scale: 0.7 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.7 }}
            transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.16, ease: TONE_EASE_OUT }}
            style={{ originX: "12px", originY: "12px", transformBox: "view-box" }}
          >
            <motion.path
              d="M4 12.5 9.5 18 20 6.5"
              initial={reduced ? false : { pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={
                reduced ? ICON_INSTANT_TRANSITION : { duration: 0.24, ease: TONE_EASE_OUT }
              }
            />
          </motion.g>
        ) : (
          <motion.g
            key="copy"
            initial={reduced ? { opacity: 1 } : { opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.8 }}
            transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.14, ease: TONE_EASE_OUT }}
            style={{ originX: "12px", originY: "12px", transformBox: "view-box" }}
          >
            <motion.rect
              width="14"
              height="14"
              x="8"
              y="8"
              rx="2"
              ry="2"
              animate={!reduced && isOn ? { x: -1.5, y: -1.5 } : { x: 0, y: 0 }}
              transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
            />
            <motion.path
              d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"
              animate={!reduced && isOn ? { x: 1.2, y: 1.2 } : { x: 0, y: 0 }}
              transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
            />
          </motion.g>
        )}
      </AnimatePresence>
    </motion.svg>
  );
}

/** Morphing hamburger <-> close icon from Tone UI v1.3. */
export function ToneIconMenu({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  className = "",
}: ToneAnimatedIconProps) {
  const motionReduced = Boolean(useMotionReducedMotion());
  const instant = useToneInstantMotion();
  const reduced = motionReduced || instant;
  const morphOn = Boolean(active);

  return (
    <motion.svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={iconSw(size, strokeWidth, abs)}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <motion.path
        d="M4 6 L20 6"
        animate={{ d: morphOn ? "M6 6 L18 18" : "M4 6 L20 6" }}
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_SNAPPY}
      />
      <motion.path
        d="M4 12 L20 12"
        animate={morphOn ? { opacity: 0, scaleX: 0.2 } : { opacity: 1, scaleX: 1 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.14 }}
        style={{ originX: "12px", originY: "12px", transformBox: "view-box" }}
      />
      <motion.path
        d="M4 18 L20 18"
        animate={{ d: morphOn ? "M6 18 L18 6" : "M4 18 L20 18" }}
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_SNAPPY}
      />
    </motion.svg>
  );
}
