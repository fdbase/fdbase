"use client";
/* @tone-ui-primitive */

import { Meter as BaseMeter } from "@base-ui/react/meter";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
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

export interface ToneMeterProps extends Omit<React.HTMLAttributes<HTMLDivElement>, "children"> {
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
  size?: "sm" | "md" | "lg";
  /** Optional discrete segment count (2–24) creating transparent masked notches along the track. */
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
 * explicit `"usage"` / `"completion"` threshold fills, transparent masked segments (surface-agnostic),
 * RTL-safe logical threshold ticks, GPU `scaleX` fill animation, and locale-synced readout.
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
    style,
    ...rest
  },
  ref,
) {
  const locale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(locale);
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const safeSpan = max > min ? max - min : 100;
  const clamped = Math.min(max, Math.max(min, value));
  const pct = Math.round(((clamped - min) / safeSpan) * 100);
  const ratio = Math.max(0, Math.min(1, (clamped - min) / safeSpan));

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

  const trackHeight = size === "sm" ? "h-1.5" : size === "lg" ? "h-3.5" : "h-2.5";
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

  // Surface-agnostic transparent mask cuts real gaps through track & indicator on any card/popover background
  const segmentMask = React.useMemo(() => {
    if (segmentCount <= 0) return undefined;
    const step = 100 / segmentCount;
    const stops: string[] = [];
    for (let i = 0; i < segmentCount; i++) {
      const start = i * step;
      const end = (i + 1) * step;
      if (i > 0) {
        stops.push(`transparent ${start.toFixed(3)}%`);
        stops.push(`transparent calc(${start.toFixed(3)}% + 1px)`);
        stops.push(`black calc(${start.toFixed(3)}% + 1px)`);
      } else {
        stops.push(`black 0%`);
      }
      if (i < segmentCount - 1) {
        stops.push(`black calc(${end.toFixed(3)}% - 1px)`);
        stops.push(`transparent calc(${end.toFixed(3)}% - 1px)`);
      } else {
        stops.push(`black 100%`);
      }
    }
    const gradient = `linear-gradient(to right, ${stops.join(", ")})`;
    return {
      WebkitMaskImage: gradient,
      maskImage: gradient,
    } as React.CSSProperties;
  }, [segmentCount]);

  return (
    <BaseMeter.Root
      ref={ref}
      data-slot="meter"
      value={clamped}
      min={min}
      max={max}
      format={format}
      data-tone={resolvedTone}
      aria-label={!label ? (ariaLabelAttr ?? ariaLabel ?? (isZh ? "仪表" : "Meter")) : undefined}
      style={{ fontFamily: "var(--tone-font-sans)", ...style }}
      className={toneCn("w-full min-w-0 space-y-1.5", className)}
      {...rest}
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
                <ToneRollingNumber value={pct} suffix="%" decimals={0} locale={locale} />
              </span>
            ))}
        </div>
      )}
      <div className="relative w-full">
        <BaseMeter.Track
          style={segmentMask}
          className={toneCn(
            "relative w-full overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]",
            segmentCount > 0 && "rounded-[var(--tone-radius-sm)]",
            trackHeight,
          )}
        >
          <BaseMeter.Indicator
            style={{
              backgroundColor: METER_FILL_MAP[resolvedTone] ?? METER_FILL_MAP.neutral,
              width: "100%",
              transform: `scaleX(${ratio})`,
            }}
            className={toneCn(
              "h-full origin-left rtl:origin-right",
              !reduced &&
                "transition-[transform,background-color] duration-[var(--tone-dur-panel)] ease-[var(--tone-ease-out)]",
              segmentCount > 0
                ? "rounded-[var(--tone-radius-sm)]"
                : "rounded-[var(--tone-radius-pill)]",
            )}
          />
        </BaseMeter.Track>
        {normalizedThresholds.length > 0 && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0">
            {normalizedThresholds.map((t, idx) => (
              <span
                key={`${t.value}-${idx}`}
                title={t.label}
                style={{
                  insetInlineStart: `${t.pct}%`,
                  backgroundColor: METER_FILL_MAP[t.tone ?? "neutral"] ?? METER_FILL_MAP.neutral,
                }}
                className="absolute -inset-y-[3px] w-[2px] -translate-x-1/2 rounded-[var(--tone-radius-pill)] rtl:translate-x-1/2"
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
