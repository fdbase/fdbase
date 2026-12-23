"use client";

/* @tone-ui-primitive */

import {
  ToneCitationChip,
  type ToneCitationChipProps,
  type ToneCitationSource,
} from "@/components/tone/citation-chip";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneCollapse } from "@/components/ui/presence";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ArrowUpRight, BookOpen, ChevronDown } from "lucide-react";
import { m as motion } from "motion/react";
import * as React from "react";

export { ToneCitationChip, type ToneCitationChipProps, type ToneCitationSource };

export interface ToneSourcesBarProps {
  sources: ReadonlyArray<ToneCitationSource>;
  defaultExpanded?: boolean;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  highlightedSourceId?: string | null;
  onSelectSource?: (source: ToneCitationSource) => void;
  locale?: ToneLocale;
  className?: string;
}

export function ToneSourcesBar({
  sources,
  defaultExpanded = false,
  expanded: controlledExpanded,
  onExpandedChange,
  highlightedSourceId,
  onSelectSource,
  locale: localeProp,
  className = "",
}: ToneSourcesBarProps) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const motionMode = useToneMotionMode();
  const [internalExpanded, setInternalExpanded] = React.useState(defaultExpanded);
  const expanded = controlledExpanded ?? internalExpanded;
  const toggleExpanded = () => {
    const next = !expanded;
    if (controlledExpanded === undefined) setInternalExpanded(next);
    onExpandedChange?.(next);
  };

  if (sources.length === 0) return null;

  return (
    <div
      data-slot="tone-sources-bar"
      className={toneCn(
        "rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
        className,
      )}
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={toggleExpanded}
        className="tone-focus flex w-full cursor-pointer items-center justify-between gap-3 px-3.5 py-2 text-start [@media(hover:none),(pointer:coarse)]:min-h-[44px]"
      >
        <div className="flex min-w-0 items-center gap-2">
          <BookOpen
            size={13}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            className="shrink-0 text-[var(--tone-ink-muted)]"
          />
          <span
            style={{ fontSize: "var(--tone-text-caption)" }}
            className="tone-tabular font-semibold text-[var(--tone-ink)]"
          >
            {isZh ? `来源 (${sources.length})` : `Sources (${sources.length})`}
          </span>
          <div className="hidden min-w-0 items-center gap-1 overflow-hidden sm:flex">
            {sources.slice(0, 3).map((s) => (
              <span
                key={s.id}
                style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
                className="inline-block truncate rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 text-[var(--tone-ink-muted)]"
              >
                {s.domain}
              </span>
            ))}
          </div>
        </div>
        <motion.span
          animate={{ rotate: expanded ? 180 : 0 }}
          transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
          className="shrink-0 text-[var(--tone-ink-faint)]"
        >
          <ChevronDown size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </motion.span>
      </button>

      <ToneCollapse open={expanded} unmountOnExit>
        <div className="border-t border-[var(--tone-border-subtle)]">
          <div className="grid grid-cols-1 gap-2 p-3 sm:grid-cols-2">
            {sources.map((src) => {
              const confidencePct =
                typeof src.confidence === "number" && Number.isFinite(src.confidence)
                  ? Math.round(src.confidence <= 1 ? src.confidence * 100 : src.confidence)
                  : null;
              const interactive = Boolean(onSelectSource);
              return (
                <button
                  key={src.id}
                  type="button"
                  disabled={!interactive}
                  onClick={() => onSelectSource?.(src)}
                  className={toneCn(
                    "group tone-focus flex flex-col items-start gap-1 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] p-2.5 text-start transition-colors duration-[var(--tone-dur-micro)]",
                    highlightedSourceId === src.id &&
                      "ring-1 ring-[var(--tone-accent)] bg-[var(--tone-accent-soft)]",
                    interactive
                      ? "cursor-pointer hover:bg-[var(--tone-bg-hover)]"
                      : "cursor-default",
                  )}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span
                      style={{ fontSize: "var(--tone-text-caption)" }}
                      className="tone-tabular truncate font-semibold text-[var(--tone-ink)]"
                    >
                      [{src.index}] {src.title}
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {confidencePct !== null && (
                        <span
                          style={{
                            fontFamily: "var(--tone-font-mono)",
                            fontSize: "var(--tone-text-xs)",
                          }}
                          className="tone-tabular rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-1.5 py-0.5 text-[var(--tone-ink-secondary)]"
                        >
                          {confidencePct}%
                        </span>
                      )}
                      {interactive && (
                        <ArrowUpRight
                          size={12}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-ink-faint)] transition-[color,transform] duration-[var(--tone-dur-micro)] group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-[var(--tone-ink)]"
                        />
                      )}
                    </span>
                  </div>
                  <span
                    style={{
                      fontFamily: "var(--tone-font-mono)",
                      fontSize: "var(--tone-text-sm)",
                    }}
                    className="text-[var(--tone-ink-faint)]"
                  >
                    {src.domain}
                  </span>
                  <p
                    style={{ fontSize: "var(--tone-text-caption)" }}
                    className="line-clamp-2 leading-relaxed text-[var(--tone-ink-muted)]"
                  >
                    {src.excerpt}
                  </p>
                </button>
              );
            })}
          </div>
        </div>
      </ToneCollapse>
    </div>
  );
}
