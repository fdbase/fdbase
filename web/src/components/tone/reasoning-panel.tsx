"use client";

/* @tone-ui-primitive */

import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { Check, ChevronDown } from "lucide-react";
import { m as motion } from "motion/react";
import * as React from "react";

export interface ToneReasoningPanelProps {
  status: "thinking" | "done";
  title?: string;
  durationSec?: number;
  steps?: ReadonlyArray<string>;
  content?: React.ReactNode;
  defaultOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  locale?: ToneLocale;
  className?: string;
}

function ToneReasoningElapsedLabel({
  status,
  durationSec,
  isZh,
}: {
  status: ToneReasoningPanelProps["status"];
  durationSec: number;
  isZh: boolean;
}) {
  const [elapsed, setElapsed] = React.useState<number>(durationSec);

  React.useEffect(() => {
    setElapsed(durationSec);
  }, [durationSec, status]);

  React.useEffect(() => {
    if (status !== "thinking") return;
    const start = Date.now() - durationSec * 1000;
    const timer = window.setInterval(() => {
      setElapsed(Math.max(0.1, (Date.now() - start) / 1000));
    }, 100);
    return () => window.clearInterval(timer);
  }, [status, durationSec]);

  if (status === "thinking") {
    return (
      <>{isZh ? `深度推理中 · ${elapsed.toFixed(1)}s` : `Reasoning · ${elapsed.toFixed(1)}s`}</>
    );
  }
  if (elapsed > 0) {
    return <>{isZh ? `已思考 ${elapsed.toFixed(1)} 秒` : `Thought for ${elapsed.toFixed(1)}s`}</>;
  }
  return <>{isZh ? "思考过程" : "Thought process"}</>;
}

export function ToneReasoningPanel({
  status,
  title,
  durationSec = 0,
  steps,
  content,
  defaultOpen,
  open: controlledOpen,
  onOpenChange,
  locale: localeProp,
  className = "",
}: ToneReasoningPanelProps) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const motionMode = useToneMotionMode();
  const [internalOpen, setInternalOpen] = React.useState<boolean>(
    defaultOpen ?? status === "thinking",
  );
  const prevStatusRef = React.useRef(status);

  const isOpen = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  React.useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (controlledOpen !== undefined) return;
    if (status === "thinking" && prev !== "thinking") {
      setInternalOpen(true);
    } else if (status === "done" && prev === "thinking") {
      const t = window.setTimeout(() => setInternalOpen(false), 240);
      return () => window.clearTimeout(t);
    }
  }, [status, controlledOpen]);

  const headerLabel =
    title !== undefined ? (
      title
    ) : (
      <ToneReasoningElapsedLabel status={status} durationSec={durationSec} isZh={isZh} />
    );

  return (
    <div
      data-slot="tone-reasoning-panel"
      data-status={status}
      className={toneCn(
        "rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
        className,
      )}
    >
      <button
        type="button"
        data-slot="reasoning-trigger"
        aria-expanded={isOpen}
        onClick={() => setOpen(!isOpen)}
        className="tone-focus tone-touch-target flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-start"
      >
        <div className="flex min-w-0 items-center gap-2">
          {status === "thinking" ? (
            <ToneSpinner size="sm" role="presentation" aria-hidden="true" className="shrink-0" />
          ) : (
            <Check
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className="shrink-0 text-[var(--tone-ink-muted)]"
            />
          )}
          <span
            style={{ fontSize: "var(--tone-text-caption)" }}
            className={toneCn(
              "tone-tabular truncate font-medium",
              status === "thinking" ? "tone-shimmer-text" : "text-[var(--tone-ink-secondary)]",
            )}
          >
            {headerLabel}
          </span>
        </div>
        <motion.span
          animate={{ rotate: isOpen ? 180 : 0 }}
          transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
          className="shrink-0 text-[var(--tone-ink-muted)]"
        >
          <ChevronDown size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </motion.span>
      </button>

      <ToneCollapse open={isOpen} unmountOnExit>
        <div className="border-t border-[var(--tone-border-subtle)]">
          <div className="tone-scrollbar max-h-[360px] overflow-y-auto px-4 py-3">
            <div className="space-y-2 border-s-2 border-[var(--tone-border)] ps-3.5">
              {steps && steps.length > 0 && (
                <ol className="space-y-1.5">
                  {steps.map((step, idx) => (
                    <li
                      key={idx}
                      style={{ fontSize: "var(--tone-text-caption)" }}
                      className="leading-relaxed text-[var(--tone-ink-muted)]"
                    >
                      <span className="tone-tabular me-1.5 text-[var(--tone-ink-muted)]">
                        {String(idx + 1).padStart(2, "0")}.
                      </span>
                      <span>{step}</span>
                    </li>
                  ))}
                </ol>
              )}
              {content && (
                <div
                  style={{ fontSize: "var(--tone-text-caption)" }}
                  className="leading-relaxed text-[var(--tone-ink-muted)]"
                >
                  {content}
                </div>
              )}
            </div>
          </div>
        </div>
      </ToneCollapse>
    </div>
  );
}
