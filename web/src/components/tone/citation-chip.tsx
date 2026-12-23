"use client";

/* @tone-ui-primitive */

import { ToneHoverCard } from "@/components/ui/hover-card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, sanitizeToneSafeHref, type ToneLocale } from "@/lib/tone-format";
import { useToneLocale } from "@/lib/tone-runtime";
import { ArrowUpRight } from "lucide-react";

function normalizeCitationPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const pct = value > 0 && value <= 1 ? value * 100 : value;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

export interface ToneCitationSource {
  id: string;
  index: number;
  title: string;
  domain: string;
  url?: string;
  excerpt: string;
  confidence?: number;
  publishedAt?: string;
}

export interface ToneCitationChipProps {
  source: ToneCitationSource;
  showDomain?: boolean;
  onSelect?: (source: ToneCitationSource) => void;
  locale?: ToneLocale;
  className?: string;
}

/**
 * Lightweight inline citation badge with hover preview card.
 * Extracted from `ai.tsx` so `ai-stream.tsx` never pulls in heavy graph or diff code.
 */
export function ToneCitationChip({
  source,
  showDomain = false,
  onSelect,
  locale: localeProp,
  className = "",
}: ToneCitationChipProps) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const safeUrl = sanitizeToneSafeHref(source.url);
  return (
    <ToneHoverCard
      side="top"
      align="start"
      className="w-72"
      trigger={
        <button
          type="button"
          data-slot="tone-citation-chip"
          onClick={() => onSelect?.(source)}
          aria-label={
            isZh
              ? `来源 ${source.index}: ${source.title}`
              : `Source ${source.index}: ${source.title}`
          }
          style={{ fontSize: "var(--tone-text-sm)" }}
          className={toneCn(
            "tone-focus tone-touch-target tone-tabular mx-0.5 inline-flex h-[20px] cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-1.5 align-baseline font-semibold text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] hover:border-[var(--tone-border-hover)] hover:text-[var(--tone-ink)]",
            className,
          )}
        >
          <span>[{source.index}]</span>
          {showDomain && <span className="max-w-[90px] truncate font-normal">{source.domain}</span>}
        </button>
      }
    >
      <div className="space-y-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div
              style={{ fontSize: "var(--tone-text-caption)" }}
              className="line-clamp-2 font-semibold text-[var(--tone-ink)]"
            >
              {source.title}
            </div>
            <div
              style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
              className="mt-0.5 truncate text-[var(--tone-ink-muted)]"
            >
              {source.domain}
              {source.publishedAt ? ` · ${source.publishedAt}` : ""}
            </div>
          </div>
          {safeUrl && (
            <a
              href={safeUrl}
              target="_blank"
              rel="noreferrer noopener"
              aria-label={source.title}
              className="tone-focus tone-touch-target shrink-0 rounded-[var(--tone-radius-sm)] p-1 text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <ArrowUpRight size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </a>
          )}
        </div>
        <p
          style={{ fontSize: "var(--tone-text-caption)" }}
          className="line-clamp-3 border-s-2 border-[var(--tone-border)] ps-2.5 leading-relaxed text-[var(--tone-ink-secondary)]"
        >
          {source.excerpt}
        </p>
        {source.confidence !== undefined && (
          <div
            style={{ fontSize: "var(--tone-text-sm)" }}
            className="tone-tabular flex items-center justify-between text-[var(--tone-ink-muted)]"
          >
            <span>{isZh ? `来源 #${source.index}` : `Source #${source.index}`}</span>
            <span>
              {isZh
                ? `匹配度 ${normalizeCitationPct(source.confidence)}%`
                : `Match ${normalizeCitationPct(source.confidence)}%`}
            </span>
          </div>
        )}
      </div>
    </ToneHoverCard>
  );
}
