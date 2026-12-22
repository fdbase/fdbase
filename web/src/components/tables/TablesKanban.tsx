import {
  ArrowLeft,
  ArrowRight,
  Eye,
  GripVertical,
  Link2,
  Lock,
  MoreHorizontal,
  Plus,
  Trash2,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { getRecordFieldValue, isCellAnomaly, shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { TableField, TableRecord } from "@/types";
import {
  extractSelectChoices,
  formatCellValue,
  isFormulaField,
  isSingleSelectField,
} from "./table-format";

interface TablesKanbanProps {
  fields: TableField[];
  records: TableRecord[];
  totalRecords?: number;
  maxLimit?: number;
  hasActiveFilters?: boolean;
  preferredGroupFieldKey?: string;
  onMoveCard: (
    record: TableRecord,
    groupField: TableField,
    nextLane: string,
  ) => Promise<boolean | void>;
  onAddCardInLane: (groupField: TableField, lane: string) => Promise<void>;
  onOpenRecordDetail: (record: TableRecord) => void;
  onCopyRecordRef?: (record: TableRecord) => void;
  onDeleteRecord?: (record: TableRecord) => void;
  onResetFilters?: () => void;
  onQuickAddRow?: () => void;
}

export function TablesKanban({
  fields,
  records,
  totalRecords,
  maxLimit = 500,
  hasActiveFilters = false,
  preferredGroupFieldKey,
  onMoveCard,
  onAddCardInLane,
  onOpenRecordDetail,
  onCopyRecordRef,
  onDeleteRecord,
  onResetFilters,
  onQuickAddRow,
}: TablesKanbanProps) {
  const { locale, toneLocale, t } = useI18n();
  const td = useDataT();

  const boardRef = useRef<HTMLDivElement | null>(null);
  const [draggingRecordId, setDraggingRecordId] = useState<string | null>(null);
  const [dragOverLane, setDragOverLane] = useState<string | null>(null);
  const [optimisticLanes, setOptimisticLanes] = useState<Record<string, string>>({});
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  const kanbanGroupField = useMemo(() => {
    if (preferredGroupFieldKey) {
      const explicit = fields.find(
        (f) => f.field_key === preferredGroupFieldKey && !isFormulaField(f),
      );
      if (explicit) return explicit;
    }
    return (
      fields.find((f) => isSingleSelectField(f)) ??
      fields.find((f) => f.type === "text" && !isFormulaField(f)) ??
      fields[0] ??
      null
    );
  }, [fields, preferredGroupFieldKey]);

  const ungroupedLabel = t("tables.kanbanUngrouped");

  const kanbanColumns = useMemo(() => {
    if (!kanbanGroupField) return [];
    const presetChoices = extractSelectChoices(kanbanGroupField);
    const groups = new Map<string, TableRecord[]>();
    for (const choice of presetChoices) {
      groups.set(choice, []);
    }
    for (const rec of records) {
      const raw = getRecordFieldValue(rec, kanbanGroupField);
      const serverLane =
        raw === null || raw === undefined || String(raw).trim() === ""
          ? ungroupedLabel
          : String(raw);
      const lane = optimisticLanes[rec.id] ?? serverLane;
      const list = groups.get(lane) ?? [];
      list.push(rec);
      groups.set(lane, list);
    }
    return Array.from(groups.entries());
  }, [kanbanGroupField, optimisticLanes, records, ungroupedLabel]);

  const availableLanes = useMemo(() => kanbanColumns.map(([lane]) => lane), [kanbanColumns]);
  const canMoveAcrossLanes = Boolean(
    kanbanGroupField && !isFormulaField(kanbanGroupField) && availableLanes.length > 1,
  );

  async function moveCardToLane(rec: TableRecord, targetLane: string, restoreFocus = false) {
    if (!kanbanGroupField || rec.locked || isFormulaField(kanbanGroupField)) return;
    const targetVal = targetLane === ungroupedLabel ? "" : targetLane;
    const currentVal = String(getRecordFieldValue(rec, kanbanGroupField) ?? "");
    if (currentVal === targetVal) return;

    setOptimisticLanes((prev) => ({ ...prev, [rec.id]: targetLane }));
    let succeeded = false;
    try {
      const result = await onMoveCard(rec, kanbanGroupField, targetVal);
      succeeded = result !== false;
    } catch {
      succeeded = false;
    } finally {
      setOptimisticLanes((prev) => {
        if (!(rec.id in prev)) return prev;
        const next = { ...prev };
        delete next[rec.id];
        return next;
      });
    }

    if (succeeded) {
      setLiveAnnouncement(
        td("tables.ext.kanbanMovedAnnounce", { num: rec.auto_number, lane: targetLane }),
      );
      if (restoreFocus && typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          const el = boardRef.current?.querySelector<HTMLElement>(`[data-kanban-card="${rec.id}"]`);
          el?.focus();
        });
      }
    } else {
      setLiveAnnouncement(td("tables.ext.kanbanMoveFailedAnnounce", { num: rec.auto_number }));
    }
  }

  function handleDropOnLane(lane: string) {
    if (!draggingRecordId || !kanbanGroupField) return;
    const rec = records.find((r) => r.id === draggingRecordId);
    setDraggingRecordId(null);
    setDragOverLane(null);
    if (!rec || rec.locked) return;
    void moveCardToLane(rec, lane, false);
  }

  const isTruncated = typeof totalRecords === "number" && totalRecords > maxLimit;

  return (
    <div ref={boardRef} className="space-y-3 p-4 sm:p-5">
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {liveAnnouncement}
      </div>
      {isTruncated && (
        <ToneAlert tone="info">
          <span className="tone-tabular">
            {td("tables.ext.kanbanTruncatedNotice", { shown: maxLimit, total: totalRecords })}
          </span>
        </ToneAlert>
      )}
      {kanbanGroupField && !isSingleSelectField(kanbanGroupField) && (
        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {preferredGroupFieldKey
            ? td("tables.ext.kanbanNoSelectCustomGroup", { field: kanbanGroupField.name })
            : t("tables.kanbanNoSelectField")}
        </p>
      )}
      {kanbanColumns.length === 0 ? (
        <div className="py-6">
          <ToneEmptyState
            compact
            illustration="empty"
            title={td("tables.ext.kanbanEmptyBoardTitle")}
            description={td("tables.ext.kanbanEmptyBoardDesc")}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                {hasActiveFilters && onResetFilters && (
                  <ToneButton variant="secondary" size="sm" onClick={onResetFilters}>
                    {t("tables.showAllRows")}
                  </ToneButton>
                )}
                {onQuickAddRow && (
                  <ToneButton variant="secondary" size="sm" onClick={onQuickAddRow}>
                    <Plus
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("tables.newRow")}
                  </ToneButton>
                )}
              </div>
            }
          />
        </div>
      ) : (
        <div className="tone-scrollbar flex gap-4 overflow-x-auto pb-2">
          {kanbanColumns.map(([lane, laneRecords], laneIdx) => {
            const isDropTarget = dragOverLane === lane;
            const prevLane = laneIdx > 0 ? availableLanes[laneIdx - 1] : null;
            const nextLane =
              laneIdx < availableLanes.length - 1 ? availableLanes[laneIdx + 1] : null;
            return (
              <div
                key={lane}
                role="region"
                aria-label={`${lane} (${laneRecords.length})`}
                onDragOver={(e) => {
                  if (!draggingRecordId) return;
                  e.preventDefault();
                  if (dragOverLane !== lane) setDragOverLane(lane);
                }}
                onDragLeave={(e) => {
                  if (
                    dragOverLane === lane &&
                    !e.currentTarget.contains(e.relatedTarget as Node | null)
                  ) {
                    setDragOverLane(null);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDropOnLane(lane);
                }}
                className={toneCn(
                  "flex w-72 shrink-0 flex-col rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/75 p-3 transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
                  isDropTarget &&
                    "bg-[var(--tone-bg-selected)]/45 ring-1 ring-[var(--tone-primary)]",
                )}
              >
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <span className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                    {lane}
                  </span>
                  <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {laneRecords.length}
                  </span>
                </div>

                <div className="flex-1 space-y-2">
                  {laneRecords.length === 0 ? (
                    <div className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)]/65 px-3 py-5 text-center text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("tables.kanbanEmpty")}
                    </div>
                  ) : (
                    laneRecords.map((rec) => {
                      const titleField =
                        fields.find((f) => f.id !== kanbanGroupField?.id && !isFormulaField(f)) ??
                        fields[0];
                      const summaryFields = fields
                        .filter((f) => f.id !== kanbanGroupField?.id && f.id !== titleField?.id)
                        .slice(0, 4);
                      const isDragging = draggingRecordId === rec.id;
                      const cardTitle = titleField
                        ? formatCellValue(
                            titleField,
                            getRecordFieldValue(rec, titleField),
                            rec,
                            locale,
                          )
                        : `#${rec.auto_number}`;
                      const canMoveThisCard = canMoveAcrossLanes && !rec.locked;
                      const otherLanes = availableLanes.filter((l) => l !== lane);

                      const cardMenuItems: ToneDropdownMenuItem[] = [
                        {
                          id: "open-detail",
                          label: td("tables.ext.openDetails"),
                          icon: (
                            <Eye
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          ),
                          onSelect: () => onOpenRecordDetail(rec),
                        },
                        ...(onCopyRecordRef
                          ? [
                              {
                                id: "copy-ref",
                                label: td("vault.ext.copyUri"),
                                icon: (
                                  <Link2
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                ),
                                onSelect: () => onCopyRecordRef(rec),
                              },
                            ]
                          : []),
                        ...(canMoveThisCard
                          ? [
                              { type: "separator" as const },
                              {
                                id: "move-prev",
                                label: prevLane
                                  ? td("tables.ext.kanbanMovePrev", { lane: prevLane })
                                  : td("tables.ext.kanbanMovePrevFallback"),
                                disabled: !prevLane,
                                icon: (
                                  <ArrowLeft
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                ),
                                onSelect: () => {
                                  if (prevLane) moveCardToLane(rec, prevLane, false);
                                },
                              },
                              {
                                id: "move-next",
                                label: nextLane
                                  ? td("tables.ext.kanbanMoveNext", { lane: nextLane })
                                  : td("tables.ext.kanbanMoveNextFallback"),
                                disabled: !nextLane,
                                icon: (
                                  <ArrowRight
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                ),
                                onSelect: () => {
                                  if (nextLane) moveCardToLane(rec, nextLane, false);
                                },
                              },
                              ...(otherLanes.length > 0
                                ? [
                                    {
                                      type: "submenu" as const,
                                      id: "move-to-lane",
                                      label: td("tables.ext.kanbanMoveToColumn"),
                                      children: otherLanes.map((target) => ({
                                        id: `lane-${target}`,
                                        label: target,
                                        onSelect: () => moveCardToLane(rec, target, false),
                                      })),
                                    },
                                  ]
                                : []),
                            ]
                          : []),
                        ...(onDeleteRecord
                          ? [
                              { type: "separator" as const },
                              {
                                id: "delete-card",
                                label: td("tables.ext.deleteRow"),
                                destructive: true,
                                disabled: Boolean(rec.locked),
                                icon: (
                                  <Trash2
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                ),
                                onSelect: () => onDeleteRecord(rec),
                              },
                            ]
                          : []),
                      ];

                      return (
                        <div
                          key={rec.id}
                          data-kanban-card={rec.id}
                          tabIndex={0}
                          role="article"
                          aria-roledescription={td("tables.ext.kanbanCardRole")}
                          aria-label={
                            canMoveThisCard
                              ? td("tables.ext.kanbanCardAria", {
                                  title: cardTitle,
                                  num: rec.auto_number,
                                  lane,
                                })
                              : `${cardTitle} (#${rec.auto_number}), ${lane}`
                          }
                          draggable={!rec.locked}
                          onDragStart={(e) => {
                            setDraggingRecordId(rec.id);
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", rec.id);
                          }}
                          onDragEnd={() => {
                            setDraggingRecordId(null);
                            setDragOverLane(null);
                          }}
                          onKeyDown={(e) => {
                            if (shouldIgnoreEnterForIME(e, false)) return;
                            const isCardSelf = e.target === e.currentTarget;
                            if (
                              e.key === "ArrowLeft" &&
                              (isCardSelf || e.altKey) &&
                              canMoveThisCard
                            ) {
                              if (prevLane) {
                                e.preventDefault();
                                moveCardToLane(rec, prevLane, true);
                              }
                            } else if (
                              e.key === "ArrowRight" &&
                              (isCardSelf || e.altKey) &&
                              canMoveThisCard
                            ) {
                              if (nextLane) {
                                e.preventDefault();
                                moveCardToLane(rec, nextLane, true);
                              }
                            } else if (e.key === "Enter" && isCardSelf) {
                              e.preventDefault();
                              onOpenRecordDetail(rec);
                            }
                          }}
                          className={toneCn(
                            "tone-focus rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3 transition-opacity duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
                            !rec.locked && "cursor-grab active:cursor-grabbing",
                            isDragging && "opacity-50",
                          )}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => onOpenRecordDetail(rec)}
                              className="tone-focus flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
                            >
                              {rec.locked ? (
                                <Lock
                                  aria-label={t("tables.lockedRow")}
                                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              ) : (
                                <GripVertical
                                  aria-hidden="true"
                                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-faint)]"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              )}
                              <span className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)] hover:underline">
                                {cardTitle}
                              </span>
                            </button>
                            <div className="flex shrink-0 items-center gap-1">
                              <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                #{rec.auto_number}
                              </span>
                              <ToneDropdownMenu
                                items={cardMenuItems}
                                locale={toneLocale}
                                align="end"
                                trigger={
                                  <ToneButton
                                    variant="ghost"
                                    size="icon-sm"
                                    aria-label={td("tables.ext.kanbanCardActions", {
                                      num: rec.auto_number,
                                    })}
                                    className="tone-touch-target h-6 w-6 text-[var(--tone-ink-muted)]"
                                  >
                                    <MoreHorizontal
                                      className="h-3.5 w-3.5"
                                      strokeWidth={TONE_ICON_STROKE}
                                      absoluteStrokeWidth
                                    />
                                  </ToneButton>
                                }
                              />
                            </div>
                          </div>

                          {summaryFields.length > 0 && (
                            <dl className="mt-2 space-y-1">
                              {summaryFields.map((sf) => {
                                const val = getRecordFieldValue(rec, sf);
                                const anomaly = isCellAnomaly(
                                  sf,
                                  val,
                                  rec.cell_sources?.[sf.field_key],
                                );
                                return (
                                  <div
                                    key={sf.id}
                                    className="flex items-center justify-between gap-2 text-[length:var(--tone-text-xs)]"
                                  >
                                    <dt className="truncate text-[var(--tone-ink-muted)]">
                                      {sf.name}
                                    </dt>
                                    <dd
                                      className={toneCn(
                                        "font-sans tone-tabular truncate font-medium",
                                        anomaly
                                          ? "text-[var(--tone-danger-ink)]"
                                          : "text-[var(--tone-ink)]",
                                      )}
                                    >
                                      {formatCellValue(sf, val, rec, locale)}
                                    </dd>
                                  </div>
                                );
                              })}
                            </dl>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>

                {kanbanGroupField && !isFormulaField(kanbanGroupField) && (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="mt-2.5 w-full justify-start text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                    onClick={() =>
                      void onAddCardInLane(kanbanGroupField, lane === ungroupedLabel ? "" : lane)
                    }
                  >
                    <Plus
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {td("tables.ext.addCardInLane")}
                  </ToneButton>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
