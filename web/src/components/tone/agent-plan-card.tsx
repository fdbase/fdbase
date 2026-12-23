"use client";

/* @tone-ui-primitive */

import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_EXIT,
  TONE_EASE_OUT,
  TONE_INSTANT_TRANSITION,
  TONE_REDUCED_TRANSITION,
  TONE_SPRING_GENTLE,
  TONE_SPRING_TACTILE,
} from "@/lib/tone-motion";
import { isImeComposing, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { Layers, Plus, Trash2 } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";

export type TonePlanStepStatus = "pending" | "in_progress" | "done" | "skipped";

export interface ToneAgentPlanStep {
  id: string;
  title: string;
  detail?: string;
  status: TonePlanStepStatus;
}

export interface ToneAgentPlanCardProps {
  title?: string;
  steps: ReadonlyArray<ToneAgentPlanStep>;
  onToggleStep?: (id: string) => void;
  onAddStep?: (title: string) => void;
  onRemoveStep?: (id: string) => void;
  editable?: boolean;
  locale?: ToneLocale;
  className?: string;
}

export function ToneAgentPlanCard({
  title,
  steps,
  onToggleStep,
  onAddStep,
  onRemoveStep,
  editable = false,
  locale: localeProp,
  className = "",
}: ToneAgentPlanCardProps) {
  const activeLocale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(activeLocale);
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const [newStepTitle, setNewStepTitle] = React.useState("");

  const doneCount = steps.filter((s) => s.status === "done").length;
  const pct = steps.length > 0 ? Math.round((doneCount / steps.length) * 100) : 0;

  const submitNewStep = () => {
    const t = newStepTitle.trim();
    if (!t || !onAddStep) return;
    onAddStep(t);
    setNewStepTitle("");
  };

  return (
    <div
      data-slot="tone-agent-plan-card"
      className={toneCn(
        "overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
        className,
      )}
    >
      {/* Header + Hairline Progress */}
      <div className="space-y-2.5 border-b border-[var(--tone-border)] px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <Layers
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className="shrink-0 text-[var(--tone-ink-muted)]"
            />
            <span
              style={{ fontSize: "var(--tone-text-caption)" }}
              className="truncate font-semibold text-[var(--tone-ink)]"
            >
              {title ?? (isZh ? "执行计划" : "Execution Plan")}
            </span>
          </div>
          <span
            style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
            className="tone-tabular shrink-0 text-[var(--tone-ink-muted)]"
          >
            {doneCount} / {steps.length}
          </span>
        </div>

        <div
          role="progressbar"
          aria-valuenow={pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={isZh ? "计划完成进度" : "Plan completion progress"}
          className="h-1 w-full overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]"
        >
          <motion.div
            className="h-full w-full rounded-[var(--tone-radius-pill)] bg-[var(--tone-primary)]"
            style={{ transformOrigin: "left center" }}
            initial={false}
            animate={{ scaleX: pct / 100 }}
            transition={resolveToneTransition(TONE_SPRING_GENTLE, motionMode)}
          />
        </div>
      </div>

      {/* Step Checklist */}
      <div className="p-2">
        <AnimatePresence mode="popLayout" initial={false}>
          {steps.map((step) => {
            const isDone = step.status === "done";
            const isRunning = step.status === "in_progress";
            const isSkipped = step.status === "skipped";

            return (
              <motion.div
                key={step.id}
                layout={reduced ? false : "position"}
                initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={
                  reduced
                    ? {
                        opacity: 0,
                        transition: resolveToneTransition(TONE_REDUCED_TRANSITION, motionMode),
                      }
                    : {
                        opacity: 0,
                        y: -4,
                        transition: { duration: TONE_DURATIONS.pageExit, ease: TONE_EASE_EXIT },
                      }
                }
                transition={resolveToneTransition(TONE_SPRING_TACTILE, motionMode)}
                style={{
                  backgroundColor: isRunning ? "var(--tone-bg-subtle)" : "transparent",
                  borderColor: isRunning ? "var(--tone-border)" : "transparent",
                }}
                className="group flex items-start justify-between gap-2.5 rounded-[var(--tone-radius-lg)] border px-2.5 py-2 transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
              >
                <button
                  type="button"
                  onClick={() => onToggleStep?.(step.id)}
                  aria-pressed={isDone}
                  className="tone-focus flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 text-start [@media(hover:none),(pointer:coarse)]:min-h-[44px]"
                >
                  {/* Status Indicator */}
                  <span
                    className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors duration-[var(--tone-dur-micro)]"
                    style={{
                      borderColor: isDone
                        ? "var(--tone-primary)"
                        : isRunning
                          ? "var(--tone-accent)"
                          : "var(--tone-border-strong)",
                      backgroundColor: isDone ? "var(--tone-primary)" : "transparent",
                    }}
                  >
                    {isDone ? (
                      <svg
                        width={10}
                        height={10}
                        viewBox="0 0 12 12"
                        fill="none"
                        aria-hidden="true"
                      >
                        <motion.path
                          d="M2.5 6.2L5 8.7L9.5 3.5"
                          stroke="var(--tone-ink-on-primary)"
                          strokeWidth={2}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          initial={reduced ? { pathLength: 1 } : { pathLength: 0 }}
                          animate={{ pathLength: 1 }}
                          transition={resolveToneTransition(
                            { duration: TONE_DURATIONS.surface, ease: TONE_EASE_OUT },
                            motionMode,
                            TONE_INSTANT_TRANSITION,
                          )}
                        />
                      </svg>
                    ) : isRunning ? (
                      <ToneSpinner size="xs" className="text-[var(--tone-accent-ink)]" />
                    ) : null}
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        style={{ fontSize: "var(--tone-text-caption)" }}
                        className={toneCn(
                          "font-medium transition-colors duration-[var(--tone-dur-micro)]",
                          isDone || isSkipped
                            ? "text-[var(--tone-ink-muted)] line-through"
                            : "text-[var(--tone-ink)]",
                        )}
                      >
                        {step.title}
                      </span>
                      {isRunning && (
                        <span
                          style={{ fontSize: "var(--tone-text-sm)" }}
                          className="tone-shimmer-text font-medium"
                        >
                          {isZh ? "执行中" : "Running"}
                        </span>
                      )}
                    </div>
                    {step.detail && (
                      <p
                        style={{ fontSize: "var(--tone-text-caption)" }}
                        className="mt-0.5 text-[var(--tone-ink-muted)]"
                      >
                        {step.detail}
                      </p>
                    )}
                  </div>
                </button>

                {editable && onRemoveStep && (
                  <button
                    type="button"
                    aria-label={isZh ? "移除步骤" : "Remove step"}
                    onClick={() => onRemoveStep(step.id)}
                    className="tone-focus tone-touch-target tone-hover-reveal shrink-0 cursor-pointer rounded-[var(--tone-radius-sm)] p-1 text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                  >
                    <Trash2 size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </button>
                )}
              </motion.div>
            );
          })}
        </AnimatePresence>
      </div>

      {/* Optional Add Step Row */}
      {editable && onAddStep && (
        <div className="flex items-center gap-2 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-2">
          <ToneInput
            value={newStepTitle}
            onChange={(e) => setNewStepTitle(e.target.value)}
            aria-label={isZh ? "添加新执行步骤" : "Add a new plan step"}
            placeholder={
              isZh ? "添加新执行步骤，回车确认..." : "Add a plan step and press Enter..."
            }
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                submitNewStep();
              }
            }}
          />
          <ToneButton
            variant="secondary"
            size="sm"
            onClick={submitNewStep}
            disabled={!newStepTitle.trim()}
          >
            <Plus size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            <span>{isZh ? "添加" : "Add"}</span>
          </ToneButton>
        </div>
      )}
    </div>
  );
}
