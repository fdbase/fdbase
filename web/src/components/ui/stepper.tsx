"use client";
/* @tone-ui-primitive */

import { AlertCircle } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { TONE_ICON_STROKE, ToneIconCheck } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_DRAWER,
  TONE_INSTANT_TRANSITION,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";

export type ToneStepperStepStatus = "pending" | "active" | "done" | "error";

export interface ToneStepperStep {
  id: string;
  label: string;
  meta?: string;
  description?: React.ReactNode;
  status?: ToneStepperStepStatus;
  disabled?: boolean;
}

export interface ToneStepperProps {
  steps: ReadonlyArray<ToneStepperStep>;
  currentIndex: number;
  orientation?: "horizontal" | "vertical";
  onStepClick?: (index: number) => void;
  className?: string;
}

/**
 * Multi-step workflow stepper supporting horizontal and vertical layouts with distinct
 * done, active, pending, and error visual indicators.
 */
export function ToneStepper({
  steps,
  currentIndex,
  orientation = "horizontal",
  onStepClick,
  className = "",
}: ToneStepperProps) {
  const locale = useToneLocale();
  const isZh = locale === "zh" || locale === "zh-tw";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const badgeSpringTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
  const connectorTx = resolveToneTransition(
    { duration: TONE_DURATIONS.sheet, ease: TONE_EASE_DRAWER },
    motionMode,
    TONE_INSTANT_TRANSITION,
  );

  const resolveStatus = (step: ToneStepperStep, idx: number): ToneStepperStepStatus => {
    if (step.status) return step.status;
    if (idx < currentIndex) return "done";
    if (idx === currentIndex) return "active";
    return "pending";
  };

  const renderBadge = (status: ToneStepperStepStatus, idx: number, compactMobile = false) => (
    <motion.span
      layout={!reduced}
      animate={reduced ? undefined : { scale: status === "active" ? 1.05 : 1 }}
      transition={badgeSpringTx}
      aria-hidden={status === "done" || status === "error" ? undefined : true}
      className={toneCn(
        "tone-tabular flex shrink-0 items-center justify-center rounded-full border text-[length:var(--tone-text-xs)] font-semibold transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
        compactMobile ? "h-5 w-5 sm:h-6 sm:w-6" : "h-6 w-6",
        status === "done"
          ? "border-[var(--tone-primary)] bg-[var(--tone-primary)] text-[var(--tone-ink-on-primary)]"
          : status === "active"
            ? "border-[var(--tone-primary)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] ring-[3px] ring-[var(--tone-bg-selected)]"
            : status === "error"
              ? "border-[var(--tone-danger)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]"
              : "border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)]",
      )}
    >
      {status === "done" ? (
        <span className="sr-only">{isZh ? "已完成" : "Completed"}</span>
      ) : status === "error" ? (
        <span className="sr-only">{isZh ? "出错" : "Error"}</span>
      ) : null}
      <AnimatePresence initial={false} mode="popLayout">
        {status === "done" ? (
          <motion.span
            key="done"
            initial={reduced ? false : { opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
            transition={badgeSpringTx}
            className="inline-flex items-center justify-center"
          >
            <ToneIconCheck size={12} strokeWidth={1.75} active />
          </motion.span>
        ) : status === "error" ? (
          <motion.span
            key="error"
            initial={reduced ? false : { opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
            transition={badgeSpringTx}
            className="inline-flex items-center justify-center"
          >
            <AlertCircle size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </motion.span>
        ) : (
          <motion.span
            key="index"
            initial={reduced ? false : { opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
            transition={badgeSpringTx}
            className="inline-flex items-center justify-center"
          >
            {idx + 1}
          </motion.span>
        )}
      </AnimatePresence>
    </motion.span>
  );

  if (orientation === "vertical") {
    return (
      <ol className={toneCn("m-0 flex list-none flex-col p-0", className)}>
        {steps.map((step, idx) => {
          const status = resolveStatus(step, idx);
          const clickable = Boolean(onStepClick) && !step.disabled;
          const isLast = idx === steps.length - 1;
          return (
            <li key={step.id} className="relative flex pb-5 last:pb-0">
              {!isLast && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute start-[11.25px] top-[30px] bottom-[6px] w-[1.5px] overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-border)]"
                >
                  <motion.div
                    initial={false}
                    animate={{ scaleY: idx < currentIndex ? 1 : 0 }}
                    transition={connectorTx}
                    style={{ originY: 0 }}
                    className="h-full w-full bg-[var(--tone-primary)]"
                  />
                </div>
              )}
              <button
                type="button"
                disabled={!clickable}
                aria-current={status === "active" ? "step" : undefined}
                onClick={() => clickable && onStepClick?.(idx)}
                className={toneCn(
                  "tone-focus flex min-w-0 flex-1 items-start gap-3 rounded-[var(--tone-radius-md)] text-start transition-colors duration-[var(--tone-dur-micro)]",
                  clickable ? "tone-pressable cursor-pointer active:opacity-80" : "cursor-default",
                  step.disabled && "opacity-45",
                )}
              >
                {renderBadge(status, idx)}
                <span className="min-w-0 flex-1 pt-0.5">
                  <span className="flex items-baseline justify-between gap-2">
                    <span
                      className={toneCn(
                        "text-[length:var(--tone-text-caption)] font-medium transition-colors duration-[var(--tone-dur-micro)]",
                        status === "error"
                          ? "text-[var(--tone-danger-ink)]"
                          : status === "active" || status === "done"
                            ? "text-[var(--tone-ink)]"
                            : "text-[var(--tone-ink-secondary)]",
                        clickable && "hover:text-[var(--tone-ink)]",
                      )}
                    >
                      {step.label}
                    </span>
                    {step.meta && (
                      <span className="tone-tabular shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                        {step.meta}
                      </span>
                    )}
                  </span>
                  {step.description && (
                    <span className="mt-1 block text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
                      {step.description}
                    </span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    );
  }

  return (
    <div
      className={toneCn(
        "tone-no-scrollbar flex w-full max-w-full items-start overflow-x-auto px-1 py-1.5 sm:p-1.5",
        className,
      )}
    >
      {steps.map((step, idx) => {
        const status = resolveStatus(step, idx);
        const clickable = Boolean(onStepClick) && !step.disabled;
        return (
          <React.Fragment key={step.id}>
            <button
              type="button"
              disabled={!clickable}
              aria-current={status === "active" ? "step" : undefined}
              onClick={() => clickable && onStepClick?.(idx)}
              className={toneCn(
                "tone-focus group flex shrink-0 items-start gap-1.5 rounded-[var(--tone-radius-md)] text-left sm:gap-2",
                clickable ? "tone-pressable cursor-pointer active:opacity-80" : "cursor-default",
                step.disabled && "opacity-45",
              )}
            >
              {renderBadge(status, idx, true)}
              <span className="min-w-0 pt-px sm:pt-0.5">
                <span className="flex items-baseline gap-1 sm:gap-1.5">
                  <span
                    className={toneCn(
                      "block truncate text-[length:var(--tone-text-sm)] font-medium whitespace-nowrap transition-colors duration-[var(--tone-dur-micro)] sm:text-[length:var(--tone-text-caption)]",
                      status === "error"
                        ? "text-[var(--tone-danger-ink)]"
                        : status === "active" || status === "done"
                          ? "text-[var(--tone-ink)]"
                          : "text-[var(--tone-ink-secondary)]",
                      clickable && "group-hover:text-[var(--tone-ink)]",
                    )}
                  >
                    {step.label}
                  </span>
                  {step.meta && (
                    <span className="tone-tabular shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                      {step.meta}
                    </span>
                  )}
                </span>
                {step.description && (
                  <span className="mt-0.5 block text-[length:var(--tone-text-caption)] leading-snug text-[var(--tone-ink-muted)]">
                    {step.description}
                  </span>
                )}
              </span>
            </button>
            {idx < steps.length - 1 && (
              <div className="mx-1.5 mt-2.5 h-[1.5px] min-w-[8px] flex-1 overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-border)] sm:mx-2.5 sm:mt-3 sm:min-w-[20px]">
                <motion.div
                  initial={false}
                  animate={{ scaleX: idx < currentIndex ? 1 : 0 }}
                  transition={connectorTx}
                  style={{ originX: 0 }}
                  className="h-full w-full bg-[var(--tone-primary)]"
                />
              </div>
            )}
          </React.Fragment>
        );
      })}
    </div>
  );
}

export const Stepper = ToneStepper;
export type StepperStep = ToneStepperStep;
export type StepperStepStatus = ToneStepperStepStatus;
export type StepperProps = ToneStepperProps;
