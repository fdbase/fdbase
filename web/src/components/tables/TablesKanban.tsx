import {
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  GripVertical,
  Link2,
  Lock,
  MoreHorizontal,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneTooltip } from "@/components/ui/tooltip";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import {
  type KanbanViewConfig,
  getRecordFieldValue,
  isCellAnomaly,
  shouldIgnoreEnterForIME,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { TableField, TableRecord } from "@/types";
import { SelectChoicePill, TableCellDisplay } from "./table-cells";
import {
  type SelectToneColor,
  extractNumericValue,
  formatCellValue,
  formatCurrencyAmount,
  getSelectToneStyle,
  isFormulaField,
  isSingleSelectField,
  localizeBilingualLabel,
  normalizePercentDisplayNumber,
  normalizeSelectChoices,
  resolveFieldCurrencyCode,
  resolveSelectChoice,
} from "./table-format";

interface KanbanLaneModel {
  /** Canonical stored value ("" for ungrouped) */
  value: string;
  /** Localized display label */
  label: string;
  color: SelectToneColor;
  records: TableRecord[];
}

interface TablesKanbanProps {
  fields: TableField[];
  records: TableRecord[];
  totalRecords?: number;
  maxLimit?: number;
  hasActiveFilters?: boolean;
  preferredGroupFieldKey?: string;
  kanbanConfig?: KanbanViewConfig;
  relationLabels?: ReadonlyMap<string, string>;
  onChangeKanbanConfig?: (patch: Partial<KanbanViewConfig>) => void;
  onMoveCard: (
    record: TableRecord,
    groupField: TableField,
    nextLaneValue: string,
    nextLaneLabel: string,
  ) => Promise<boolean | void>;
  onAddCardInLane: (
    groupField: TableField,
    laneValue: string,
    titleField?: TableField,
    titleText?: string,
  ) => Promise<void>;
  onOpenRecordDetail: (record: TableRecord) => void;
  onDuplicateRecord?: (record: TableRecord) => void;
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
  kanbanConfig = {},
  relationLabels,
  onChangeKanbanConfig,
  onMoveCard,
  onAddCardInLane,
  onOpenRecordDetail,
  onDuplicateRecord,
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
  const [localCollapsed, setLocalCollapsed] = useState<Set<string>>(() => new Set());
  const [quickCreateLane, setQuickCreateLane] = useState<string | null>(null);
  const [quickCardTitle, setQuickCardTitle] = useState("");
  const [creatingCard, setCreatingCard] = useState(false);
  const imeComposingRef = useRef(false);
  const imeEndAtRef = useRef(0);

  const collapsedSet = useMemo(() => {
    if (kanbanConfig.collapsed_lanes) {
      return new Set(kanbanConfig.collapsed_lanes);
    }
    return localCollapsed;
  }, [kanbanConfig.collapsed_lanes, localCollapsed]);

  function toggleCollapseLane(laneValue: string) {
    const next = new Set(collapsedSet);
    if (next.has(laneValue)) next.delete(laneValue);
    else next.add(laneValue);
    if (onChangeKanbanConfig) {
      onChangeKanbanConfig({ collapsed_lanes: Array.from(next) });
    } else {
      setLocalCollapsed(next);
    }
  }

  const kanbanGroupField = useMemo(() => {
    const targetKey = preferredGroupFieldKey ?? kanbanConfig.group_field;
    if (targetKey) {
      const explicit = fields.find((f) => f.field_key === targetKey && !isFormulaField(f));
      if (explicit) return explicit;
    }
    return (
      fields.find((f) => isSingleSelectField(f)) ??
      fields.find((f) => f.type === "text" && !isFormulaField(f)) ??
      fields[0] ??
      null
    );
  }, [fields, kanbanConfig.group_field, preferredGroupFieldKey]);

  const titleField = useMemo(() => {
    if (kanbanConfig.title_field) {
      const explicit = fields.find((f) => f.field_key === kanbanConfig.title_field);
      if (explicit) return explicit;
    }
    return (
      fields.find((f) => f.id !== kanbanGroupField?.id && !isFormulaField(f)) ?? fields[0] ?? null
    );
  }, [fields, kanbanConfig.title_field, kanbanGroupField?.id]);

  const summaryFields = useMemo(() => {
    if (kanbanConfig.card_fields) {
      const allowed = new Set(kanbanConfig.card_fields);
      return fields.filter(
        (f) => f.id !== kanbanGroupField?.id && f.id !== titleField?.id && allowed.has(f.field_key),
      );
    }
    return fields
      .filter((f) => f.id !== kanbanGroupField?.id && f.id !== titleField?.id)
      .slice(0, 4);
  }, [fields, kanbanConfig.card_fields, kanbanGroupField?.id, titleField?.id]);

  const laneMetricField = useMemo(() => {
    if (kanbanConfig.summary_field === "__none__" || kanbanConfig.summary_fn === "none") {
      return null;
    }
    if (kanbanConfig.summary_field) {
      return fields.find((f) => f.field_key === kanbanConfig.summary_field) ?? null;
    }
    // Auto-select first currency or number field for instant business pipeline value!
    return (
      fields.find((f) => f.type === "currency") ?? fields.find((f) => f.type === "number") ?? null
    );
  }, [fields, kanbanConfig.summary_field, kanbanConfig.summary_fn]);

  const laneMetricFn = kanbanConfig.summary_fn === "avg" ? "avg" : "sum";
  const hideEmptyFields = kanbanConfig.hide_empty !== false;
  const ungroupedLabel = t("tables.kanbanUngrouped");

  /**
   * Canonical lane grouping:
   * Always groups by stored choice.value (fixing P0 #125 empty-kanban bug!) while
   * rendering localized choice.displayLabel + Tone 8-color dot/pill.
   */
  const kanbanLanes = useMemo<KanbanLaneModel[]>(() => {
    if (!kanbanGroupField) return [];
    const laneMap = new Map<string, KanbanLaneModel>();
    const normalizedChoices = isSingleSelectField(kanbanGroupField)
      ? normalizeSelectChoices(kanbanGroupField)
      : [];

    for (const choice of normalizedChoices) {
      laneMap.set(choice.value, {
        value: choice.value,
        label: localizeBilingualLabel(choice.label, locale),
        color: choice.color,
        records: [],
      });
    }

    for (const rec of records) {
      const raw = getRecordFieldValue(rec, kanbanGroupField);
      let serverLaneVal = "";
      let resolvedLabel = ungroupedLabel;
      let resolvedColor: SelectToneColor = "slate";

      if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
        if (isSingleSelectField(kanbanGroupField)) {
          const resolved = resolveSelectChoice(kanbanGroupField, raw, locale);
          if (resolved) {
            serverLaneVal = resolved.value;
            resolvedLabel = resolved.displayLabel;
            resolvedColor = resolved.color;
          }
        } else {
          serverLaneVal = String(raw).trim();
          resolvedLabel = serverLaneVal;
        }
      }

      const laneKey = rec.id in optimisticLanes ? optimisticLanes[rec.id]! : serverLaneVal;
      let lane = laneMap.get(laneKey);
      if (!lane) {
        const optChoice =
          laneKey && isSingleSelectField(kanbanGroupField)
            ? resolveSelectChoice(kanbanGroupField, laneKey, locale)
            : null;
        lane = {
          value: laneKey,
          label: laneKey === "" ? ungroupedLabel : (optChoice?.displayLabel ?? resolvedLabel),
          color: laneKey === "" ? "slate" : (optChoice?.color ?? resolvedColor),
          records: [],
        };
        laneMap.set(laneKey, lane);
      }
      lane.records.push(rec);
    }

    return Array.from(laneMap.values());
  }, [kanbanGroupField, locale, optimisticLanes, records, ungroupedLabel]);

  const canMoveAcrossLanes = Boolean(
    kanbanGroupField && !isFormulaField(kanbanGroupField) && kanbanLanes.length > 1,
  );

  function computeLaneMetricText(laneRecords: TableRecord[]): string | null {
    if (!laneMetricField || laneRecords.length === 0) return null;
    let sum = 0;
    let count = 0;
    for (const rec of laneRecords) {
      const n = extractNumericValue(getRecordFieldValue(rec, laneMetricField));
      if (n !== null) {
        sum += n;
        count += 1;
      }
    }
    if (count === 0) return null;
    const val = laneMetricFn === "avg" ? sum / count : sum;
    if (
      laneMetricField.type === "currency" ||
      typeof laneMetricField.options?.currency === "string"
    ) {
      const cur = resolveFieldCurrencyCode(laneMetricField, laneRecords[0]);
      return formatCurrencyAmount(val, cur, locale);
    }
    if (laneMetricField.type === "percent") {
      const pct = normalizePercentDisplayNumber(val) ?? val;
      return `${pct.toFixed(1)}%`;
    }
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(val);
  }

  async function moveCardToLane(
    rec: TableRecord,
    targetLane: KanbanLaneModel,
    restoreFocus = false,
  ) {
    if (!kanbanGroupField || rec.locked || isFormulaField(kanbanGroupField)) return;
    const rawCurrent = getRecordFieldValue(rec, kanbanGroupField);
    const currentCanonical =
      rawCurrent === null || rawCurrent === undefined || String(rawCurrent).trim() === ""
        ? ""
        : isSingleSelectField(kanbanGroupField)
          ? (resolveSelectChoice(kanbanGroupField, rawCurrent, locale)?.value ?? String(rawCurrent))
          : String(rawCurrent);
    if (currentCanonical === targetLane.value) return;

    setOptimisticLanes((prev) => ({ ...prev, [rec.id]: targetLane.value }));
    let succeeded = false;
    try {
      const result = await onMoveCard(rec, kanbanGroupField, targetLane.value, targetLane.label);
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
        td("tables.ext.kanbanMovedAnnounce", { num: rec.auto_number, lane: targetLane.label }),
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

  function handleDropOnLane(targetLane: KanbanLaneModel) {
    if (!draggingRecordId || !kanbanGroupField) return;
    const rec = records.find((r) => r.id === draggingRecordId);
    setDraggingRecordId(null);
    setDragOverLane(null);
    if (!rec || rec.locked) return;
    void moveCardToLane(rec, targetLane, false);
  }

  async function submitQuickCard(lane: KanbanLaneModel) {
    if (!kanbanGroupField || creatingCard) return;
    const trimmed = quickCardTitle.trim();
    if (!trimmed) return;
    setCreatingCard(true);
    try {
      await onAddCardInLane(kanbanGroupField, lane.value, titleField ?? undefined, trimmed);
      setQuickCardTitle("");
    } finally {
      setCreatingCard(false);
    }
  }

  const isTruncated = typeof totalRecords === "number" && totalRecords > maxLimit;

  return (
    <div ref={boardRef} className="space-y-3">
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {liveAnnouncement}
      </div>

      {isTruncated && (
        <ToneAlert
          tone="info"
          locale={toneLocale}
          title={toneLocale === "zh" ? "看板已截断显示" : "Board view truncated"}
        >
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

      {kanbanLanes.length === 0 ? (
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
        <div className="tone-scrollbar flex min-w-0 max-w-full snap-x snap-mandatory items-start gap-3 overflow-x-auto pb-2 sm:snap-none sm:gap-3.5">
          {kanbanLanes.map((lane, laneIdx) => {
            const isDropTarget = dragOverLane === lane.value;
            const isCollapsed = collapsedSet.has(lane.value);
            const prevLane = laneIdx > 0 ? kanbanLanes[laneIdx - 1]! : null;
            const nextLane = laneIdx < kanbanLanes.length - 1 ? kanbanLanes[laneIdx + 1]! : null;
            const metricText = computeLaneMetricText(lane.records);
            const toneStyle = getSelectToneStyle(lane.color, lane.value);

            if (isCollapsed) {
              return (
                <div
                  key={lane.value || "__ungrouped__"}
                  onDragOver={(e) => {
                    if (!draggingRecordId) return;
                    e.preventDefault();
                    if (dragOverLane !== lane.value) setDragOverLane(lane.value);
                  }}
                  onDragLeave={() => {
                    if (dragOverLane === lane.value) setDragOverLane(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    handleDropOnLane(lane);
                  }}
                  className={toneCn(
                    "flex w-11 shrink-0 flex-col items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]/75 py-2.5 transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
                    isDropTarget && "border-[var(--tone-ink)] bg-[var(--tone-bg-selected)]/50",
                  )}
                >
                  <ToneTooltip content={td("tables.ext.kanbanExpandLane")}>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`${td("tables.ext.kanbanExpandLane")}: ${lane.label}`}
                      onClick={() => toggleCollapseLane(lane.value)}
                      className="h-6 w-6 text-[var(--tone-ink-muted)]"
                    >
                      <ChevronRight
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </ToneTooltip>
                  <span
                    aria-hidden="true"
                    style={{ backgroundColor: toneStyle.dot }}
                    className="h-2 w-2 rounded-full"
                  />
                  <span className="tone-tabular text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                    {lane.records.length}
                  </span>
                  <span
                    style={{ writingMode: "vertical-rl" }}
                    className="max-h-40 truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]"
                  >
                    {lane.label}
                  </span>
                </div>
              );
            }

            return (
              <div
                key={lane.value || "__ungrouped__"}
                role="region"
                aria-label={`${lane.label} (${lane.records.length})`}
                onDragOver={(e) => {
                  if (!draggingRecordId) return;
                  e.preventDefault();
                  if (dragOverLane !== lane.value) setDragOverLane(lane.value);
                }}
                onDragLeave={(e) => {
                  if (
                    dragOverLane === lane.value &&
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
                  "flex max-h-[calc(100dvh-260px)] w-[280px] shrink-0 snap-start flex-col rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/75 p-2.5 transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] sm:w-[300px]",
                  isDropTarget && "bg-[var(--tone-bg-selected)]/40 ring-1 ring-[var(--tone-ink)]",
                )}
              >
                {/* Sticky Lane Header: Semantic Pill + Count + Live Metric Sum + Collapse */}
                <div className="mb-2 flex items-center justify-between gap-1.5 px-0.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <SelectChoicePill
                      label={lane.label}
                      color={lane.color}
                      fallbackKey={lane.value || "__ungrouped__"}
                    />
                    <span className="tone-tabular shrink-0 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                      {lane.records.length}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {metricText && (
                      <span className="tone-tabular max-w-[116px] truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                        {metricText}
                      </span>
                    )}
                    <ToneTooltip content={td("tables.ext.kanbanCollapseLane")}>
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`${td("tables.ext.kanbanCollapseLane")}: ${lane.label}`}
                        onClick={() => toggleCollapseLane(lane.value)}
                        className="h-6 w-6 text-[var(--tone-ink-muted)]"
                      >
                        <ChevronLeft
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    </ToneTooltip>
                  </div>
                </div>

                {/* Independently Scrollable Cards Container */}
                <div className="tone-scrollbar min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
                  {isDropTarget && (
                    <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)]/80 px-3 py-2 text-center text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] ring-1 ring-inset ring-[var(--tone-border-strong)]">
                      {lane.label}
                    </div>
                  )}

                  {lane.records.length === 0 && !isDropTarget ? (
                    <div className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)]/55 px-3 py-5 text-center text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {t("tables.kanbanEmpty")}
                    </div>
                  ) : (
                    lane.records.map((rec) => {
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
                      const otherLanes = kanbanLanes.filter((l) => l.value !== lane.value);

                      const visibleCardFields = summaryFields.filter((sf) => {
                        if (!hideEmptyFields) return true;
                        const v = getRecordFieldValue(rec, sf);
                        return (
                          v !== null &&
                          v !== undefined &&
                          v !== "" &&
                          (!Array.isArray(v) || v.length > 0)
                        );
                      });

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
                        ...(onDuplicateRecord
                          ? [
                              {
                                id: "duplicate-card",
                                label: td("tables.ext.duplicateRow"),
                                icon: (
                                  <Copy
                                    className="h-3.5 w-3.5"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                ),
                                onSelect: () => onDuplicateRecord(rec),
                              },
                            ]
                          : []),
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
                                  ? td("tables.ext.kanbanMovePrev", { lane: prevLane.label })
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
                                  if (prevLane) void moveCardToLane(rec, prevLane, false);
                                },
                              },
                              {
                                id: "move-next",
                                label: nextLane
                                  ? td("tables.ext.kanbanMoveNext", { lane: nextLane.label })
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
                                  if (nextLane) void moveCardToLane(rec, nextLane, false);
                                },
                              },
                              ...(otherLanes.length > 0
                                ? [
                                    {
                                      type: "submenu" as const,
                                      id: "move-to-lane",
                                      label: td("tables.ext.kanbanMoveToColumn"),
                                      children: otherLanes.map((target) => ({
                                        id: `lane-${target.value || "__empty__"}`,
                                        label: target.label,
                                        onSelect: () => void moveCardToLane(rec, target, false),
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
                        <ToneCard
                          key={rec.id}
                          radius="md"
                          data-kanban-card={rec.id}
                          tabIndex={0}
                          role="article"
                          aria-roledescription={td("tables.ext.kanbanCardRole")}
                          aria-label={
                            canMoveThisCard
                              ? td("tables.ext.kanbanCardAria", {
                                  title: cardTitle,
                                  num: rec.auto_number,
                                  lane: lane.label,
                                })
                              : `${cardTitle} (#${rec.auto_number}), ${lane.label}`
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
                                void moveCardToLane(rec, prevLane, true);
                              }
                            } else if (
                              e.key === "ArrowRight" &&
                              (isCardSelf || e.altKey) &&
                              canMoveThisCard
                            ) {
                              if (nextLane) {
                                e.preventDefault();
                                void moveCardToLane(rec, nextLane, true);
                              }
                            } else if (
                              e.key === "Enter" &&
                              isCardSelf &&
                              !e.nativeEvent.isComposing &&
                              e.keyCode !== 229
                            ) {
                              e.preventDefault();
                              onOpenRecordDetail(rec);
                            }
                          }}
                          className={toneCn(
                            "tone-focus p-3 transition-opacity duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)] hover:border-[var(--tone-border-hover)]",
                            !rec.locked && "cursor-grab active:cursor-grabbing",
                            isDragging && "opacity-40",
                          )}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              onClick={() => onOpenRecordDetail(rec)}
                              className="h-auto min-w-0 flex-1 justify-start gap-1.5 px-0 py-0 text-left hover:bg-transparent"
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
                            </ToneButton>
                            <div className="flex shrink-0 items-center gap-1">
                              <span className="tone-tabular font-sans text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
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

                          {visibleCardFields.length > 0 && (
                            <dl className="mt-2.5 space-y-1.5 border-t border-[var(--tone-border-subtle)] pt-2">
                              {visibleCardFields.map((sf) => {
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
                                    <dt className="max-w-[44%] shrink-0 truncate text-[var(--tone-ink-muted)]">
                                      {sf.name}
                                    </dt>
                                    <dd className="min-w-0 flex-1 text-right">
                                      <TableCellDisplay
                                        field={sf}
                                        value={val}
                                        record={rec}
                                        locale={locale}
                                        isCritical={anomaly}
                                        compact
                                        relationLabels={relationLabels}
                                      />
                                    </dd>
                                  </div>
                                );
                              })}
                            </dl>
                          )}
                        </ToneCard>
                      );
                    })
                  )}
                </div>

                {/* Sticky Lane Footer: Inline Quick-Create Card */}
                {kanbanGroupField && !isFormulaField(kanbanGroupField) && (
                  <div className="mt-2 shrink-0">
                    {quickCreateLane === lane.value ? (
                      <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] p-2">
                        <ToneInput
                          size="sm"
                          autoFocus
                          value={quickCardTitle}
                          onCompositionStart={() => {
                            imeComposingRef.current = true;
                          }}
                          onCompositionEnd={() => {
                            imeComposingRef.current = false;
                            imeEndAtRef.current = Date.now();
                          }}
                          onChange={(e) => setQuickCardTitle(e.target.value)}
                          onKeyDown={(e) => {
                            if (
                              e.nativeEvent.isComposing ||
                              e.keyCode === 229 ||
                              shouldIgnoreEnterForIME(
                                e,
                                imeComposingRef.current,
                                imeEndAtRef.current,
                              )
                            ) {
                              return;
                            }
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void submitQuickCard(lane);
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              setQuickCreateLane(null);
                              setQuickCardTitle("");
                            }
                          }}
                          placeholder={td("tables.ext.kanbanQuickCardPlaceholder")}
                        />
                        <div className="flex items-center justify-end gap-1.5">
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t("common.cancel")}
                            onClick={() => {
                              setQuickCreateLane(null);
                              setQuickCardTitle("");
                            }}
                            className="h-6 w-6"
                          >
                            <X
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                          <ToneButton
                            variant="primary"
                            size="xs"
                            loading={creatingCard}
                            disabled={!quickCardTitle.trim()}
                            onClick={() => void submitQuickCard(lane)}
                          >
                            {td("tables.ext.kanbanQuickCardAdd")}
                          </ToneButton>
                        </div>
                      </div>
                    ) : (
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        className="w-full justify-start text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                        onClick={() => {
                          setQuickCreateLane(lane.value);
                          setQuickCardTitle("");
                        }}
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
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
