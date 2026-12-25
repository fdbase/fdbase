import { ArrowRight, History, RotateCcw } from "lucide-react";
import { useMemo } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import type { TableRevisionItem } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { TableField } from "@/types";

import { formatCompactValue } from "./TablesDiffRecordCard";

interface GroupedRevisionBatch {
  id: string;
  batchId?: string;
  actorType: string;
  actorName?: string;
  createdAt: string;
  items: TableRevisionItem[];
}

export interface TablesRevisionsTabProps {
  loadingRevisions: boolean;
  revisionsError: string | null;
  revisions: TableRevisionItem[];
  fieldMap: ReadonlyMap<string, TableField>;
  recordNumberMap?: ReadonlyMap<string, number>;
  undoingBatch: boolean;
  activeUndoingBatchId: string | null;
  onRetry: () => void;
  onRequestUndoBatch: (batchId: string) => void;
}

export function TablesRevisionsTab({
  loadingRevisions,
  revisionsError,
  revisions,
  fieldMap,
  recordNumberMap,
  undoingBatch,
  activeUndoingBatchId,
  onRetry,
  onRequestUndoBatch,
}: TablesRevisionsTabProps) {
  const { locale, toneLocale, t } = useI18n();

  const revisionTimelineItems = useMemo<ToneTimelineItem[]>(() => {
    const actorLabelFor = (actorType?: string) => {
      switch (actorType) {
        case "agent":
          return t("tables.ext.actorAgent");
        case "workflow":
          return t("tables.ext.actorWorkflow");
        case "import":
          return t("tables.ext.actorImport");
        case "system":
          return t("tables.ext.actorSystem");
        default:
          return t("tables.ext.actorUser");
      }
    };

    const grouped: GroupedRevisionBatch[] = [];
    const batchGroupMap = new Map<string, GroupedRevisionBatch>();

    for (const rev of revisions) {
      const bId = rev.batch_id ? String(rev.batch_id).trim() : "";
      if (bId) {
        const existing = batchGroupMap.get(bId);
        if (existing) {
          existing.items.push(rev);
          continue;
        }
        const entry: GroupedRevisionBatch = {
          id: `batch-${bId}`,
          batchId: bId,
          actorType: rev.actor_type,
          actorName: rev.actor_name,
          createdAt: rev.created_at,
          items: [rev],
        };
        batchGroupMap.set(bId, entry);
        grouped.push(entry);
      } else {
        grouped.push({
          id: `rev-${rev.id}`,
          actorType: rev.actor_type,
          actorName: rev.actor_name,
          createdAt: rev.created_at,
          items: [rev],
        });
      }
    }

    return grouped.map((group) => {
      const first = group.items[0]!;
      const actorBadgeTone = group.actorType === "agent" ? "ai" : "neutral";
      const actorTitle = group.actorName?.trim() || actorLabelFor(group.actorType);
      const recordIds = Array.from(new Set(group.items.map((i) => String(i.record_id))));
      const recSummary =
        recordIds.length === 1
          ? (() => {
              const num = recordNumberMap?.get(recordIds[0]!);
              return num !== undefined
                ? `#${num} · v${first.data_version}`
                : `v${first.data_version}`;
            })()
          : t("tables.diff.batchRecordsCount", { count: recordIds.length });

      return {
        id: group.id,
        title: `${actorTitle} · ${recSummary}`,
        time: group.createdAt
          ? new Date(group.createdAt).toLocaleString(toneLocale === "zh" ? "zh-CN" : "en-US")
          : "",
        icon: <History size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        badge: <ToneBadge tone={actorBadgeTone}>{actorLabelFor(group.actorType)}</ToneBadge>,
        meta: (
          <div className="space-y-2">
            {group.batchId && (
              <div>
                <ToneButton
                  variant="secondary"
                  size="xs"
                  loading={undoingBatch && activeUndoingBatchId === group.batchId}
                  disabled={undoingBatch}
                  onClick={() => onRequestUndoBatch(group.batchId!)}
                >
                  <RotateCcw
                    className="h-3 w-3"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.diff.undoBatch")}
                </ToneButton>
              </div>
            )}
            <ToneCollapsible
              defaultOpen={
                group.items.length === 1 && Object.keys(first.after_diff ?? {}).length <= 3
              }
              trigger={
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  {group.items
                    .flatMap((rev) =>
                      Array.from(
                        new Set([
                          ...Object.keys(rev.before_diff ?? {}),
                          ...Object.keys(rev.after_diff ?? {}),
                        ]),
                      ),
                    )
                    .filter((k, idx, arr) => arr.indexOf(k) === idx)
                    .slice(0, 4)
                    .map((k) => fieldMap.get(k)?.name || k)
                    .join("、")}
                </span>
              }
            >
              <div className="mt-1.5 space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-2.5 text-[length:var(--tone-text-xs)]">
                {group.items.map((rev) => {
                  const recNum = recordNumberMap?.get(String(rev.record_id));
                  const changedKeys = Array.from(
                    new Set([
                      ...Object.keys(rev.before_diff ?? {}),
                      ...Object.keys(rev.after_diff ?? {}),
                    ]),
                  );
                  return (
                    <div key={rev.id} className="space-y-1">
                      {group.items.length > 1 && (
                        <div className="tone-tabular font-mono font-medium text-[var(--tone-ink-muted)]">
                          {recNum !== undefined ? `#${recNum}` : `v${rev.data_version}`}
                        </div>
                      )}
                      {changedKeys.map((fk) => {
                        const field = fieldMap.get(fk);
                        const beforeTxt = formatCompactValue(field, rev.before_diff?.[fk], locale);
                        const afterTxt = formatCompactValue(field, rev.after_diff?.[fk], locale);
                        return (
                          <div
                            key={`${rev.id}:${fk}`}
                            className="flex flex-wrap items-baseline justify-between gap-2"
                          >
                            <span className="text-[var(--tone-ink-muted)]">
                              {field?.name || fk}
                            </span>
                            <span className="tone-tabular inline-flex flex-wrap items-center gap-1.5">
                              {beforeTxt !== "—" && (
                                <>
                                  <span className="text-[var(--tone-ink-faint)] line-through">
                                    {beforeTxt}
                                  </span>
                                  <ArrowRight
                                    className="h-3 w-3 text-[var(--tone-ink-faint)]"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                </>
                              )}
                              <span className="font-medium text-[var(--tone-ink)]">{afterTxt}</span>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </ToneCollapsible>
          </div>
        ),
      };
    });
  }, [
    activeUndoingBatchId,
    fieldMap,
    locale,
    onRequestUndoBatch,
    recordNumberMap,
    revisions,
    t,
    toneLocale,
    undoingBatch,
  ]);

  if (loadingRevisions) {
    return (
      <div className="py-4">
        <ToneSkeleton variant="text" lines={5} />
      </div>
    );
  }

  if (revisionsError) {
    return (
      <ToneAlert
        tone="destructive"
        locale={toneLocale}
        title={t("tables.diff.revisionsFailedTitle")}
        action={
          <ToneButton variant="secondary" size="xs" onClick={onRetry}>
            {t("common.refresh")}
          </ToneButton>
        }
      >
        {revisionsError}
      </ToneAlert>
    );
  }

  if (revisions.length === 0) {
    return <ToneEmptyState compact illustration="empty" title={t("tables.ext.revisionsEmpty")} />;
  }

  return <ToneTimeline items={revisionTimelineItems} className="tone-tabular" />;
}
