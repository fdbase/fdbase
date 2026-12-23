"use client";
/* @tone-ui-primitive */

import { ArrowDownRight, ArrowUpRight, Check, Minus } from "lucide-react";
import { m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import {
  isToneZhLocale,
  formatToneNumber,
  sanitizeToneSafeHref,
  type ToneLocale,
} from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_INSTANT_TRANSITION,
} from "@/lib/tone-motion";
import { isImeComposing, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneCard, type ToneCardVariant } from "@/components/ui/card";
import { ToneRollingNumber } from "@/components/ui/rolling-number";
import { ToneSkeleton } from "@/components/ui/skeleton";

export interface ToneKpiCardTarget {
  current: number;
  goal: number;
  label?: string;
  showPercent?: boolean;
}

export interface ToneKpiCardSecondaryMetric {
  label: string;
  value: React.ReactNode;
}

export interface ToneKpiCardProps {
  label: string;
  value: number | string;
  prefix?: string;
  suffix?: string;
  decimals?: number;
  delta?: string;
  /** Semantic delta direction (`"destructive"` canonical; `"danger"` kept as backward-compatible alias). */
  deltaTone?: "success" | "destructive" | "danger" | "neutral";
  /** Optional concise comparison subtitle (e.g. `"vs last 30d"`). */
  comparison?: string;
  /** Optional mini trend values rendered as a precision SVG sparkline. */
  sparkline?: ReadonlyArray<number>;
  /** Optional opt-in <= 220ms draw animation for the KPI sparkline (default `false` so dense grids stay calm). */
  sparklineAnimate?: boolean;
  icon?: React.ReactNode;
  /** Optional status slot rendered in the top-right header (e.g. a `ToneBadge`). */
  status?: React.ReactNode;
  /** Optional goal progress bar (4px precision track + tabular target readout). */
  target?: ToneKpiCardTarget;
  /** Optional secondary comparison metric row rendered beneath the primary KPI. */
  secondaryMetric?: ToneKpiCardSecondaryMetric;
  /** Optional footer slot rendered beneath a hairline divider. */
  footer?: React.ReactNode;
  /** Optional click drill-down handler (enables interactive card affordance & keyboard activation). */
  onClick?: () => void;
  /** Optional navigation drill-down link (renders the card as an accessible anchor). */
  href?: string;
  /** Visual emphasis: `"default"` dashboard card or `"hero"` architectural light-weight telemetry readout. */
  appearance?: "default" | "hero";
  /** Optional card surface variant (`"default"` paper card or `"subtle"` nested fill). */
  variant?: ToneCardVariant;
  animateNumber?: boolean;
  loading?: boolean;
  locale?: ToneLocale;
  className?: string;
}

export const ToneKpiCard = React.forwardRef<HTMLElement, ToneKpiCardProps>(function ToneKpiCard(
  {
    label,
    value,
    prefix,
    suffix,
    decimals,
    delta,
    deltaTone = "success",
    comparison,
    sparkline,
    sparklineAnimate = false,
    icon,
    status,
    target,
    secondaryMetric,
    footer,
    onClick,
    href,
    appearance = "default",
    variant = "default",
    animateNumber = true,
    loading = false,
    locale: localeProp,
    className = "",
  },
  ref,
) {
  const locale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(locale);
  const sparkId = React.useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const isNegativeTone = deltaTone === "destructive" || deltaTone === "danger";

  const deltaInkClass = isNegativeTone
    ? "text-[var(--tone-danger-ink)]"
    : deltaTone === "neutral"
      ? "text-[var(--tone-ink-muted)]"
      : "text-[var(--tone-ink-secondary)]";

  const deltaIconClass = isNegativeTone
    ? "text-[var(--tone-danger)]"
    : deltaTone === "neutral"
      ? "text-[var(--tone-ink-faint)]"
      : "text-[var(--tone-ink-secondary)]";

  const trimmedDelta = delta?.trim() ?? "";
  const DeltaIcon =
    trimmedDelta.startsWith("-") || trimmedDelta.startsWith("−")
      ? ArrowDownRight
      : trimmedDelta.startsWith("+")
        ? ArrowUpRight
        : isNegativeTone
          ? ArrowDownRight
          : deltaTone === "neutral"
            ? Minus
            : ArrowUpRight;

  const sparkStroke = isNegativeTone
    ? "var(--tone-danger)"
    : deltaTone === "neutral"
      ? "var(--tone-ink-muted)"
      : "var(--tone-ink)";

  const dotBackingVar = variant === "subtle" ? "var(--tone-bg-subtle)" : "var(--tone-bg-card)";

  const sparkGeometry = React.useMemo(() => {
    if (!sparkline || sparkline.length < 2) return null;
    const min = Math.min(...sparkline);
    const max = Math.max(...sparkline);
    const isFlat = max === min;
    const span = isFlat ? 1 : max - min;
    const w = 96;
    const h = 28;
    const pad = 2;
    const pts = sparkline.map((v, i) => {
      const x = pad + (i / (sparkline.length - 1)) * (w - pad * 2);
      const y = isFlat ? h / 2 : h - pad - ((v - min) / span) * (h - pad * 2);
      return { x, y, coord: `${x.toFixed(1)},${y.toFixed(1)}` };
    });
    const linePath = `M ${pts.map((p) => p.coord).join(" L ")}`;
    const areaPath = `${linePath} L ${(w - pad).toFixed(1)},${h} L ${pad},${h} Z`;
    const lastPt = pts[pts.length - 1]!;
    return { w, h, linePath, areaPath, lastPt };
  }, [sparkline]);

  const targetMetrics = React.useMemo(() => {
    if (!target) return null;
    const safeCurrent = Number.isFinite(target.current) ? target.current : 0;
    const safeGoal = Number.isFinite(target.goal) && target.goal > 0 ? target.goal : 0;
    const rawPct = safeGoal > 0 ? (safeCurrent / safeGoal) * 100 : 0;
    const clampedPct = Math.max(0, Math.min(100, rawPct));
    const reached = safeGoal > 0 && safeCurrent >= safeGoal;
    return {
      current: safeCurrent,
      goal: safeGoal,
      rawPct,
      clampedPct,
      reached,
      showPercent: target.showPercent ?? true,
    };
  }, [target]);

  if (loading) {
    return (
      <ToneCard
        ref={ref as React.Ref<HTMLDivElement>}
        variant={variant}
        data-slot="kpi-card"
        role="status"
        aria-busy="true"
        aria-label={isZh ? `${label} 加载中` : `Loading ${label}`}
        className={toneCn("space-y-3 p-[var(--tone-card-p)]", className)}
      >
        <span className="sr-only">{isZh ? "加载中…" : "Loading…"}</span>
        <div className="flex items-center justify-between gap-2">
          <ToneSkeleton className="h-3.5 w-24 rounded-[var(--tone-radius-sm)]" />
          <ToneSkeleton className="h-4 w-4 rounded-[var(--tone-radius-sm)]" />
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <ToneSkeleton className="h-7 w-28 rounded-[var(--tone-radius-sm)]" />
          <ToneSkeleton className="h-5 w-14 rounded-[var(--tone-radius-sm)]" />
        </div>
        {target && <ToneSkeleton className="h-1 w-full rounded-[var(--tone-radius-pill)]" />}
        {(secondaryMetric || footer) && (
          <ToneSkeleton className="h-3.5 w-3/4 rounded-[var(--tone-radius-sm)]" />
        )}
      </ToneCard>
    );
  }

  const isInteractive = Boolean(href || onClick);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!onClick || e.target !== e.currentTarget || isImeComposing(e)) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onClick();
    }
  };

  const staticFormatted =
    typeof value === "number"
      ? `${prefix ?? ""}${formatToneNumber(value, { locale, decimals, fallback: "—" })}${suffix ?? ""}`
      : `${prefix ?? ""}${value}${suffix ?? ""}`;

  const innerContent = (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-muted)]">
          {label}
        </span>
        {(status || icon || isInteractive) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {status}
            {icon && <span className="shrink-0 text-[var(--tone-ink-faint)]">{icon}</span>}
            {isInteractive && (
              <ArrowUpRight
                size={13}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
                className={toneCn(
                  "tone-rtl-flip shrink-0 text-[var(--tone-ink-faint)] group-hover/kpi:text-[var(--tone-ink)] group-focus-visible/kpi:text-[var(--tone-ink)]",
                  !reduced &&
                    "transition-transform duration-[var(--tone-dur-micro)] group-hover/kpi:translate-x-0.5 group-hover/kpi:-translate-y-0.5 rtl:group-hover/kpi:-translate-x-0.5",
                )}
              />
            )}
          </div>
        )}
      </div>

      <div
        style={{ fontFamily: "var(--tone-font-sans)" }}
        className="tone-tabular mt-2 flex items-end justify-between gap-3"
      >
        <div className="min-w-0">
          <span
            className={toneCn(
              "block leading-none text-[var(--tone-ink)]",
              appearance === "hero"
                ? "tone-telemetry-num text-[clamp(2.25rem,1.9rem+1.4vw,3.25rem)]"
                : "text-[length:var(--tone-text-2xl)] font-semibold tracking-[var(--tone-tracking-display)]",
            )}
          >
            {animateNumber ? (
              <ToneRollingNumber
                value={value}
                prefix={prefix}
                suffix={suffix}
                decimals={decimals}
                locale={locale}
              />
            ) : (
              staticFormatted
            )}
          </span>
          {(delta || comparison) && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {delta && (
                <span
                  data-slot="kpi-delta"
                  data-tone={isNegativeTone ? "destructive" : deltaTone}
                  className={toneCn(
                    "tone-tabular inline-flex items-center gap-0.5 text-[length:var(--tone-text-sm)] leading-none font-medium",
                    deltaInkClass,
                  )}
                >
                  <DeltaIcon
                    size={13}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    aria-hidden="true"
                    className={toneCn("shrink-0", deltaIconClass)}
                  />
                  <span>{delta}</span>
                </span>
              )}
              {comparison && (
                <span className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {comparison}
                </span>
              )}
            </div>
          )}
        </div>

        {sparkGeometry && (
          <svg
            width={sparkGeometry.w}
            height={sparkGeometry.h}
            viewBox={`0 0 ${sparkGeometry.w} ${sparkGeometry.h}`}
            fill="none"
            aria-hidden="true"
            className="shrink-0 overflow-visible"
          >
            <defs>
              <linearGradient id={`kpi-sp-${sparkId}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={sparkStroke} stopOpacity="0.24" />
                <stop offset="100%" stopColor={sparkStroke} stopOpacity="0" />
              </linearGradient>
            </defs>
            <path d={sparkGeometry.areaPath} fill={`url(#kpi-sp-${sparkId})`} />
            <motion.path
              d={sparkGeometry.linePath}
              stroke={sparkStroke}
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              initial={sparklineAnimate && !reduced ? { pathLength: 0 } : { pathLength: 1 }}
              animate={{ pathLength: 1 }}
              transition={
                sparklineAnimate
                  ? resolveToneTransition(
                      { duration: TONE_DURATIONS.surface, ease: TONE_EASE_OUT },
                      motionMode,
                      TONE_INSTANT_TRANSITION,
                    )
                  : TONE_INSTANT_TRANSITION
              }
            />
            <circle
              cx={sparkGeometry.lastPt.x}
              cy={sparkGeometry.lastPt.y}
              r={2.2}
              fill={sparkStroke}
              stroke={dotBackingVar}
              strokeWidth={1.2}
            />
          </svg>
        )}
      </div>

      {targetMetrics && (
        <div className="mt-3 space-y-1.5">
          <div className="tone-tabular flex items-baseline justify-between gap-2 text-[length:var(--tone-text-sm)]">
            <span className="truncate text-[var(--tone-ink-muted)]">
              {target?.label ??
                `${formatToneNumber(targetMetrics.current, { locale })} / ${formatToneNumber(targetMetrics.goal, { locale })}`}
            </span>
            <span className="shrink-0 font-medium text-[var(--tone-ink-secondary)]">
              {target?.label && (
                <span className="me-1.5 text-[var(--tone-ink-muted)]">
                  {formatToneNumber(targetMetrics.current, { locale })} /{" "}
                  {formatToneNumber(targetMetrics.goal, { locale })}
                </span>
              )}
              {targetMetrics.showPercent && (
                <span className="inline-flex items-center gap-1 font-semibold text-[var(--tone-ink)]">
                  {targetMetrics.reached && (
                    <Check
                      size={12}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      aria-hidden="true"
                      className="shrink-0 text-[var(--tone-ink-secondary)]"
                    />
                  )}
                  {Math.round(targetMetrics.rawPct)}%
                </span>
              )}
            </span>
          </div>
          <div
            role="progressbar"
            aria-valuenow={Math.round(targetMetrics.clampedPct)}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={target?.label ?? (isZh ? `${label} 进度` : `${label} progress`)}
            className="h-1 w-full overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]"
          >
            <div
              style={{
                transform: `scaleX(${targetMetrics.clampedPct / 100})`,
                backgroundColor: "var(--tone-primary)",
              }}
              className={toneCn(
                "h-full w-full origin-left rounded-[var(--tone-radius-pill)] rtl:origin-right",
                !reduced &&
                  "transition-transform duration-[var(--tone-dur-surface)] ease-[var(--tone-ease-out)]",
              )}
            />
          </div>
        </div>
      )}

      {secondaryMetric && (
        <div className="mt-3 flex items-baseline justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2.5 text-[length:var(--tone-text-sm)]">
          <span className="truncate text-[var(--tone-ink-muted)]">{secondaryMetric.label}</span>
          <span className="tone-tabular shrink-0 font-medium text-[var(--tone-ink-secondary)]">
            {secondaryMetric.value}
          </span>
        </div>
      )}

      {footer && (
        <div className="mt-3 border-t border-[var(--tone-border-subtle)] pt-2.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {footer}
        </div>
      )}
    </>
  );

  const safeHref = sanitizeToneSafeHref(href);
  if (safeHref) {
    return (
      <a
        ref={ref as React.Ref<HTMLAnchorElement>}
        href={safeHref}
        onClick={onClick}
        data-slot="kpi-card"
        data-variant={variant}
        data-interactive="true"
        className={toneCn(
          "tone-card group/kpi tone-focus tone-hover-card tone-pressable tone-press-card block min-w-0 cursor-pointer p-[var(--tone-card-p)] text-[var(--tone-ink)] no-underline",
          variant === "subtle" && "tone-card-subtle",
          className,
        )}
      >
        {innerContent}
      </a>
    );
  }

  if (onClick) {
    return (
      <ToneCard
        ref={ref as React.Ref<HTMLDivElement>}
        variant={variant}
        interactive
        data-slot="kpi-card"
        role="button"
        tabIndex={0}
        onClick={onClick}
        onKeyDown={handleKeyDown}
        className={toneCn("group/kpi tone-focus p-[var(--tone-card-p)]", className)}
      >
        {innerContent}
      </ToneCard>
    );
  }

  return (
    <ToneCard
      ref={ref as React.Ref<HTMLDivElement>}
      variant={variant}
      data-slot="kpi-card"
      className={toneCn("p-[var(--tone-card-p)]", className)}
    >
      {innerContent}
    </ToneCard>
  );
});

ToneKpiCard.displayName = "ToneKpiCard";

export const KpiCard = ToneKpiCard;
export type KpiCardProps = ToneKpiCardProps;
