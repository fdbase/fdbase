"use client";

/* @tone-ui-primitive */

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneCn } from "@/lib/tone-cn";
import {
  formatToneNumber,
  isToneZhLocale,
  sanitizeToneSafeHref,
  type ToneLocale,
  triggerToneSound,
} from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_EXIT,
  TONE_REDUCED_TRANSITION,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { diffWordsWithSpace } from "diff";
import { Check, Cpu, ExternalLink, RotateCcw } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";

export type ToneInlineReviewStatus = "pending" | "accepted" | "reverted";

export interface ToneInlineReviewSource {
  label: string;
  href?: string;
}

export interface ToneInlineReviewProps {
  /** Original baseline text */
  original: string;
  /** AI-proposed replacement text */
  proposed: string;
  /** Confidence score (0..1 or 0..100) rendered as a subtle tabular micro-badge */
  confidence?: number;
  /** Optional citation / provenance source chip */
  source?: ToneInlineReviewSource;
  /** Controlled review status */
  status?: ToneInlineReviewStatus;
  /** Uncontrolled initial status (default `"pending"`) */
  defaultStatus?: ToneInlineReviewStatus;
  /** Called whenever status changes */
  onStatusChange?: (status: ToneInlineReviewStatus) => void;
  /** Called when the user accepts the proposed change */
  onAccept?: (proposed: string) => void;
  /** Called when the user reverts / undoes back to original */
  onRevert?: (original: string) => void;
  /** Optional concise 1-line rationale */
  rationale?: React.ReactNode;
  /** Compact inline strip density */
  compact?: boolean;
  locale?: ToneLocale;
  className?: string;
}

interface InlineDiffPart {
  kind: "equal" | "removed" | "added";
  value: string;
}

function computeInlineDiffParts(original: string, proposed: string): InlineDiffPart[] {
  if (original === proposed) {
    return original ? [{ kind: "equal", value: original }] : [];
  }
  return diffWordsWithSpace(original, proposed).map((part) => ({
    kind: part.added ? "added" : part.removed ? "removed" : "equal",
    value: part.value,
  }));
}

export function ToneInlineReview({
  original,
  proposed,
  confidence,
  source,
  status: controlledStatus,
  defaultStatus = "pending",
  onStatusChange,
  onAccept,
  onRevert,
  rationale,
  compact = false,
  locale,
  className = "",
}: ToneInlineReviewProps) {
  const activeLocale = useToneLocale(locale);
  const isZh = isToneZhLocale(activeLocale);
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";

  const [uncontrolledStatus, setUncontrolledStatus] =
    React.useState<ToneInlineReviewStatus>(defaultStatus);
  const currentStatus = controlledStatus ?? uncontrolledStatus;

  const updateStatus = React.useCallback(
    (next: ToneInlineReviewStatus) => {
      if (controlledStatus === undefined) {
        setUncontrolledStatus(next);
      }
      onStatusChange?.(next);
    },
    [controlledStatus, onStatusChange],
  );

  const handleAccept = React.useCallback(() => {
    triggerToneHaptic("success");
    triggerToneSound("confirm");
    updateStatus("accepted");
    onAccept?.(proposed);
  }, [updateStatus, onAccept, proposed]);

  const handleRevert = React.useCallback(() => {
    triggerToneHaptic("impact-light");
    triggerToneSound("toggle-off");
    updateStatus("reverted");
    onRevert?.(original);
  }, [updateStatus, onRevert, original]);

  const diffParts = React.useMemo(
    () => computeInlineDiffParts(original, proposed),
    [original, proposed],
  );

  const normalizedConfidence = React.useMemo(() => {
    if (confidence === undefined || !Number.isFinite(confidence)) return null;
    const pct = confidence <= 1 && confidence >= 0 ? confidence * 100 : confidence;
    return Math.max(0, Math.min(100, Math.round(pct)));
  }, [confidence]);

  const confidenceTone: "success" | "warning" | "neutral" =
    normalizedConfidence === null
      ? "neutral"
      : normalizedConfidence >= 85
        ? "success"
        : normalizedConfidence >= 60
          ? "warning"
          : "neutral";

  return (
    <div
      data-slot="tone-inline-review"
      data-tone-inline-review-status={currentStatus}
      className={toneCn("tone-card overflow-hidden", className)}
    >
      {/* Top Meta Bar: Status / Confidence / Source */}
      <div
        className={toneCn(
          "flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]",
          compact ? "px-3 py-2" : "px-4 py-2.5",
        )}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
            <Cpu
              size={13}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className="text-[var(--tone-ink-secondary)]"
            />
            <span>
              {currentStatus === "pending"
                ? isZh
                  ? "建议修改"
                  : "Suggested Edit"
                : currentStatus === "accepted"
                  ? isZh
                    ? "已应用修改"
                    : "Edit Applied"
                  : isZh
                    ? "已恢复原文"
                    : "Reverted to Original"}
            </span>
          </span>

          {normalizedConfidence !== null && (
            <ToneBadge tone={confidenceTone} className="tone-tabular">
              {isZh ? "置信度" : "Conf."}{" "}
              {formatToneNumber(normalizedConfidence, { locale: activeLocale, decimals: 0 })}%
            </ToneBadge>
          )}

          {(() => {
            if (!source) return null;
            const safeSourceHref = sanitizeToneSafeHref(source.href);
            return safeSourceHref ? (
              <a
                href={safeSourceHref}
                target="_blank"
                rel="noreferrer noopener"
                style={{ fontSize: "var(--tone-text-sm)" }}
                className="tone-focus tone-touch-target inline-flex items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 py-0.5 text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] hover:border-[var(--tone-border-hover)] hover:text-[var(--tone-ink)]"
              >
                <span className="max-w-[160px] truncate">{source.label}</span>
                <ExternalLink size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </a>
            ) : (
              <span
                style={{ fontSize: "var(--tone-text-sm)" }}
                className="inline-flex max-w-[180px] items-center truncate rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 py-0.5 text-[var(--tone-ink-muted)]"
              >
                {source.label}
              </span>
            );
          })()}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {currentStatus === "pending" ? (
            <>
              <ToneButton variant="ghost" size="sm" onClick={handleRevert}>
                <RotateCcw size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <span>{isZh ? "忽略" : "Dismiss"}</span>
              </ToneButton>
              <ToneButton variant="primary" size="sm" onClick={handleAccept}>
                <Check size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                <span>{isZh ? "接受" : "Accept"}</span>
              </ToneButton>
            </>
          ) : currentStatus === "accepted" ? (
            <ToneButton variant="secondary" size="sm" onClick={handleRevert}>
              <RotateCcw size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              <span>{isZh ? "一键撤回" : "Undo"}</span>
            </ToneButton>
          ) : (
            <ToneButton variant="secondary" size="sm" onClick={handleAccept}>
              <Check size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              <span>{isZh ? "重新应用" : "Re-apply"}</span>
            </ToneButton>
          )}
        </div>
      </div>

      {/* Inline Sentence-Level Diff Surface */}
      <div className={compact ? "px-3 py-2.5" : "px-4 py-3.5"}>
        <AnimatePresence mode="wait" initial={false}>
          <motion.p
            key={currentStatus}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 2 }}
            animate={{ opacity: 1, y: 0 }}
            exit={
              reduced
                ? {
                    opacity: 0,
                    transition: resolveToneTransition(TONE_REDUCED_TRANSITION, motionMode),
                  }
                : {
                    opacity: 0,
                    y: -2,
                    transition: { duration: TONE_DURATIONS.micro, ease: TONE_EASE_EXIT },
                  }
            }
            transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
            style={{ fontSize: "var(--tone-text-caption)" }}
            className="leading-[1.68] text-[var(--tone-ink)]"
          >
            {currentStatus === "pending" ? (
              diffParts.map((part, idx) =>
                part.kind === "removed" ? (
                  <del
                    key={idx}
                    className="mx-0.5 rounded-[var(--tone-radius-sm)] bg-[var(--tone-danger-soft)] px-1 py-0.5 text-[var(--tone-danger-ink)] line-through decoration-[var(--tone-danger)]/60"
                  >
                    {part.value}
                  </del>
                ) : part.kind === "added" ? (
                  <ins
                    key={idx}
                    className="mx-0.5 rounded-[var(--tone-radius-sm)] bg-[var(--tone-success-soft)] px-1 py-0.5 text-[var(--tone-success-ink)] no-underline"
                  >
                    {part.value}
                  </ins>
                ) : (
                  <span key={idx}>{part.value}</span>
                ),
              )
            ) : currentStatus === "accepted" ? (
              <span>{proposed}</span>
            ) : (
              <span className="text-[var(--tone-ink-secondary)]">{original}</span>
            )}
          </motion.p>
        </AnimatePresence>

        {rationale && (
          <p
            style={{ fontSize: "var(--tone-text-caption)" }}
            className="mt-2 border-t border-[var(--tone-border-subtle)] pt-2 text-[var(--tone-ink-muted)]"
          >
            {rationale}
          </p>
        )}
      </div>
    </div>
  );
}
