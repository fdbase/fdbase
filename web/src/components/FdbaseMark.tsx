import type * as React from "react";

import "@/components/fabric-visuals/fabric-motion.css";
import { toneCn } from "@/lib/tone-cn";

export type FdbaseMarkTone = "inherit" | "ink" | "on-primary";
export type FdbaseMarkState = "idle" | "thinking" | "success";

const MARK_TONE_CLASSES: Record<FdbaseMarkTone, string> = {
  inherit: "",
  ink: "text-[var(--tone-ink)]",
  "on-primary": "text-[var(--tone-ink-on-primary)]",
};

export interface FdbaseMarkProps extends React.SVGProps<SVGSVGElement> {
  size?: number;
  tone?: FdbaseMarkTone;
  /** Highlight the lower-right concentric core arc with --tone-accent-solid (Cobalt). Defaults to true. */
  coreAccent?: boolean;
  /** Enable restrained GPU-composited breathing/stroke micro-motion (respects prefers-reduced-motion). */
  animated?: boolean;
  /** Visual state for launch, login, AI thinking, and completion feedback. */
  state?: FdbaseMarkState;
}

const OUTER_MONOLITH_PATH =
  "M 106 160 C 106 130.18 130.18 106 160 106 L 352 106 C 381.82 106 406 130.18 406 160 L 406 224 L 352 224 A 128 128 0 0 0 224 352 L 224 406 L 160 406 C 130.18 406 106 381.82 106 352 Z";

const INNER_CORE_PATH =
  "M 268 352 A 84 84 0 0 1 352 268 L 406 268 L 406 352 C 406 381.82 381.82 406 352 406 L 268 406 Z";

const CONCENTRIC_ARC_PATH = "M 246 352 A 106 106 0 0 1 352 246";

/**
 * FDBase official Triple-Concentric Dual-Arc mark.
 * Outer monolith follows currentColor (or explicit Tone semantic ink polarity) while the inner core
 * highlights with --tone-accent-solid (Cobalt by default) for clear brand identity in Light & Dark modes.
 * Supports optional restrained micro-motion for launch, AI thinking, and success states.
 */
export function FdbaseMark({
  size = 20,
  tone = "inherit",
  coreAccent = true,
  animated = false,
  state = "idle",
  className,
  ...props
}: FdbaseMarkProps) {
  const coreFill =
    state === "success"
      ? "var(--tone-success)"
      : coreAccent
        ? "var(--tone-accent-solid)"
        : "currentColor";

  const coreMotionClass = !animated
    ? undefined
    : state === "success"
      ? "fdb-mark-success-settle"
      : "fdb-mark-core-breathe";

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 320 320"
      fill="none"
      aria-hidden="true"
      data-fdbase-mark="true"
      data-animated={animated ? "true" : "false"}
      data-state={state}
      className={toneCn("shrink-0", MARK_TONE_CLASSES[tone], className)}
      {...props}
    >
      <g transform="translate(-96 -96)">
        <path d={OUTER_MONOLITH_PATH} fill="currentColor" />

        {animated && state === "idle" && (
          <path
            d={OUTER_MONOLITH_PATH}
            stroke="currentColor"
            strokeWidth="6"
            strokeLinejoin="round"
            opacity="0.32"
            className="fdb-mark-outline-draw"
          />
        )}

        {state === "thinking" && (
          <path
            d={CONCENTRIC_ARC_PATH}
            stroke={coreAccent ? "var(--tone-accent-solid)" : "currentColor"}
            strokeWidth="12"
            strokeLinecap="round"
            opacity="0.85"
            className={animated ? "fdb-mark-thinking-orbit" : undefined}
          />
        )}

        {state === "success" && (
          <path
            d={CONCENTRIC_ARC_PATH}
            stroke="var(--tone-success)"
            strokeWidth="12"
            strokeLinecap="round"
            opacity="0.72"
            className={animated ? "fdb-mark-success-settle" : undefined}
          />
        )}

        <path d={INNER_CORE_PATH} fill={coreFill} className={coreMotionClass} />
      </g>
    </svg>
  );
}
