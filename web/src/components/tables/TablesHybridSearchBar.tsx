import { Search } from "lucide-react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import type { TableRecordSearchHit } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";

import { formatHybridSearchScore } from "./table-ai-fill-utils";

export interface TablesHybridSearchBarProps {
  query: string;
  hits: ReadonlyArray<TableRecordSearchHit>;
  total: number;
  onSelectHitRecord?: (recordId: string) => void;
}

/**
 * Displays hybrid search relevance score & match snippet hints returned by
 * `POST /api/v1/tables/{id}/records:search` (works seamlessly across Tier-1 & Tier-2 tables).
 */
export function TablesHybridSearchBar({
  query,
  hits,
  total,
  onSelectHitRecord,
}: TablesHybridSearchBarProps) {
  const { t } = useI18n();
  if (!query.trim() || hits.length === 0) return null;

  const primaryKind = hits[0]?.match_kind ?? "";
  const modeLabel =
    primaryKind === "hybrid_vector"
      ? t("tables.search.modeHybrid")
      : primaryKind === "fts"
        ? t("tables.search.modeFts")
        : primaryKind === "trgm" || primaryKind === "ilike"
          ? t("tables.search.modeTrigram")
          : t("tables.search.modeHybrid");

  return (
    <div
      data-testid="tables-hybrid-search-bar"
      className="flex flex-wrap items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5 text-[length:var(--tone-text-xs)]"
    >
      <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-[var(--tone-ink)]">
        <Search
          className="h-3.5 w-3.5 text-[var(--tone-info-ink)]"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
        />
        <span className="tone-tabular">
          {t("tables.search.hybridMatchSummary", { count: total || hits.length })}
        </span>
      </span>

      <ToneBadge tone="info" size="sm">
        {modeLabel}
      </ToneBadge>

      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {hits.slice(0, 3).map((hit) => {
          const scoreLabel = formatHybridSearchScore(hit.score);
          const snippet = hit.match_snippet?.trim();
          return (
            <ToneButton
              key={hit.record_id}
              type="button"
              variant="secondary"
              size="xs"
              onClick={() => onSelectHitRecord?.(hit.record_id)}
              title={snippet || `#${hit.auto_number}`}
              className="h-6 max-w-[280px] gap-1.5 px-2 font-normal"
            >
              <span className="tone-tabular shrink-0 font-mono text-[var(--tone-ink-muted)]">
                #{hit.auto_number}
              </span>
              {scoreLabel && (
                <ToneBadge
                  tone="success"
                  size="sm"
                  className="tone-tabular px-1 py-0 text-[length:var(--tone-text-caption)]"
                >
                  {scoreLabel}
                </ToneBadge>
              )}
              {snippet && <span className="truncate text-[var(--tone-ink)]">{snippet}</span>}
            </ToneButton>
          );
        })}
      </div>
    </div>
  );
}
