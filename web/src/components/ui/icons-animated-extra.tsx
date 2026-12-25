"use client";
/* @tone-ui-primitive */

import { m as motion } from "motion/react";
import { toneCn } from "@/lib/tone-cn";
import { TONE_EASE_OUT, TONE_SPRING_SNAPPY, TONE_SPRING_TACTILE } from "@/lib/tone-motion";
import {
  ICON_INSTANT_TRANSITION,
  iconSw,
  TONE_ICON_STROKE,
  type ToneAnimatedIconProps,
  useIconActive,
} from "./icons";

export function ToneIconMenu({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
  const morphOn = reduced ? Boolean(active) : isOn;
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

export function ToneIconHeart({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      animate={!reduced && isOn ? { scale: [1, 1.2, 0.94, 1.06, 1] } : { scale: 1 }}
      transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.42, ease: TONE_EASE_OUT }}
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <path
        d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"
        fill="currentColor"
        fillOpacity={active ? 1 : isOn ? 0.14 : 0}
      />
    </motion.svg>
  );
}

export function ToneIconBookmark({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      animate={
        !reduced && isOn ? { scaleY: [1, 1.16, 0.95, 1], y: [0, -1, 0] } : { scaleY: 1, y: 0 }
      }
      transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.36, ease: TONE_EASE_OUT }}
      style={{ originY: "0%" }}
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <path
        d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"
        fill="currentColor"
        fillOpacity={active ? 1 : isOn ? 0.14 : 0}
      />
    </motion.svg>
  );
}

export function ToneIconFolder({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <path
        d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"
        fill="currentColor"
        fillOpacity={active ? 0.14 : isOn ? 0.07 : 0}
      />
      <motion.path
        d="M2 10h20"
        animate={
          !reduced && isOn ? { y: 1.5, opacity: 0.85 } : { y: 0, opacity: isOn ? 0.85 : 0.35 }
        }
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
      />
    </motion.svg>
  );
}

export function ToneIconTerminal({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <motion.polyline
        points="4 17 10 11 4 5"
        animate={!reduced && isOn ? { x: [0, 2, 0] } : { x: 0 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.35, ease: TONE_EASE_OUT }}
      />
      <motion.line
        x1="12"
        x2="20"
        y1="19"
        y2="19"
        animate={!reduced && isOn ? { opacity: [1, 0.2, 1] } : { opacity: 1 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.5 }}
      />
    </motion.svg>
  );
}

export function ToneIconDownload({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <motion.g
        animate={!reduced && isOn ? { y: 2.2 } : { y: 0 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
      >
        <polyline points="7 10 12 15 17 10" />
        <line x1="12" x2="12" y1="15" y2="3" />
      </motion.g>
    </motion.svg>
  );
}

export function ToneIconUpload({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <motion.g
        animate={!reduced && isOn ? { y: -2.4 } : { y: 0 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
      >
        <polyline points="17 8 12 3 7 8" />
        <line x1="12" x2="12" y1="3" y2="15" />
      </motion.g>
    </motion.svg>
  );
}

export function ToneIconEye({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <motion.path
        d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"
        animate={!reduced && isOn ? { scaleY: [1, 0.25, 1] } : { scaleY: 1 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.34, ease: TONE_EASE_OUT }}
        style={{ originX: "12px", originY: "12px", transformBox: "view-box" }}
      />
      <motion.circle
        cx="12"
        cy="12"
        r="3"
        animate={!reduced && isOn ? { scale: [1, 0.5, 1] } : { scale: 1 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.34, ease: TONE_EASE_OUT }}
      />
    </motion.svg>
  );
}

export function ToneIconZap({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      animate={
        !reduced && isOn
          ? { scale: [1, 1.15, 0.96, 1], rotate: [0, -6, 3, 0] }
          : { scale: 1, rotate: 0 }
      }
      transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.38, ease: TONE_EASE_OUT }}
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <polygon
        points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"
        fill="currentColor"
        fillOpacity={active ? 1 : isOn ? 0.14 : 0}
      />
    </motion.svg>
  );
}

export function ToneIconShield({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <path
        d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"
        fill="currentColor"
        fillOpacity={active ? 0.16 : isOn ? 0.08 : 0}
      />
      <motion.path
        d="m9 12 2 2 4-4"
        animate={
          !reduced && isOn
            ? { pathLength: [0, 1], opacity: [0.3, 1] }
            : { pathLength: 1, opacity: 1 }
        }
        transition={reduced ? ICON_INSTANT_TRANSITION : { duration: 0.34, ease: TONE_EASE_OUT }}
      />
    </motion.svg>
  );
}

export function ToneIconPlus({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      animate={{ rotate: active ? 45 : !reduced && isOn ? 90 : 0 }}
      transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_SNAPPY}
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </motion.svg>
  );
}

export function ToneIconArrowRight({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <motion.g
        animate={!reduced && isOn ? { x: 2.5 } : { x: 0 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
      >
        <path d="M5 12h14" />
        <path d="m12 5 7 7-7 7" />
      </motion.g>
    </motion.svg>
  );
}

export function ToneIconLayers({
  size = 16,
  strokeWidth = TONE_ICON_STROKE,
  absoluteStrokeWidth: abs = true,
  active,
  hovered,
  className = "",
}: ToneAnimatedIconProps) {
  const { isOn, reduced, handlers } = useIconActive(hovered, active);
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
      className={toneCn("shrink-0", className)}
      aria-hidden="true"
    >
      <motion.polygon
        points="12 2 2 7 12 12 22 7 12 2"
        fill="currentColor"
        fillOpacity={active ? 0.18 : isOn ? 0.09 : 0}
        animate={!reduced && isOn ? { y: -1.4 } : { y: 0 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
      />
      <polyline points="2 12 12 17 22 12" />
      <motion.polyline
        points="2 17 12 22 22 17"
        animate={!reduced && isOn ? { y: 1.4 } : { y: 0 }}
        transition={reduced ? ICON_INSTANT_TRANSITION : TONE_SPRING_TACTILE}
      />
    </motion.svg>
  );
}
