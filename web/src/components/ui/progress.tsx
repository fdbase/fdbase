"use client";
/* @tone-ui-primitive */

import { Progress as BaseProgress } from "@base-ui/react/progress";
import { motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_INSTANT_TRANSITION,
} from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneRollingNumber } from "@/components/ui/rolling-number";

export type ToneProgressTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "destructive"
  | "ai";

export interface ToneProgressProps extends React.HTMLAttributes<HTMLDivElement> {
  value?: number;
  max?: number;
  indeterminate?: boolean;
  tone?: ToneProgressTone;
  size?: "sm" | "md";
  label?: string;
  showValue?: boolean;
  ariaLabel?: string;
  locale?: ToneLocale;
  className?: string;
}

const PROGRESS_FILL_MAP: Record<ToneProgressTone, string> = {
  neutral: "var(--tone-primary)",
  accent: "var(--tone-accent)",
  info: "var(--tone-info)",
  success: "var(--tone-success)",
  warning: "var(--tone-warning)",
  destructive: "var(--tone-danger)",
  ai: "var(--tone-primary)",
};

export const ToneProgress = React.forwardRef<HTMLDivElement, ToneProgressProps>(
  function ToneProgress(
    {
      value = 0,
      max = 100,
      indeterminate = false,
      tone = "neutral",
      size = "sm",
      label,
      showValue = false,
      ariaLabel,
      "aria-label": ariaLabelAttr,
      locale: localeProp,
      className = "",
      ...rest
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = locale === "zh";
    const motionMode = useToneMotionMode();
    const reduced = motionMode !== "normal";
    const barTx = resolveToneTransition(
      { duration: TONE_DURATIONS.roll, ease: TONE_EASE_DRAWER },
      motionMode,
      TONE_INSTANT_TRANSITION,
    );
    const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0;
    const fill = PROGRESS_FILL_MAP[tone] ?? PROGRESS_FILL_MAP.neutral;
    const resolvedAriaLabel = label ?? ariaLabelAttr ?? ariaLabel ?? (isZh ? "进度" : "Progress");

    return (
      <BaseProgress.Root
        ref={ref}
        value={indeterminate ? null : Math.round(pct)}
        max={100}
        aria-label={resolvedAriaLabel}
        data-tone={tone}
        data-indeterminate={indeterminate ? "true" : undefined}
        className={toneCn("w-full min-w-0 space-y-1.5", className)}
        {...rest}
      >
        {(label || (showValue && !indeterminate)) && (
          <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-sm)]">
            {label ? (
              <BaseProgress.Label className="truncate font-medium text-[var(--tone-ink-secondary)]">
                {label}
              </BaseProgress.Label>
            ) : (
              <span />
            )}
            {showValue && !indeterminate && (
              <ToneRollingNumber
                value={Math.round(pct)}
                suffix="%"
                decimals={0}
                className="tone-tabular shrink-0 font-semibold text-[var(--tone-ink)]"
              />
            )}
          </div>
        )}
        <BaseProgress.Track
          className={`relative w-full overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)] ${
            size === "md" ? "h-2.5" : "h-1.5"
          }`}
        >
          {indeterminate ? (
            reduced ? (
              <BaseProgress.Indicator
                style={{ backgroundColor: fill, opacity: 0.65, width: "40%" }}
                className="mx-auto h-full rounded-[var(--tone-radius-pill)]"
              />
            ) : (
              <BaseProgress.Indicator
                render={
                  <motion.div
                    initial={{ x: "-100%" }}
                    animate={{ x: "320%" }}
                    transition={{
                      duration: 1.45,
                      repeat: Infinity,
                      ease: TONE_EASE_DRAWER,
                    }}
                  />
                }
                style={{ backgroundColor: fill, width: "34%" }}
                className="h-full rounded-[var(--tone-radius-pill)]"
              />
            )
          ) : (
            <BaseProgress.Indicator
              render={
                <motion.div
                  initial={reduced ? false : { scaleX: 0 }}
                  animate={{ scaleX: pct / 100 }}
                  transition={barTx}
                />
              }
              style={{
                backgroundColor: fill,
                width: "100%",
                transformOrigin: "left center",
              }}
              className="h-full rounded-[var(--tone-radius-pill)] transition-colors duration-[var(--tone-dur-sheet)]"
            />
          )}
        </BaseProgress.Track>
      </BaseProgress.Root>
    );
  },
);

ToneProgress.displayName = "ToneProgress";

export const Progress = ToneProgress;
export type ProgressProps = ToneProgressProps;
export type ProgressTone = ToneProgressTone;
