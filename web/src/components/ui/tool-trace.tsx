"use client";
/* @tone-ui-primitive */

import { AlertCircle, ChevronDown, Clock, Slash, Terminal } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { safeToneJsonStringify, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE, ToneIconCheck } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_INSTANT_TRANSITION,
  TONE_SPRING_GENTLE,
  TONE_SPRING_SNAPPY,
  TONE_STAGGER,
  toneStaggerDelay,
} from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";

export interface ToneToolTraceStep {
  id: string;
  tool: string;
  label: string;
  status: "pending" | "running" | "done" | "error" | "cancelled";
  durationMs?: number;
  /** Optional structured input payload revealed when expanding the step. */
  input?: unknown;
  /** Optional structured output payload revealed when expanding the step. */
  output?: unknown;
  diff?: ReadonlyArray<{ kind: "add" | "del" | "ctx"; line: string }>;
}

function formatTraceDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

export function ToneToolTrace({
  steps,
  title,
  defaultOpen = true,
  locale: localeProp,
  className = "",
}: {
  steps: ReadonlyArray<ToneToolTraceStep>;
  title?: string;
  defaultOpen?: boolean;
  locale?: ToneLocale;
  className?: string;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const [open, setOpen] = React.useState(defaultOpen);
  const [expandedSteps, setExpandedSteps] = React.useState<ReadonlySet<string>>(() => new Set());
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const runningStep = steps.find((s) => s.status === "running");

  const statusSwapTransition = resolveToneTransition(
    { duration: TONE_DURATIONS.micro, ease: TONE_EASE_OUT },
    motionMode,
  );

  const toggleStep = (id: string) => {
    setExpandedSteps((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div
      data-slot="tone-tool-trace"
      className={toneCn("text-[length:var(--tone-text-caption)]", className)}
    >
      <button
        type="button"
        data-slot="tool-trace-trigger"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group tone-focus tone-touch-target flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-1.5 py-1 text-start transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)]"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Terminal
            size={13}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className="shrink-0 text-[var(--tone-ink-muted)]"
          />
          <AnimatePresence mode="wait" initial={false}>
            {runningStep ? (
              <motion.span
                key={`running-${runningStep.id}`}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={statusSwapTransition}
                className="min-w-0 truncate"
              >
                <ToneThinkingShimmer text={runningStep.label} />
              </motion.span>
            ) : (
              <motion.span
                key="summary"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={statusSwapTransition}
                className="truncate font-medium text-[var(--tone-ink-secondary)]"
              >
                {title ?? (isZh ? `${steps.length} 个步骤` : `${steps.length} steps`)}
              </motion.span>
            )}
          </AnimatePresence>
        </span>
        <motion.span
          animate={{ rotate: open ? 180 : 0 }}
          transition={resolveToneTransition(
            TONE_SPRING_SNAPPY,
            motionMode,
            TONE_INSTANT_TRANSITION,
          )}
          className="inline-flex shrink-0 text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] group-hover:text-[var(--tone-ink)]"
        >
          <ChevronDown size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </motion.span>
      </button>

      <ToneCollapse open={open} unmountOnExit>
        <div className="ms-2 mt-1 space-y-2 border-s border-[var(--tone-border)] ps-4">
          {steps.map((step, sIdx) => {
            const hasIo = step.input !== undefined || step.output !== undefined;
            const isStepExpanded = expandedSteps.has(step.id);

            const stepRowContent = (
              <>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="relative inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                    <AnimatePresence mode="wait" initial={false}>
                      {step.status === "running" ? (
                        <motion.span
                          key="running"
                          initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                          transition={statusSwapTransition}
                          className="inline-flex items-center justify-center"
                        >
                          <ToneSpinner size="xs" className="text-[var(--tone-ink-muted)]" />
                        </motion.span>
                      ) : step.status === "pending" ? (
                        <motion.span
                          key="pending"
                          initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                          transition={statusSwapTransition}
                          className="inline-flex items-center justify-center"
                        >
                          <Clock
                            size={12}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            className="text-[var(--tone-ink-faint)]"
                          />
                        </motion.span>
                      ) : step.status === "cancelled" ? (
                        <motion.span
                          key="cancelled"
                          initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                          transition={statusSwapTransition}
                          className="inline-flex items-center justify-center"
                        >
                          <Slash
                            size={12}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            className="text-[var(--tone-ink-muted)]"
                          />
                        </motion.span>
                      ) : step.status === "error" ? (
                        <motion.span
                          key="error"
                          initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                          transition={statusSwapTransition}
                          className="inline-flex items-center justify-center"
                        >
                          <AlertCircle
                            size={13}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            className="text-[var(--tone-danger-ink)]"
                          />
                        </motion.span>
                      ) : (
                        <motion.span
                          key="done"
                          initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                          animate={{ opacity: 1, scale: 1 }}
                          exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.85 }}
                          transition={statusSwapTransition}
                          className="inline-flex items-center justify-center"
                        >
                          <ToneIconCheck
                            size={13}
                            strokeWidth={TONE_ICON_STROKE}
                            active
                            className="text-[var(--tone-success-ink)]"
                          />
                        </motion.span>
                      )}
                    </AnimatePresence>
                  </span>
                  <span
                    style={{ fontFamily: "var(--tone-font-mono)" }}
                    className="shrink-0 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]"
                  >
                    {step.tool}
                  </span>
                  <AnimatePresence mode="wait" initial={false}>
                    {step.status === "running" ? (
                      <motion.span
                        key="label-running"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={statusSwapTransition}
                        className="min-w-0 truncate"
                      >
                        <ToneThinkingShimmer
                          text={step.label}
                          className="max-w-full text-[length:var(--tone-text-sm)]"
                        />
                      </motion.span>
                    ) : (
                      <motion.span
                        key="label-settled"
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        transition={statusSwapTransition}
                        className={toneCn(
                          "truncate text-[length:var(--tone-text-sm)]",
                          step.status === "cancelled" || step.status === "pending"
                            ? "text-[var(--tone-ink-muted)]"
                            : "text-[var(--tone-ink-secondary)]",
                        )}
                      >
                        {step.label}
                      </motion.span>
                    )}
                  </AnimatePresence>
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {step.durationMs !== undefined && (
                    <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                      {formatTraceDuration(step.durationMs)}
                    </span>
                  )}
                  {hasIo && (
                    <ChevronDown
                      size={12}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      className={toneCn(
                        "text-[var(--tone-ink-faint)] transition-transform duration-[var(--tone-dur-micro)]",
                        isStepExpanded && "rotate-180",
                      )}
                    />
                  )}
                </span>
              </>
            );

            return (
              <motion.div
                key={step.id}
                initial={reduced ? { opacity: 0 } : { opacity: 0, x: -8 }}
                animate={{ opacity: 1, x: 0 }}
                transition={resolveToneTransition(
                  {
                    ...TONE_SPRING_GENTLE,
                    delay: toneStaggerDelay(sIdx, TONE_STAGGER.base, TONE_STAGGER.maxTotal),
                  },
                  motionMode,
                )}
                className="space-y-1.5"
              >
                {hasIo ? (
                  <button
                    type="button"
                    aria-expanded={isStepExpanded}
                    onClick={() => toggleStep(step.id)}
                    className="tone-focus flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] px-1 py-0.5 text-start transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
                  >
                    {stepRowContent}
                  </button>
                ) : (
                  <div className="flex items-center justify-between gap-2">{stepRowContent}</div>
                )}

                {hasIo && (
                  <ToneCollapse open={isStepExpanded} unmountOnExit>
                    <div className="space-y-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-2">
                      {step.input !== undefined && (
                        <div>
                          <div className="mb-1 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                            {isZh ? "输入" : "Input"}
                          </div>
                          <pre className="tone-scrollbar max-h-40 overflow-auto rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] p-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                            {typeof step.input === "string"
                              ? step.input
                              : safeToneJsonStringify(step.input, { space: 2, maxChars: 8000 })}
                          </pre>
                        </div>
                      )}
                      {step.output !== undefined && (
                        <div>
                          <div className="mb-1 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                            {isZh ? "输出" : "Output"}
                          </div>
                          <pre className="tone-scrollbar max-h-40 overflow-auto rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] p-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                            {typeof step.output === "string"
                              ? step.output
                              : safeToneJsonStringify(step.output, { space: 2, maxChars: 8000 })}
                          </pre>
                        </div>
                      )}
                    </div>
                  </ToneCollapse>
                )}

                {step.diff &&
                  step.diff.length > 0 &&
                  (() => {
                    const diffCode = step.diff.map((d) => d.line).join("\n");
                    const addedLines: number[] = [];
                    const removedLines: number[] = [];
                    step.diff.forEach((d, idx) => {
                      if (d.kind === "add") addedLines.push(idx + 1);
                      else if (d.kind === "del") removedLines.push(idx + 1);
                    });
                    return (
                      <ToneCodeBlock
                        title={step.tool}
                        code={diffCode}
                        language="text"
                        addedLines={addedLines}
                        removedLines={removedLines}
                        showLineNumbers={false}
                        showWrapToggle={false}
                        highlight={false}
                        locale={localeProp}
                      />
                    );
                  })()}
              </motion.div>
            );
          })}
        </div>
      </ToneCollapse>
    </div>
  );
}
