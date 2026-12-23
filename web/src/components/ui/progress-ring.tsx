"use client";
/* @tone-ui-primitive */

import { m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_INSTANT_TRANSITION,
} from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneRollingNumber } from "@/components/ui/rolling-number";

export type ToneProgressRingSize = "xs" | "sm" | "md" | "lg";

export type ToneProgressRingTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "ai"
  | "completion"
  | "usage";

export interface ToneProgressRingProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Current progress value (ignored when `indeterminate` is `true`). */
  value?: number;
  /** Maximum value (default `100`). */
  max?: number;
  /** Render a continuous indeterminate orbit spinner aligned with `ToneSpinner` 90° geometry. */
  indeterminate?: boolean;
  /** Optical size preset (default `"md"`). */
  size?: ToneProgressRingSize;
  /**
   * Semantic stroke tone (default `"neutral"`).
   * - `"completion"` (higher is healthier): `>= 75%` success, `40%–74%` warning, `< 40%` destructive.
   * - `"usage"` (higher is critical): `>= 90%` destructive, `>= 70%` warning, `< 70%` success.
   */
  tone?: ToneProgressRingTone;
  /** Optional custom stroke width in px (defaults to optical 1.5px–proportional preset). */
  strokeWidth?: number;
  /** Show percentage readout (centered on `"md"` / `"lg"`, rendered inline beside `"xs"` / `"sm"` to prevent overflow). */
  showValue?: boolean;
  /** Custom formatter for readout when `showValue` is enabled. */
  formatValue?: (pct: number, value: number, max: number) => React.ReactNode;
  /** Accessible label for screen readers (also displayed as fallback aria-label). */
  label?: string;
  /** Optional custom center content (overrides `showValue` percentage readout). */
  children?: React.ReactNode;
  trackClassName?: string;
  locale?: ToneLocale;
}

const PROGRESS_RING_METRICS: Record<
  ToneProgressRingSize,
  { px: number; stroke: number; labelClass: string }
> = {
  xs: { px: 16, stroke: 1.5, labelClass: "text-[length:var(--tone-text-xs)]" },
  sm: { px: 24, stroke: 1.5, labelClass: "text-[length:var(--tone-text-xs)]" },
  md: { px: 42, stroke: 2, labelClass: "text-[length:var(--tone-text-sm)]" },
  lg: { px: 64, stroke: 2.5, labelClass: "text-[length:var(--tone-text-caption)]" },
};

type ResolvedRingTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "ai";

function resolveProgressRingTone(tone: ToneProgressRingTone, pct: number): ResolvedRingTone {
  if (tone === "completion") {
    if (pct >= 75) return "success";
    if (pct >= 40) return "warning";
    return "destructive";
  }
  if (tone === "usage") {
    if (pct >= 90) return "destructive";
    if (pct >= 70) return "warning";
    return "success";
  }
  return tone;
}

const PROGRESS_RING_STROKE_MAP: Record<ResolvedRingTone, string> = {
  neutral: "var(--tone-primary)",
  accent: "var(--tone-accent)",
  info: "var(--tone-info)",
  success: "var(--tone-success)",
  warning: "var(--tone-warning)",
  destructive: "var(--tone-danger)",
  ai: "var(--tone-primary)",
};

/**
 * Optical 1.5px-proportional circular progress indicator supporting determinate & indeterminate
 * modes, explicit `"completion"` / `"usage"` threshold semantics, overflow-safe readout placement
 * on `xs`/`sm`, three-state motion, and centered readout on `md`/`lg`.
 */
export const ToneProgressRing = React.forwardRef<HTMLDivElement, ToneProgressRingProps>(
  function ToneProgressRing(
    {
      value = 0,
      max = 100,
      indeterminate = false,
      size = "md",
      tone = "neutral",
      strokeWidth: strokeWidthProp,
      showValue = false,
      formatValue,
      label,
      children,
      trackClassName = "",
      locale: localeProp,
      className = "",
      style,
      ...rest
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = isToneZhLocale(locale);
    const motionMode = useToneMotionMode();
    const reduced = motionMode !== "normal";
    const ringTx = resolveToneTransition(
      { duration: TONE_DURATIONS.roll, ease: TONE_EASE_DRAWER },
      motionMode,
      TONE_INSTANT_TRANSITION,
    );

    const safeMax = Number.isFinite(max) && max > 0 ? max : 100;
    const clampedValue = Number.isFinite(value) ? Math.min(safeMax, Math.max(0, value)) : 0;
    const pct = (clampedValue / safeMax) * 100;
    const roundedPct = Math.round(pct);

    const metric = PROGRESS_RING_METRICS[size];
    const px = metric.px;
    const stroke = strokeWidthProp ?? metric.stroke;
    const radius = Math.max(1, (px - stroke) / 2);
    const circumference = 2 * Math.PI * radius;
    const targetOffset = indeterminate ? circumference * 0.75 : circumference * (1 - pct / 100);

    const resolvedTone = resolveProgressRingTone(tone, pct);
    const strokeColor = PROGRESS_RING_STROKE_MAP[resolvedTone] ?? PROGRESS_RING_STROKE_MAP.neutral;
    const isSmall = size === "xs" || size === "sm";
    const valueNode =
      children !== undefined ? (
        children
      ) : showValue && !indeterminate ? (
        formatValue ? (
          formatValue(pct, clampedValue, safeMax)
        ) : (
          <ToneRollingNumber value={roundedPct} suffix="%" decimals={0} locale={locale} />
        )
      ) : null;

    const svgRing = (
      <span
        style={{ width: px, height: px }}
        className="relative inline-flex shrink-0 items-center justify-center"
      >
        <svg
          width={px}
          height={px}
          viewBox={`0 0 ${px} ${px}`}
          fill="none"
          aria-hidden="true"
          className={toneCn("block", indeterminate && !reduced && "tone-spinner")}
        >
          <circle
            cx={px / 2}
            cy={px / 2}
            r={radius}
            stroke={indeterminate ? strokeColor : "var(--tone-bg-muted)"}
            strokeOpacity={indeterminate ? 0.2 : 1}
            strokeWidth={stroke}
            className={trackClassName}
          />
          {indeterminate ? (
            <circle
              cx={px / 2}
              cy={px / 2}
              r={radius}
              stroke={strokeColor}
              strokeWidth={stroke}
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={targetOffset}
              transform={`rotate(-90 ${px / 2} ${px / 2})`}
            />
          ) : (
            <motion.circle
              cx={px / 2}
              cy={px / 2}
              r={radius}
              stroke={strokeColor}
              strokeWidth={stroke}
              strokeLinecap="round"
              strokeDasharray={circumference}
              initial={reduced ? false : { strokeDashoffset: circumference }}
              animate={{ strokeDashoffset: targetOffset }}
              transition={ringTx}
              className="transition-[stroke] duration-[var(--tone-dur-sheet)]"
              transform={`rotate(-90 ${px / 2} ${px / 2})`}
            />
          )}
        </svg>
        {!isSmall && valueNode !== null && (
          <span
            style={{ fontVariantNumeric: "tabular-nums" }}
            className={toneCn(
              "tone-tabular tabular-nums pointer-events-none absolute inset-0 flex items-center justify-center leading-none font-semibold text-[var(--tone-ink)]",
              metric.labelClass,
            )}
          >
            {valueNode}
          </span>
        )}
      </span>
    );

    return (
      <div
        ref={ref}
        data-slot="progress-ring"
        role="progressbar"
        data-tone={resolvedTone}
        data-size={size}
        aria-label={label ?? (isZh ? "进度" : "Progress")}
        aria-valuemin={0}
        aria-valuemax={safeMax}
        aria-valuenow={indeterminate ? undefined : clampedValue}
        aria-valuetext={indeterminate ? (isZh ? "进行中" : "In progress") : `${roundedPct}%`}
        style={{
          fontFamily: "var(--tone-font-sans)",
          ...style,
        }}
        className={toneCn(
          "inline-flex shrink-0 items-center justify-center select-none",
          isSmall && valueNode !== null && "gap-1.5",
          className,
        )}
        {...rest}
      >
        {svgRing}
        {isSmall && valueNode !== null && (
          <span
            style={{ fontVariantNumeric: "tabular-nums" }}
            className={toneCn(
              "tone-tabular tabular-nums leading-none font-semibold text-[var(--tone-ink)]",
              children === undefined && !formatValue && "min-w-[3.5ch] text-end",
              metric.labelClass,
            )}
          >
            {valueNode}
          </span>
        )}
      </div>
    );
  },
);

ToneProgressRing.displayName = "ToneProgressRing";

export const ProgressRing = ToneProgressRing;
export type ProgressRingSize = ToneProgressRingSize;
export type ProgressRingTone = ToneProgressRingTone;
export type ProgressRingProps = ToneProgressRingProps;
