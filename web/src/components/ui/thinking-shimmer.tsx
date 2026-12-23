"use client";
/* @tone-ui-primitive */

import { toneCn } from "@/lib/tone-cn";

/* ==========================================================================
 * 5. AI Workbench Components (6 Exports — ZCode-Inspired)
 * ========================================================================== */

export function ToneThinkingShimmer({
  text,
  elapsedSec,
  className = "",
}: {
  text: string;
  /** Optional elapsed reasoning duration in seconds rendered beside the status label. */
  elapsedSec?: number;
  className?: string;
}) {
  const formattedElapsed =
    elapsedSec !== undefined && Number.isFinite(elapsedSec) && elapsedSec >= 0
      ? `${elapsedSec.toFixed(1)}s`
      : null;

  return (
    <span
      role="status"
      aria-live="polite"
      data-slot="tone-thinking-shimmer"
      className={toneCn("inline-flex min-w-0 items-center gap-1.5", className)}
    >
      <span className="tone-shimmer-text truncate text-[length:var(--tone-text-caption)] font-medium">
        {text}
      </span>
      {formattedElapsed && (
        <span className="tone-tabular shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {formattedElapsed}
        </span>
      )}
    </span>
  );
}
