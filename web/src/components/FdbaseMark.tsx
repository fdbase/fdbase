import type * as React from "react";

import { toneCn } from "@/lib/tone-cn";

type FdbaseMarkTone = "inherit" | "ink" | "on-primary";

const MARK_TONE_CLASSES: Record<FdbaseMarkTone, string> = {
  inherit: "",
  ink: "text-[var(--tone-ink)]",
  "on-primary": "text-[var(--tone-ink-on-primary)]",
};

interface FdbaseMarkProps extends React.SVGProps<SVGSVGElement> {
  size?: number;
  tone?: FdbaseMarkTone;
  /** Highlight the lower-right concentric core arc with --tone-accent-solid (Cobalt). Defaults to true. */
  coreAccent?: boolean;
}

/**
 * FDBase official Triple-Concentric Dual-Arc mark.
 * Outer monolith follows currentColor (or explicit Tone semantic ink polarity) while the inner core
 * highlights with --tone-accent-solid (Cobalt by default) for clear brand identity in Light & Dark modes.
 */
export function FdbaseMark({
  size = 20,
  tone = "inherit",
  coreAccent = true,
  className,
  ...props
}: FdbaseMarkProps) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 320 320"
      fill="none"
      aria-hidden="true"
      className={toneCn("shrink-0", MARK_TONE_CLASSES[tone], className)}
      {...props}
    >
      <g transform="translate(-96 -96)">
        <path
          d="M 106 160 C 106 130.18 130.18 106 160 106 L 352 106 C 381.82 106 406 130.18 406 160 L 406 224 L 352 224 A 128 128 0 0 0 224 352 L 224 406 L 160 406 C 130.18 406 106 381.82 106 352 Z"
          fill="currentColor"
        />
        <path
          d="M 268 352 A 84 84 0 0 1 352 268 L 406 268 L 406 352 C 406 381.82 381.82 406 352 406 L 268 406 Z"
          fill={coreAccent ? "var(--tone-accent-solid)" : "currentColor"}
        />
      </g>
    </svg>
  );
}
