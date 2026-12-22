"use client";
/* @tone-ui-primitive */

import { Meter as BaseMeter } from "@base-ui/react/meter";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneRollingNumber } from "@/components/ui/rolling-number";

export type ToneMeterSemanticTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "ai";

export type ToneMeterTone = ToneMeterSemanticTone | "usage" | "completion";

export interface ToneMeterThreshold {
  /** Scalar value along `[min, max]` where the precision threshold tick is placed. */
  value: number;
  tone?: ToneMeterSemanticTone;
  label?: string;
}

export interface ToneMeterProps {
  value: number;
  min?: number;
  max?: number;
  label?: string;
  showValue?: boolean;
  format?: Intl.NumberFormatOptions;
  formatValue?: (value: number, percent: number) => string;
  /**
   * Semantic fill tone (default `"neutral"`).
   * - `"usage"` (higher is critical): `>= 90%` destructive, `>= 70%` warning, `< 70%` success.
   * - `"completion"` (higher is healthier): `>= 75%` success, `40%–74%` warning, `< 40%` destructive.
   */
  tone?: ToneMeterTone;
  size?: "sm" | "md";
  /** Optional discrete segment count (2–24) creating etched hardware-gauge tick slots along the track. */
  segments?: number;
  /** Optional threshold ticks (e.g. warning at 70%, hard quota at 90%) rendered with precision markers. */
  thresholds?: ReadonlyArray<ToneMeterThreshold>;
  ariaLabel?: string;
  "aria-label"?: string;
  locale?: ToneLocale;
  className?: string;
}

const METER_FILL_MAP: Record<ToneMeterSemanticTone, string> = {
  neutral: "var(--tone-primary)",
  accent: "var(--tone-accent)",
  info: "var(--tone-info)",
  success: "var(--tone-success)",
  warning: "var(--tone-warning)",
  destructive: "var(--tone-danger)",
  ai: "var(--tone-primary)",
};

/**
 * Accessible scalar measurement gauge backed by `@base-ui/react/meter` with semantic or
 * explicit `"usage"` / `"completion"` threshold fills, discrete segments, and three-state motion.
 */
export const ToneMeter = React.forwardRef<HTMLDivElement, ToneMeterProps>(function ToneMeter(
  {
    value,
    min = 0,
    max = 100,
    label,
    showValue = true,
    format,
    formatValue,
    tone = "neutral",
    size = "md",
    segments,
    thresholds,
    ariaLabel,
    "aria-label": ariaLabelAttr,
    locale: localeProp,
    className = "",
  },
  ref,
) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const safeSpan = max > min ? max - min : 100;
  const clamped = Math.min(max, Math.max(min, value));
  const pct = Math.round(((clamped - min) / safeSpan) * 100);

  const resolvedTone: ToneMeterSemanticTone =
    tone === "usage"
      ? pct >= 90
        ? "destructive"
        : pct >= 70
          ? "warning"
          : "success"
      : tone === "completion"
        ? pct >= 75
          ? "success"
          : pct >= 40
            ? "warning"
            : "destructive"
        : tone;

  const trackHeight = size === "sm" ? "h-1.5" : "h-2.5";
  const segmentCount =
    segments !== undefined && Number.isFinite(segments)
      ? Math.max(2, Math.min(24, Math.round(segments)))
      : 0;
  const normalizedThresholds = React.useMemo(
    () =>
      (thresholds ?? [])
        .map((t) => ({
          ...t,
          pct: Math.min(100, Math.max(0, ((t.value - min) / safeSpan) * 100)),
        }))
        .filter((t) => t.pct > 0 && t.pct < 100),
    [thresholds, min, safeSpan],
  );
  const labeledThresholds = normalizedThresholds.filter((t) => Boolean(t.label));

  return (
    <BaseMeter.Root
      ref={ref}
      value={clamped}
      min={min}
      max={max}
      format={format}
      data-tone={resolvedTone}
      aria-label={!label ? (ariaLabelAttr ?? ariaLabel ?? (isZh ? "仪表" : "Meter")) : undefined}
      style={{ fontFamily: "var(--tone-font-sans)" }}
      className={toneCn("w-full min-w-0 space-y-1.5", className)}
    >
      {(label || showValue) && (
        <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-sm)]">
          {label ? (
            <BaseMeter.Label className="truncate font-medium text-[var(--tone-ink-secondary)]">
              {label}
            </BaseMeter.Label>
          ) : (
            <span />
          )}
          {showValue &&
            (formatValue ? (
              <span className="tone-tabular shrink-0 font-semibold text-[var(--tone-ink)]">
                {formatValue(clamped, pct)}
              </span>
            ) : format ? (
              <BaseMeter.Value className="tone-tabular shrink-0 font-semibold text-[var(--tone-ink)]" />
            ) : (
              <span className="inline-flex shrink-0 items-center font-semibold text-[var(--tone-ink)]">
                <BaseMeter.Value className="sr-only" />
                <ToneRollingNumber value={pct} suffix="%" decimals={0} />
              </span>
            ))}
        </div>
      )}
      <div className="relative w-full">
        <BaseMeter.Track
          className={toneCn(
            "relative w-full overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]",
            segmentCount > 0 && "rounded-[var(--tone-radius-sm)]",
            trackHeight,
          )}
        >
          <BaseMeter.Indicator
            style={{ backgroundColor: METER_FILL_MAP[resolvedTone] ?? METER_FILL_MAP.neutral }}
            className={toneCn(
              "h-full",
              !reduced &&
                "transition-[width,background-color] duration-[var(--tone-dur-panel)] ease-[var(--tone-ease-out)]",
              segmentCount > 0
                ? "rounded-[var(--tone-radius-sm)]"
                : "rounded-[var(--tone-radius-pill)]",
            )}
          />
          {segmentCount > 0 && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-0">
              {Array.from({ length: segmentCount - 1 }, (_, i) => (
                <span
                  key={i}
                  style={{ left: `${((i + 1) / segmentCount) * 100}%` }}
                  className="absolute inset-y-0 w-[2px] -translate-x-1/2 bg-[var(--tone-bg-surface)]"
                />
              ))}
            </div>
          )}
        </BaseMeter.Track>
        {normalizedThresholds.length > 0 && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0">
            {normalizedThresholds.map((t, idx) => (
              <span
                key={`${t.value}-${idx}`}
                title={t.label}
                style={{
                  left: `${t.pct}%`,
                  backgroundColor: METER_FILL_MAP[t.tone ?? "neutral"] ?? METER_FILL_MAP.neutral,
                }}
                className="absolute -inset-y-[2px] w-[1.5px] -translate-x-1/2 rounded-[var(--tone-radius-pill)] ring-1 ring-[var(--tone-bg-surface)]"
              />
            ))}
          </div>
        )}
      </div>
      {labeledThresholds.length > 0 && (
        <div className="flex flex-wrap items-center justify-end gap-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {labeledThresholds.map((t, idx) => (
            <span key={`${t.value}-${idx}`} className="tone-tabular inline-flex items-center gap-1">
              <span
                aria-hidden="true"
                style={{
                  backgroundColor: METER_FILL_MAP[t.tone ?? "neutral"] ?? METER_FILL_MAP.neutral,
                }}
                className="h-2.5 w-[2px] shrink-0 rounded-[var(--tone-radius-pill)]"
              />
              <span>{t.label}</span>
            </span>
          ))}
        </div>
      )}
    </BaseMeter.Root>
  );
});

ToneMeter.displayName = "ToneMeter";

export const Meter = ToneMeter;
export type MeterProps = ToneMeterProps;
export type MeterTone = ToneMeterTone;
export type MeterThreshold = ToneMeterThreshold;
