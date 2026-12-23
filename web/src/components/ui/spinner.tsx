"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { useToneLocale } from "@/lib/tone-runtime";

export type ToneSpinnerSize = "xs" | "sm" | "md" | "lg";

export interface ToneSpinnerProps extends React.HTMLAttributes<HTMLSpanElement> {
  size?: ToneSpinnerSize;
  label?: string;
  locale?: ToneLocale;
}

// Calibrated inside a 24x24 viewBox so rendered optical stroke stays ~1.25–1.5px across all sizes
const SPINNER_METRICS: Record<ToneSpinnerSize, { px: number; stroke: number }> = {
  xs: { px: 12, stroke: 2.5 },
  sm: { px: 14, stroke: 2.2 },
  md: { px: 18, stroke: 2 },
  lg: { px: 24, stroke: 1.5 },
};

/**
 * Lightweight precision SVG loading spinner with optical stroke calibration and deduplicated
 * bilingual status semantics.
 */
export const ToneSpinner = React.forwardRef<HTMLSpanElement, ToneSpinnerProps>(function ToneSpinner(
  { size = "md", label, locale: localeProp, className = "", style, ...rest },
  ref,
) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const { px, stroke } = SPINNER_METRICS[size];
  const srText = label ?? (isZh ? "加载中..." : "Loading...");

  return (
    <span
      ref={ref}
      data-slot="spinner"
      data-size={size}
      role="status"
      aria-live="polite"
      aria-label={!label ? srText : undefined}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn("inline-flex items-center gap-2 text-[var(--tone-ink-muted)]", className)}
      {...rest}
    >
      <svg
        width={px}
        height={px}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className="tone-spinner shrink-0"
      >
        <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth={stroke} opacity="0.2" />
        <path
          d="M21 12a9 9 0 0 0-9-9"
          stroke="currentColor"
          strokeWidth={stroke}
          strokeLinecap="round"
        />
      </svg>
      {label ? (
        <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-secondary)]">
          {label}
        </span>
      ) : null}
    </span>
  );
});

ToneSpinner.displayName = "ToneSpinner";

export const Spinner = ToneSpinner;
export type SpinnerProps = ToneSpinnerProps;
export type SpinnerSize = ToneSpinnerSize;
