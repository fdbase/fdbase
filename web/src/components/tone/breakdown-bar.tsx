"use client";

/* @tone-ui-primitive */

import { toneCn } from "@/lib/tone-cn";
import { formatToneNumber, type ToneLocale } from "@/lib/tone-format";
import {
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_INSTANT_TRANSITION,
  TONE_REDUCED_TRANSITION,
  TONE_STAGGER,
  toneStaggerDelay,
} from "@/lib/tone-motion";
import { isImeComposing, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { m as motion } from "motion/react";
import * as React from "react";

const CHART_COLOR_VARS = [
  "var(--tone-chart-1)",
  "var(--tone-chart-2)",
  "var(--tone-chart-3)",
  "var(--tone-chart-4)",
  "var(--tone-chart-5)",
  "var(--tone-chart-6)",
  "var(--tone-chart-7)",
  "var(--tone-chart-8)",
] as const;

const getChartColorVar = (i: number, override?: string) =>
  override ?? CHART_COLOR_VARS[i % CHART_COLOR_VARS.length];

export interface ToneBreakdownSegment {
  id: string;
  label: string;
  value: number;
  colorVar?: string;
  /** Optional concise secondary annotation shown in the legend */
  detail?: string;
}

export interface ToneBreakdownBarProps {
  segments: ReadonlyArray<ToneBreakdownSegment>;
  /** Optional target total for milestone progress (defaults to sum of positive segment values) */
  total?: number;
  /** Optional header title rendered above the segmented track */
  title?: React.ReactNode;
  /** Display formatted total (or `sum / total` in milestone mode) at top-right (default `true`) */
  showTotal?: boolean;
  /** Bar track height in px (default `10`) */
  height?: number;
  /** Display compact interactive dot-legend below the bar (default `true`) */
  showLegend?: boolean;
  /** Display percentage share beside each legend item (default `true`) */
  showPercent?: boolean;
  valueFormatter?: (value: number) => string;
  /** Controlled active/selected segment id */
  activeId?: string | null;
  onActiveChange?: (id: string | null) => void;
  onSelect?: (segment: ToneBreakdownSegment) => void;
  ariaLabel?: string;
  emptyLabel?: string;
  locale?: ToneLocale;
  className?: string;
}

export function ToneBreakdownBar({
  segments,
  total,
  title,
  showTotal = true,
  height = 10,
  showLegend = true,
  showPercent = true,
  valueFormatter,
  activeId: controlledActiveId,
  onActiveChange,
  onSelect,
  ariaLabel,
  emptyLabel,
  locale: localeProp,
  className = "",
}: ToneBreakdownBarProps) {
  const activeLocale = useToneLocale(localeProp);
  const isZh = activeLocale === "zh" || activeLocale === "zh-tw";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";

  const [hoveredId, setHoveredId] = React.useState<string | null>(null);
  const [uncontrolledActiveId, setUncontrolledActiveId] = React.useState<string | null>(null);
  const segmentRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const selectedId = controlledActiveId !== undefined ? controlledActiveId : uncontrolledActiveId;
  const highlightedId = hoveredId ?? selectedId;

  const fmt = React.useCallback(
    (v: number) =>
      valueFormatter ? valueFormatter(v) : formatToneNumber(v, { locale: activeLocale }),
    [valueFormatter, activeLocale],
  );

  const normalized = React.useMemo(
    () =>
      segments.map((seg, idx) => ({
        ...seg,
        safeValue: Number.isFinite(seg.value) ? Math.max(0, seg.value) : 0,
        color: getChartColorVar(idx, seg.colorVar),
      })),
    [segments],
  );

  const sum = normalized.reduce((acc, s) => acc + s.safeValue, 0);
  const hasMilestoneTarget = total !== undefined && Number.isFinite(total) && total > sum;
  const denominator = hasMilestoneTarget ? total : sum;

  if (!normalized.length || denominator <= 0) {
    return (
      <div
        data-slot="tone-breakdown-bar"
        role="img"
        aria-label={ariaLabel ?? (isZh ? "占比条形图" : "Breakdown bar")}
        className={toneCn(
          "flex min-h-[68px] w-full items-center justify-center rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-4 py-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]",
          className,
        )}
      >
        {emptyLabel ?? (isZh ? "暂无数据" : "No data")}
      </div>
    );
  }

  const interactiveSegments = normalized.filter((s) => s.safeValue > 0);
  const activeSegment =
    highlightedId !== null ? (normalized.find((s) => s.id === highlightedId) ?? null) : null;

  const setActive = (nextId: string | null) => {
    if (controlledActiveId === undefined) {
      setUncontrolledActiveId(nextId);
    }
    onActiveChange?.(nextId);
  };

  const handleSegmentClick = (seg: (typeof normalized)[number]) => {
    const next = selectedId === seg.id ? null : seg.id;
    setActive(next);
    onSelect?.(seg);
  };

  const handleSegmentKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (isImeComposing(e)) return;
    const n = interactiveSegments.length;
    if (!n) return;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      const next = (idx + 1) % n;
      setActive(interactiveSegments[next]?.id ?? null);
      segmentRefs.current[next]?.focus();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      const prev = (idx - 1 + n) % n;
      setActive(interactiveSegments[prev]?.id ?? null);
      segmentRefs.current[prev]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      setActive(interactiveSegments[0]?.id ?? null);
      segmentRefs.current[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      setActive(interactiveSegments[n - 1]?.id ?? null);
      segmentRefs.current[n - 1]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setHoveredId(null);
      setActive(null);
    }
  };

  const formatShare = (v: number) => {
    const ratio = denominator > 0 ? v / denominator : 0;
    return formatToneNumber(ratio, {
      locale: activeLocale,
      percent: true,
      decimals: ratio > 0 && ratio < 0.1 ? 1 : 0,
    });
  };

  const showHeader = Boolean(title || showTotal || activeSegment);

  return (
    <div
      data-slot="tone-breakdown-bar"
      className={toneCn("w-full space-y-3", className)}
      onMouseLeave={() => setHoveredId(null)}
    >
      {showHeader && (
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div
            style={{ fontSize: "var(--tone-text-caption)" }}
            className="min-w-0 font-medium text-[var(--tone-ink)]"
          >
            {title}
          </div>

          <div
            aria-live="polite"
            style={{ fontSize: "var(--tone-text-sm)", fontFamily: "var(--tone-font-sans)" }}
            className="tone-tabular flex items-center gap-2 text-[var(--tone-ink-muted)]"
          >
            {activeSegment ? (
              <>
                <span
                  aria-hidden="true"
                  style={{ backgroundColor: activeSegment.color }}
                  className="inline-block h-2 w-2 shrink-0 rounded-full"
                />
                <span className="font-medium text-[var(--tone-ink)]">{activeSegment.label}</span>
                <span>{fmt(activeSegment.safeValue)}</span>
                <span className="text-[var(--tone-ink-faint)]">
                  {formatShare(activeSegment.safeValue)}
                </span>
              </>
            ) : (
              showTotal && (
                <span className="font-medium text-[var(--tone-ink-secondary)]">
                  {hasMilestoneTarget
                    ? `${fmt(sum)} / ${fmt(denominator)} (${formatShare(sum)})`
                    : fmt(sum)}
                </span>
              )
            )}
          </div>
        </div>
      )}

      {/* Segmented Horizontal Proportion Track */}
      <div
        role="group"
        aria-label={ariaLabel ?? (isZh ? "分段占比条" : "Segmented breakdown bar")}
        style={{ height }}
        className="flex w-full items-stretch gap-[2px] overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]"
      >
        {interactiveSegments.map((seg, idx) => {
          const widthPct = (seg.safeValue / denominator) * 100;
          const isSelected = selectedId === seg.id;
          const isDimmed = highlightedId !== null && highlightedId !== seg.id;
          const shareText = formatShare(seg.safeValue);
          return (
            <motion.button
              key={seg.id}
              ref={(el) => {
                segmentRefs.current[idx] = el;
              }}
              type="button"
              aria-pressed={isSelected}
              aria-label={`${seg.label}: ${fmt(seg.safeValue)} (${shareText})`}
              onMouseEnter={() => setHoveredId(seg.id)}
              onFocus={() => setHoveredId(seg.id)}
              onBlur={() => setHoveredId((cur) => (cur === seg.id ? null : cur))}
              onClick={() => handleSegmentClick(seg)}
              onKeyDown={(e) => handleSegmentKeyDown(e, idx)}
              initial={reduced ? undefined : { scaleX: 0 }}
              animate={{ scaleX: 1, opacity: isDimmed ? 0.32 : 1 }}
              transition={
                motionMode === "instant"
                  ? TONE_INSTANT_TRANSITION
                  : motionMode === "reduced"
                    ? {
                        scaleX: TONE_INSTANT_TRANSITION,
                        opacity: TONE_REDUCED_TRANSITION,
                      }
                    : {
                        scaleX: {
                          duration: TONE_DURATIONS.spring,
                          delay: toneStaggerDelay(idx, TONE_STAGGER.tight, TONE_STAGGER.maxTotal),
                          ease: TONE_EASE_OUT,
                        },
                        opacity: {
                          duration: TONE_DURATIONS.micro,
                          delay: 0,
                          ease: TONE_EASE_OUT,
                        },
                      }
              }
              style={{
                width: `${widthPct}%`,
                backgroundColor: seg.color,
              }}
              className="tone-focus h-full min-w-[4px] shrink-0 origin-left cursor-pointer border-0 p-0 first:rounded-s-[var(--tone-radius-pill)] last:rounded-e-[var(--tone-radius-pill)] rtl:origin-right"
            />
          );
        })}
      </div>

      {/* Compact Dot Legend */}
      {showLegend && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          {normalized.map((seg) => {
            const isSelected = selectedId === seg.id;
            const isHighlighted = highlightedId === seg.id;
            const isDimmed = highlightedId !== null && !isHighlighted;
            return (
              <button
                key={seg.id}
                type="button"
                aria-pressed={isSelected}
                onMouseEnter={() => setHoveredId(seg.id)}
                onMouseLeave={() => setHoveredId((cur) => (cur === seg.id ? null : cur))}
                onFocus={() => setHoveredId(seg.id)}
                onBlur={() => setHoveredId((cur) => (cur === seg.id ? null : cur))}
                onClick={() => handleSegmentClick(seg)}
                style={{ fontSize: "var(--tone-text-sm)", fontFamily: "var(--tone-font-sans)" }}
                className={`tone-focus tone-tap-highlight-none tone-touch-target inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-md)] px-2 py-1 transition-colors duration-[var(--tone-dur-micro)] ${
                  isSelected
                    ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                    : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]"
                } ${isDimmed ? "opacity-55" : "opacity-100"}`}
              >
                <span
                  aria-hidden="true"
                  style={{ backgroundColor: seg.color }}
                  className="inline-block h-2 w-2 shrink-0 rounded-full"
                />
                <span className="font-medium text-[var(--tone-ink)]">{seg.label}</span>
                <span className="tone-tabular text-[var(--tone-ink-muted)]">
                  {fmt(seg.safeValue)}
                </span>
                {showPercent && (
                  <span className="tone-tabular text-[var(--tone-ink-faint)]">
                    {seg.detail ?? formatShare(seg.safeValue)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
