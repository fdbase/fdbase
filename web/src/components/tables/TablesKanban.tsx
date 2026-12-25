import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCorners,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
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
import { apiData, type TableQueryFilter } from "@/lib/api-data";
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
  tableId?: string;
  fields: TableField[];
  records: TableRecord[];
  totalRecords?: number;
  maxLimit?: number;
  hasActiveFilters?: boolean;
  search?: string;
  serverFilters?: ReadonlyArray<TableQueryFilter>;
  filterConjunction?: "and" | "or";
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

const LANE_PAGE_BATCH = 50;

function KanbanDroppableShell({
  laneValue,
  className,
  role,
  ariaLabel,
  children,
}: {
  laneValue: string;
  className: string;
  role?: string;
  ariaLabel?: string;
  children: React.ReactNode;
}) {
  const { setNodeRef } = useDroppable({
    id: `lane:${laneValue || "__ungrouped__"}`,
    data: { laneValue },
  });
  return (
    <div ref={setNodeRef} role={role} aria-label={ariaLabel} className={className}>
      {children}
    </div>
  );
}

function KanbanDraggableShell({
  recordId,
  disabled,
  children,
}: {
  recordId: string;
  disabled: boolean;
  children: (dragProps: {
    setNodeRef: (el: HTMLElement | null) => void;
    style: React.CSSProperties | undefined;
    attributes: ReturnType<typeof useDraggable>["attributes"];
    listeners: ReturnType<typeof useDraggable>["listeners"];
    isDragging: boolean;
  }) => React.ReactNode;
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: `card:${recordId}`,
    disabled,
    data: { recordId },
  });
  const style = transform ? { transform: CSS.Translate.toString(transform) } : undefined;
  return <>{children({ setNodeRef, style, attributes, listeners, isDragging })}</>;
}

export function TablesKanban({
  tableId,
  fields,
  records,
  totalRecords,
  maxLimit = 500,
  hasActiveFilters = false,
  search,
  serverFilters,
  filterConjunction = "and",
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

  const boardRef = useRef<HTMLDivElement | null>(null);
  const [draggingRecordId, setDraggingRecordId] = useState<string | null>(null);
  const [dragOverLane, setDragOverLane] = useState<string | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");
  const [localCollapsed, setLocalCollapsed] = useState<Set<string>>(() => new Set());
  const [quickCreateLane, setQuickCreateLane] = useState<string | null>(null);
  const [quickCardTitle, setQuickCardTitle] = useState("");
  const [creatingCard, setCreatingCard] = useState(false);
  const [loadingLane, setLoadingLane] = useState<string | null>(null);
  const imeComposingRef = useRef(false);
  const imeEndAtRef = useRef(0);

  const filterResetSig = useMemo(
    () => JSON.stringify({ s: search ?? "", f: serverFilters ?? [], c: filterConjunction }),
    [filterConjunction, search, serverFilters],
  );
  const laneCacheScopeKey = `${tableId ?? ""}\0${preferredGroupFieldKey ?? kanbanConfig.group_field ?? ""}\0${filterResetSig}`;

  const [scopedLaneState, setScopedLaneState] = useState<{
    scopeKey: string;
    optimisticLanes: Record<string, string>;
    extraLaneRecords: Record<string, TableRecord[]>;
    laneCursors: Record<string, { offset: number; total?: number; exhausted?: boolean }>;
  }>({
    scopeKey: "",
    optimisticLanes: {},
    extraLaneRecords: {},
    laneCursors: {},
  });

  const activeLaneState = useMemo(
    () =>
      scopedLaneState.scopeKey === laneCacheScopeKey
        ? scopedLaneState
        : {
            scopeKey: laneCacheScopeKey,
            optimisticLanes: {} as Record<string, string>,
            extraLaneRecords: {} as Record<string, TableRecord[]>,
            laneCursors: {} as Record<
              string,
              { offset: number; total?: number; exhausted?: boolean }
            >,
          },
    [laneCacheScopeKey, scopedLaneState],
  );
  const { optimisticLanes, extraLaneRecords, laneCursors } = activeLaneState;

  const setOptimisticLanes = (
    updater: (prev: Record<string, string>) => Record<string, string>,
  ) => {
    setScopedLaneState((prev) => {
      const base =
        prev.scopeKey === laneCacheScopeKey
          ? prev
          : {
              scopeKey: laneCacheScopeKey,
              optimisticLanes: {},
              extraLaneRecords: {},
              laneCursors: {},
            };
      return { ...base, optimisticLanes: updater(base.optimisticLanes) };
    });
  };

  const setExtraLaneRecords = (
    updater: (prev: Record<string, TableRecord[]>) => Record<string, TableRecord[]>,
  ) => {
    setScopedLaneState((prev) => {
      const base =
        prev.scopeKey === laneCacheScopeKey
          ? prev
          : {
              scopeKey: laneCacheScopeKey,
              optimisticLanes: {},
              extraLaneRecords: {},
              laneCursors: {},
            };
      return { ...base, extraLaneRecords: updater(base.extraLaneRecords) };
    });
  };

  const setLaneCursors = (
    updater: (
      prev: Record<string, { offset: number; total?: number; exhausted?: boolean }>,
    ) => Record<string, { offset: number; total?: number; exhausted?: boolean }>,
  ) => {
    setScopedLaneState((prev) => {
      const base =
        prev.scopeKey === laneCacheScopeKey
          ? prev
          : {
              scopeKey: laneCacheScopeKey,
              optimisticLanes: {},
              extraLaneRecords: {},
              laneCursors: {},
            };
      return { ...base, laneCursors: updater(base.laneCursors) };
    });
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor),
  );

  const allLoadedRecords = useMemo(() => {
    const byId = new Map<string, TableRecord>();
    for (const r of records) byId.set(r.id, r);
    for (const list of Object.values(extraLaneRecords)) {
      for (const r of list) {
        if (!byId.has(r.id)) byId.set(r.id, r);
      }
    }
    return Array.from(byId.values());
  }, [extraLaneRecords, records]);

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

    for (const rec of allLoadedRecords) {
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
  }, [allLoadedRecords, kanbanGroupField, locale, optimisticLanes, ungroupedLabel]);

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
        t("tables.ext.kanbanMovedAnnounce", { num: rec.auto_number, lane: targetLane.label }),
      );
      if (restoreFocus && typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          const el = boardRef.current?.querySelector<HTMLElement>(`[data-kanban-card="${rec.id}"]`);
          el?.focus();
        });
      }
    } else {
      setLiveAnnouncement(t("tables.ext.kanbanMoveFailedAnnounce", { num: rec.auto_number }));
    }
  }

  function handleDndDragStart(event: DragStartEvent) {
    const recId = event.active.data.current?.recordId as string | undefined;
    if (recId) setDraggingRecordId(recId);
  }

  function handleDndDragOver(event: DragOverEvent) {
    const laneVal = event.over?.data.current?.laneValue as string | undefined;
    setDragOverLane(laneVal !== undefined ? laneVal : null);
  }

  function handleDndDragEnd(event: DragEndEvent) {
    const recId = event.active.data.current?.recordId as string | undefined;
    const targetLaneVal = event.over?.data.current?.laneValue as string | undefined;
    setDraggingRecordId(null);
    setDragOverLane(null);
    if (!recId || targetLaneVal === undefined || !kanbanGroupField) return;
    const rec = allLoadedRecords.find((r) => r.id === recId);
    const targetLane = kanbanLanes.find((l) => l.value === targetLaneVal);
    if (!rec || rec.locked || !targetLane) return;
    void moveCardToLane(rec, targetLane, false);
  }

  async function handleLoadMoreInLane(lane: KanbanLaneModel) {
    if (!tableId || !kanbanGroupField || loadingLane) return;
    const laneKey = lane.value || "__ungrouped__";
    const curState = laneCursors[laneKey];
    const nextOffset = curState?.offset ?? lane.records.length;
    setLoadingLane(laneKey);
    try {
      const laneFilter: TableQueryFilter = lane.value
        ? { field: kanbanGroupField.field_key, op: "eq", value: lane.value }
        : { field: kanbanGroupField.field_key, op: "is_empty" };
      const extraFilters =
        serverFilters && serverFilters.length > 0 && filterConjunction === "and"
          ? [...serverFilters]
          : [];
      const res = await apiData.queryTableRecords(tableId, {
        limit: LANE_PAGE_BATCH,
        offset: nextOffset,
        ...(search?.trim() ? { search: search.trim() } : {}),
        filters: [laneFilter, ...extraFilters],
        filter_conjunction: "and",
      });
      const fetched = res.items ?? [];
      setExtraLaneRecords((prev) => ({
        ...prev,
        [laneKey]: [...(prev[laneKey] ?? []), ...fetched],
      }));
      setLaneCursors((prev) => ({
        ...prev,
        [laneKey]: {
          offset: nextOffset + fetched.length,
          total: res.total,
          exhausted:
            fetched.length < LANE_PAGE_BATCH || nextOffset + fetched.length >= (res.total ?? 0),
        },
      }));
    } catch {
      // Silently ignore when offline
    } finally {
      setLoadingLane(null);
    }
  }

  const draggingRecord = useMemo(
    () =>
      draggingRecordId ? (allLoadedRecords.find((r) => r.id === draggingRecordId) ?? null) : null,
    [allLoadedRecords, draggingRecordId],
  );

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
        <ToneAlert tone="info" locale={toneLocale} title={t("tables.ext.kanbanTruncatedTitle")}>
          <span className="tone-tabular">
            {t("tables.ext.kanbanTruncatedNotice", { shown: maxLimit, total: totalRecords })}
          </span>
        </ToneAlert>
      )}

      {kanbanGroupField && !isSingleSelectField(kanbanGroupField) && (
        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {preferredGroupFieldKey
            ? t("tables.ext.kanbanNoSelectCustomGroup", { field: kanbanGroupField.name })
            : t("tables.kanbanNoSelectField")}
        </p>
      )}

      {kanbanLanes.length === 0 ? (
        <div className="py-6">
          <ToneEmptyState
            compact
            illustration="empty"
            title={t("tables.ext.kanbanEmptyBoardTitle")}
            description={t("tables.ext.kanbanEmptyBoardDesc")}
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
        <DndContext
          sensors={sensors}
          collisionDetection={closestCorners}
          onDragStart={handleDndDragStart}
          onDragOver={handleDndDragOver}
          onDragEnd={handleDndDragEnd}
          onDragCancel={() => {
            setDraggingRecordId(null);
            setDragOverLane(null);
          }}
        >
          <div className="tone-scrollbar flex min-w-0 max-w-full snap-x snap-mandatory items-start gap-3 overflow-x-auto pb-2 sm:snap-none sm:gap-3.5">
            {kanbanLanes.map((lane, laneIdx) => {
              const isDropTarget = dragOverLane === lane.value;
              const isCollapsed = collapsedSet.has(lane.value);
              const prevLane = laneIdx > 0 ? kanbanLanes[laneIdx - 1]! : null;
              const nextLane = laneIdx < kanbanLanes.length - 1 ? kanbanLanes[laneIdx + 1]! : null;
              const metricText = computeLaneMetricText(lane.records);
              const toneStyle = getSelectToneStyle(lane.color, lane.value);
              const laneKey = lane.value || "__ungrouped__";
              const laneCursor = laneCursors[laneKey];
              const canLoadMoreLane =
                Boolean(tableId && kanbanGroupField) &&
                !laneCursor?.exhausted &&
                (isTruncated ||
                  (laneCursor?.total !== undefined && lane.records.length < laneCursor.total));

              if (isCollapsed) {
                return (
                  <KanbanDroppableShell
                    key={laneKey}
                    laneValue={lane.value}
                    className={toneCn(
                      "flex w-11 shrink-0 flex-col items-center gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]/75 py-2.5 transition-colors duration-[var(--tone-dur-instant)] ease-[var(--tone-ease-out)]",
                      isDropTarget && "border-[var(--tone-ink)] bg-[var(--tone-bg-selected)]/50",
                    )}
                  >
                    <ToneTooltip content={t("tables.ext.kanbanExpandLane")}>
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`${t("tables.ext.kanbanExpandLane")}: ${lane.label}`}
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
                  </KanbanDroppableShell>
                );
              }

              return (
                <KanbanDroppableShell
                  key={laneKey}
                  laneValue={lane.value}
                  role="region"
                  ariaLabel={`${lane.label} (${lane.records.length})`}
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
                      <ToneTooltip content={t("tables.ext.kanbanCollapseLane")}>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`${t("tables.ext.kanbanCollapseLane")}: ${lane.label}`}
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
                            label: t("tables.ext.openDetails"),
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
                                  label: t("tables.ext.duplicateRow"),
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
                                  label: t("vault.ext.copyUri"),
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
                                    ? t("tables.ext.kanbanMovePrev", { lane: prevLane.label })
                                    : t("tables.ext.kanbanMovePrevFallback"),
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
                                    ? t("tables.ext.kanbanMoveNext", { lane: nextLane.label })
                                    : t("tables.ext.kanbanMoveNextFallback"),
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
                                        label: t("tables.ext.kanbanMoveToColumn"),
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
                                  label: t("tables.ext.deleteRow"),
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
                          <KanbanDraggableShell
                            key={rec.id}
                            recordId={rec.id}
                            disabled={Boolean(rec.locked)}
                          >
                            {({
                              setNodeRef,
                              style,
                              attributes,
                              listeners,
                              isDragging: dndDragging,
                            }) => (
                              <div ref={setNodeRef} style={style}>
                                <ToneCard
                                  radius="md"
                                  data-kanban-card={rec.id}
                                  {...attributes}
                                  {...listeners}
                                  tabIndex={0}
                                  role="article"
                                  aria-roledescription={t("tables.ext.kanbanCardRole")}
                                  aria-label={
                                    canMoveThisCard
                                      ? t("tables.ext.kanbanCardAria", {
                                          title: cardTitle,
                                          num: rec.auto_number,
                                          lane: lane.label,
                                        })
                                      : `${cardTitle} (#${rec.auto_number}), ${lane.label}`
                                  }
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
                                    (isDragging || dndDragging) && "opacity-40",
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
                                            aria-label={t("tables.ext.kanbanCardActions", {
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
                              </div>
                            )}
                          </KanbanDraggableShell>
                        );
                      })
                    )}

                    {canLoadMoreLane && (
                      <ToneButton
                        variant="ghost"
                        size="xs"
                        loading={loadingLane === laneKey}
                        onClick={() => void handleLoadMoreInLane(lane)}
                        className="w-full justify-center gap-1 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                      >
                        <ChevronDown
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("tables.kanban.loadMoreInLane")}
                      </ToneButton>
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
                            placeholder={t("tables.ext.kanbanQuickCardPlaceholder")}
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
                              {t("tables.ext.kanbanQuickCardAdd")}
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
                          {t("tables.ext.addCardInLane")}
                        </ToneButton>
                      )}
                    </div>
                  )}
                </KanbanDroppableShell>
              );
            })}
          </div>
          <DragOverlay>
            {draggingRecord ? (
              <ToneCard
                radius="md"
                className="w-[272px] border-[var(--tone-accent)] p-3 shadow-[var(--tone-shadow-lg)]"
              >
                <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  <span className="truncate">
                    {titleField
                      ? formatCellValue(
                          titleField,
                          getRecordFieldValue(draggingRecord, titleField),
                          draggingRecord,
                          locale,
                        )
                      : `#${draggingRecord.auto_number}`}
                  </span>
                  <span className="tone-tabular shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    #{draggingRecord.auto_number}
                  </span>
                </div>
              </ToneCard>
            ) : null}
          </DragOverlay>
        </DndContext>
      )}
    </div>
  );
}
