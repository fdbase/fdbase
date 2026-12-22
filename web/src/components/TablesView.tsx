import {
  BookmarkPlus,
  Columns3,
  Download,
  FileInput,
  GitCompareArrows,
  LayoutGrid,
  MoreHorizontal,
  PackagePlus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Table2,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api, isAbortError } from "@/api";
import type { SourceBboxTarget } from "@/components/SourceBboxViewer";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneFloatingBar } from "@/components/ui/floating-bar";
import { TONE_ICON_STROKE, ToneStatusIcon } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneLabel } from "@/components/ui/label";
import { TonePagination } from "@/components/ui/pagination";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTabs, type ToneTabItem } from "@/components/ui/tabs";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import {
  apiData,
  sanitizeBatchOperationForServer,
  type TableAggregateResponse,
  useDataT,
} from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { type FdbNavigateHandler, buildFdbUri } from "@/lib/navigation";
import {
  type AnomalyFilterMode,
  type AnomalyLevel,
  buildCsvFromRecords,
  classifyCellAnomaly,
  countRecordAnomalies,
  deriveIdentifierFromName,
  filterDiffRowsForReview,
  filterRecordsForReview,
  getRecordFieldValue,
  isValidTableSlug,
  shouldIgnoreEnterForIME,
} from "@/lib/tables-ux";
import type {
  BatchDiffItem,
  BatchOperation,
  BatchProposeResponse,
  CellSource,
  SampleKitInfo,
  SpaceSummary,
  TableField,
  TableFieldType,
  TableRecord,
  TableSummary,
  TableView,
} from "@/types";
import {
  coerceInputValue,
  compareRecordValues,
  extractSelectChoices,
  formatCellValue,
  isFormulaField,
  isSingleSelectField,
  normalizeCellSource,
} from "./tables/table-format";
import {
  type LiveSourceCellItem,
  type NormalizedDiffRow,
  TablesDiffSheet,
} from "./tables/TablesDiffSheet";
import { type TableSortState, TablesGrid } from "./tables/TablesGrid";
import { TablesKanban } from "./tables/TablesKanban";
import {
  DeleteFieldImpactModal,
  TableCsvImportModal,
  TableFieldModal,
} from "./tables/TablesModals";
import { TablesRecordDrawer } from "./tables/TablesRecordDrawer";

const SourceBboxViewer = lazy(() =>
  import("./SourceBboxViewer").then((m) => ({ default: m.SourceBboxViewer })),
);
const CollabDrawer = lazy(() =>
  import("./CollabDrawer").then((m) => ({ default: m.CollabDrawer })),
);

const TABLE_PAGE_SIZE = 50;

interface TablesViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  currentUserId?: string;
  onSelectSpace: (slug: string) => void;
  onOpenSourceFile: (spaceSlug: string, relPath: string) => void;
  onSampleInstalled?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  initialRecordId?: string;
}

type ActiveViewMode = "grid" | "kanban" | "form";

const DEFAULT_SAMPLE_KIT = "trade-quote-bilingual";

export function TablesView({
  spaces,
  selectedSpaceSlug,
  currentUserId,
  onSelectSpace,
  onOpenSourceFile,
  onSampleInstalled,
  onNavigateUri,
  initialTargetId,
  initialRecordId,
}: TablesViewProps) {
  const { locale, toneLocale, t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const td = useDataT();

  const [tables, setTables] = useState<TableSummary[]>([]);
  const [selectedTableId, setSelectedTableId] = useState<string>(initialTargetId ?? "");
  const [tableDetail, setTableDetail] = useState<TableSummary | null>(null);
  const [fields, setFields] = useState<TableField[]>([]);
  const [savedViews, setSavedViews] = useState<TableView[]>([]);
  const [activeSavedViewId, setActiveSavedViewId] = useState<string | null>(null);
  const [records, setRecords] = useState<TableRecord[]>([]);
  const [deepLinkedRecord, setDeepLinkedRecord] = useState<TableRecord | null>(null);
  const [totalRecords, setTotalRecords] = useState(0);

  // Live group/aggregate summary bar (Grid) & Kanban column grouping (decoupled)
  const [groupByFieldKey, setGroupByFieldKey] = useState<string>("__none__");
  const [kanbanGroupFieldKey, setKanbanGroupFieldKey] = useState<string>("__auto__");
  const [aggregateResult, setAggregateResult] = useState<TableAggregateResponse | null>(null);
  const imeComposingRef = useRef(false);
  const imeLastEndAtRef = useRef(0);

  // Save custom view modal
  const [saveViewOpen, setSaveViewOpen] = useState(false);
  const [newViewName, setNewViewName] = useState("");
  const [savingView, setSavingView] = useState(false);
  const [loadedSpaceKey, setLoadedSpaceKey] = useState<string | null>(null);
  const [loadedTableKey, setLoadedTableKey] = useState<string | null>(null);
  const [spaceRefreshTick, setSpaceRefreshTick] = useState(0);
  const [schemaRefreshTick, setSchemaRefreshTick] = useState(0);
  const [tableRefreshTick, setTableRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const preferTableIdRef = useRef<string | null>(null);
  const selectedTableIdRef = useRef<string>(selectedTableId);
  useEffect(() => {
    selectedTableIdRef.current = selectedTableId;
  }, [selectedTableId]);
  const lastBatchesFetchedRef = useRef<{ tableId: string; ts: number } | null>(null);
  const recordVersionsRef = useRef<Map<string, number>>(new Map());
  const recordPatchQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const [collabTarget, setCollabTarget] = useState<{ uri: string; title: string } | null>(null);

  const [viewMode, setViewMode] = useState<ActiveViewMode>("grid");
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [rowSearch, setRowSearch] = useState("");
  const [anomalyFilter, setAnomalyFilter] = useState<AnomalyFilterMode>("all");
  const [sortState, setSortState] = useState<TableSortState | null>(null);

  const effectiveLimit = viewMode === "kanban" ? 500 : TABLE_PAGE_SIZE;
  const effectiveOffset = viewMode === "kanban" ? 0 : (page - 1) * TABLE_PAGE_SIZE;
  const loadingTables = loadedSpaceKey !== `${selectedSpaceSlug}\0${spaceRefreshTick}`;
  const tableLoadKey = `${selectedTableId}\0${effectiveLimit}\0${effectiveOffset}\0${sortState?.fieldKey ?? ""}\0${sortState?.dir ?? ""}\0${tableRefreshTick}`;
  const loadingData = Boolean(selectedTableId) && loadedTableKey !== tableLoadKey;
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(() => new Set());
  const [savingCellKey, setSavingCellKey] = useState<string | null>(null);

  // Record detail side-drawer
  const [detailRecordId, setDetailRecordId] = useState<string | null>(initialRecordId ?? null);
  const [dismissedRecordId, setDismissedRecordId] = useState<string | null>(null);
  const [savingDetail, setSavingDetail] = useState(false);
  const [deletingDetail, setDeletingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [pendingDeleteRecord, setPendingDeleteRecord] = useState<TableRecord | null>(null);

  // Right-side Source BBox Viewer state
  const [sourceTarget, setSourceTarget] = useState<SourceBboxTarget | null>(null);

  // Sample kit install
  const [samples, setSamples] = useState<SampleKitInfo[]>([]);
  const [installingSampleKit, setInstallingSampleKit] = useState<string | null>(null);

  // New table modal & delete table confirm
  const [createTableOpen, setCreateTableOpen] = useState(false);
  const [newTableSlug, setNewTableSlug] = useState("");
  const [newTableName, setNewTableName] = useState("");
  const [newTableDesc, setNewTableDesc] = useState("");
  const [creatingTable, setCreatingTable] = useState(false);
  const [createTableErr, setCreateTableErr] = useState<string | null>(null);
  const [deleteTableOpen, setDeleteTableOpen] = useState(false);
  const [deletingTable, setDeletingTable] = useState(false);

  // Field create/edit & delete impact modal
  const [fieldModalOpen, setFieldModalOpen] = useState(false);
  const [editingField, setEditingField] = useState<TableField | null>(null);
  const [savingField, setSavingField] = useState(false);
  const [fieldModalErr, setFieldModalErr] = useState<string | null>(null);
  const [pendingDeleteField, setPendingDeleteField] = useState<TableField | null>(null);
  const [deletingField, setDeletingField] = useState(false);

  // Bulk delete confirm & CSV import modal
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [csvImportOpen, setCsvImportOpen] = useState(false);
  const [importingCsv, setImportingCsv] = useState(false);
  const [csvImportErr, setCsvImportErr] = useState<string | null>(null);

  // Form view state
  const [formValues, setFormValues] = useState<Record<string, string>>({});
  const [submittingForm, setSubmittingForm] = useState(false);

  // AI Staging Diff Sheet & Batch Undo banner
  const [diffSheetOpen, setDiffSheetOpen] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [exceptionOnly, setExceptionOnly] = useState(false);
  const [pendingBatches, setPendingBatches] = useState<BatchProposeResponse[]>([]);
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [committingBatch, setCommittingBatch] = useState(false);
  const [lastCommittedBatch, setLastCommittedBatch] = useState<{
    batchId: string;
    count: number;
  } | null>(null);
  const [undoingBatch, setUndoingBatch] = useState(false);

  const stagedBatch = useMemo(
    () => pendingBatches.find((b) => b.batch_id === selectedBatchId) ?? pendingBatches[0] ?? null,
    [pendingBatches, selectedBatchId],
  );

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => spaces.map((sp) => ({ value: sp.slug, label: sp.name })),
    [spaces],
  );

  const tableTabItems = useMemo<ReadonlyArray<ToneTabItem<string>>>(
    () =>
      tables.map((tb) => ({
        value: tb.id,
        label: tb.name,
        icon: (
          <Table2
            className="h-3.5 w-3.5 shrink-0"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        ),
      })),
    [tables],
  );

  function handleSelectTableTab(tableId: string) {
    setSelectedTableId(tableId);
    setPage(1);
    setAnomalyFilter("all");
    setSortState(null);
    setGroupByFieldKey("__none__");
    setKanbanGroupFieldKey("__auto__");
    setAggregateResult(null);
    setActiveSavedViewId(null);
    setSelectedRowIds(new Set());
    setSourceTarget(null);
    setPendingBatches([]);
    setSelectedBatchId(null);
    setLastCommittedBatch(null);
    setDetailError(null);
    setDiffError(null);
  }

  const fieldTypeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "text", label: t("tables.fieldType.text") },
      { value: "number", label: t("tables.fieldType.number") },
      { value: "currency", label: t("tables.fieldType.currency") },
      { value: "percent", label: t("tables.fieldType.percent") },
      { value: "single_select", label: t("tables.fieldType.select") },
      { value: "checkbox", label: t("tables.fieldType.checkbox") },
      { value: "date", label: t("tables.fieldType.date") },
      { value: "formula", label: t("tables.fieldType.formula") },
    ],
    [t],
  );

  useEffect(() => {
    let active = true;
    api
      .listSamples()
      .then((list) => {
        if (active) setSamples(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const primarySampleKitId = useMemo(() => {
    const first = samples[0];
    return first?.kit || first?.slug || first?.id || DEFAULT_SAMPLE_KIT;
  }, [samples]);

  const loadTablesForSpace = useCallback((slug: string, preferTableId?: string) => {
    if (!slug) return;
    preferTableIdRef.current = preferTableId ?? null;
    setError(null);
    setSpaceRefreshTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    if (!selectedSpaceSlug) return;
    let active = true;
    const controller = new AbortController();
    const key = `${selectedSpaceSlug}\0${spaceRefreshTick}`;
    api
      .listTables(selectedSpaceSlug, { signal: controller.signal })
      .then((list) => {
        if (!active) return;
        const preferred = preferTableIdRef.current;
        preferTableIdRef.current = null;
        setTables(list);
        setSelectedRowIds(new Set());
        setPage(1);
        const prevId = selectedTableIdRef.current;
        let nextId = "";
        if (preferred && list.some((tb) => tb.id === preferred)) {
          nextId = preferred;
        } else if (
          initialTargetId &&
          list.some((tb) => tb.id === initialTargetId || tb.slug === initialTargetId)
        ) {
          const matched = list.find(
            (tb) => tb.id === initialTargetId || tb.slug === initialTargetId,
          );
          nextId = matched ? matched.id : (list[0]?.id ?? "");
        } else {
          nextId = prevId && list.some((tb) => tb.id === prevId) ? prevId : (list[0]?.id ?? "");
        }
        if (nextId !== prevId) {
          setPendingBatches([]);
          setSelectedBatchId(null);
          setLastCommittedBatch(null);
        }
        setSelectedTableId(nextId);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setTables([]);
        setSelectedTableId("");
        setError(err instanceof Error ? err.message : tRef.current("tables.loadFailed"));
      })
      .finally(() => {
        if (active) setLoadedSpaceKey(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [initialTargetId, selectedSpaceSlug, spaceRefreshTick]);

  function loadSelectedTableData(tableId: string, opts?: { recordsOnly?: boolean }) {
    if (!tableId) {
      setTableDetail(null);
      setFields([]);
      setRecords([]);
      setTotalRecords(0);
      setPendingBatches([]);
      setSelectedBatchId(null);
      return;
    }
    setError(null);
    if (!opts?.recordsOnly) {
      setSchemaRefreshTick((tick) => tick + 1);
    }
    setTableRefreshTick((tick) => tick + 1);
  }

  // Effect A: Table schema, views & pending AI batches (decoupled from pagination/sort)
  useEffect(() => {
    if (!selectedTableId) return;
    let active = true;
    const controller = new AbortController();
    Promise.all([
      api.getTable(selectedTableId, { signal: controller.signal }),
      apiData.listTableBatches(selectedTableId, { signal: controller.signal }).catch(() => []),
    ])
      .then(([detail, batchList]) => {
        if (!active) return;
        setTableDetail(detail.table);
        setSavedViews(detail.views ?? []);
        setFields(detail.fields ?? []);
        setPendingBatches(batchList);
        lastBatchesFetchedRef.current = { tableId: selectedTableId, ts: Date.now() };
        setSelectedBatchId((prev) =>
          prev && batchList.some((b) => b.batch_id === prev)
            ? prev
            : (batchList[0]?.batch_id ?? null),
        );
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : tRef.current("tables.loadFailed"));
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [schemaRefreshTick, selectedTableId]);

  // Effect B: Paginated & sorted records query only (no redundant getTable/listTableBatches)
  useEffect(() => {
    if (!selectedTableId) return;
    let active = true;
    const controller = new AbortController();
    const key = tableLoadKey;
    api
      .queryTableRecords(
        selectedTableId,
        {
          limit: effectiveLimit,
          offset: effectiveOffset,
          sort: sortState ? [{ field: sortState.fieldKey, dir: sortState.dir }] : undefined,
        },
        { signal: controller.signal },
      )
      .then((queryRes) => {
        if (!active) return;
        if (queryRes.fields && queryRes.fields.length > 0) {
          setFields(queryRes.fields);
        }
        const normalizedRecords = queryRes.items.map((rec) => {
          if (typeof rec.data_version === "number") {
            recordVersionsRef.current.set(rec.id, rec.data_version);
          }
          if (!rec.cell_sources) return rec;
          const nextSources: Record<string, CellSource> = {};
          for (const [fk, src] of Object.entries(rec.cell_sources)) {
            const norm = normalizeCellSource(src);
            if (norm) nextSources[fk] = norm;
          }
          return { ...rec, cell_sources: nextSources };
        });
        setRecords(normalizedRecords);
        setTotalRecords(queryRes.total);
        setSelectedRowIds(new Set());
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : tRef.current("tables.loadFailed"));
      })
      .finally(() => {
        if (active) setLoadedTableKey(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [effectiveLimit, effectiveOffset, selectedTableId, sortState, tableLoadKey]);

  // Refresh server-staged pending proposals when opening the AI Diff drawer (skip if freshly loaded)
  useEffect(() => {
    if (!diffSheetOpen || !selectedTableId) return;
    const recent = lastBatchesFetchedRef.current;
    if (recent && recent.tableId === selectedTableId && Date.now() - recent.ts < 3000) {
      return;
    }
    let active = true;
    const controller = new AbortController();
    apiData
      .listTableBatches(selectedTableId, { signal: controller.signal })
      .then((batchList) => {
        if (!active) return;
        lastBatchesFetchedRef.current = { tableId: selectedTableId, ts: Date.now() };
        setPendingBatches(batchList);
        setSelectedBatchId((prev) =>
          prev && batchList.some((b) => b.batch_id === prev)
            ? prev
            : (batchList[0]?.batch_id ?? null),
        );
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, [diffSheetOpen, selectedTableId]);

  const fieldMap = useMemo(() => {
    const map = new Map<string, TableField>();
    for (const f of fields) map.set(f.field_key, f);
    return map;
  }, [fields]);

  const filteredAndSortedRecords = useMemo(() => {
    const filtered = filterRecordsForReview(records, fields, {
      searchQuery: rowSearch,
      anomalyFilter,
    });
    if (!sortState) return filtered;
    const sortField = fieldMap.get(sortState.fieldKey);
    if (!sortField) return filtered;
    return [...filtered].sort((a, b) =>
      compareRecordValues(
        getRecordFieldValue(a, sortField),
        getRecordFieldValue(b, sortField),
        sortState.dir,
      ),
    );
  }, [anomalyFilter, fieldMap, fields, records, rowSearch, sortState]);

  const recordAnomalyStats = useMemo(
    () => countRecordAnomalies(records, fields),
    [fields, records],
  );
  const recordExceptionsCount = recordAnomalyStats.anomalyCells;

  // Fetch deep-linked record if not present in the first loaded page
  useEffect(() => {
    if (!selectedTableId || !initialRecordId) return;
    if (records.some((r) => r.id === initialRecordId)) return;
    let active = true;
    apiData
      .getTableRecord(selectedTableId, initialRecordId)
      .then((rec) => {
        if (active && rec) setDeepLinkedRecord(rec);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [initialRecordId, records, selectedTableId]);

  // Fetch live group/aggregate buckets only in Grid mode when a group_by field is selected
  useEffect(() => {
    if (!selectedTableId || viewMode !== "grid" || groupByFieldKey === "__none__") return;
    let active = true;
    apiData
      .aggregateTable(selectedTableId, { group_by: groupByFieldKey, metric: "count" })
      .then((res) => {
        if (active) setAggregateResult(res);
      })
      .catch(() => {
        if (active) setAggregateResult(null);
      });
    return () => {
      active = false;
    };
  }, [groupByFieldKey, selectedTableId, tableRefreshTick, viewMode]);

  const detailRecord = useMemo(() => {
    const activeInitial =
      initialRecordId && initialRecordId !== dismissedRecordId ? initialRecordId : null;
    const targetId = detailRecordId ?? activeInitial;
    if (!targetId) return null;
    const inPage = records.find((r) => r.id === targetId);
    if (inPage) return inPage;
    if (deepLinkedRecord && deepLinkedRecord.id === targetId) return deepLinkedRecord;
    return null;
  }, [deepLinkedRecord, detailRecordId, dismissedRecordId, initialRecordId, records]);

  const groupableFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const candidates = fields.filter(
      (f) => isSingleSelectField(f) || f.type === "text" || f.type === "checkbox",
    );
    return [
      { value: "__none__", label: td("tables.ext.groupSummaryNone") },
      ...candidates.map((f) => ({ value: f.field_key, label: f.name })),
    ];
  }, [fields, td]);

  const kanbanGroupFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const candidates = fields.filter(
      (f) =>
        !isFormulaField(f) &&
        (isSingleSelectField(f) || f.type === "text" || f.type === "checkbox"),
    );
    return [
      { value: "__auto__", label: td("tables.ext.kanbanGroupBy") },
      ...candidates.map((f) => ({ value: f.field_key, label: f.name })),
    ];
  }, [fields, td]);

  const recordNumberMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const rec of records) {
      map.set(rec.id, rec.auto_number);
    }
    if (deepLinkedRecord) {
      map.set(deepLinkedRecord.id, deepLinkedRecord.auto_number);
    }
    return map;
  }, [deepLinkedRecord, records]);

  const normalizedDiffRows = useMemo<NormalizedDiffRow[]>(() => {
    if (!stagedBatch) return [];
    const rawItems: BatchDiffItem[] =
      stagedBatch.rows ?? stagedBatch.items ?? stagedBatch.diffs ?? stagedBatch.changes ?? [];
    return rawItems.map((item, idx) => {
      const existingRec = item.record_id ? records.find((r) => r.id === item.record_id) : undefined;
      const rowLabel =
        item.row_label ||
        (existingRec
          ? `#${existingRec.auto_number}`
          : item.auto_number
            ? `#${item.auto_number}`
            : `#${idx + 1}`);

      if (item.cells && item.cells.length > 0) {
        return {
          key: item.record_id ?? `diff-${idx}`,
          recordId: item.record_id,
          rowLabel,
          action: item.action ?? "update",
          cells: item.cells.map((c) => {
            const field = fieldMap.get(c.field_key);
            const src = normalizeCellSource(
              c.source ??
                item.cell_sources?.[c.field_key] ??
                existingRec?.cell_sources?.[c.field_key],
            );
            const info = field
              ? classifyCellAnomaly(
                  field,
                  c.after,
                  {
                    ...src,
                    anomaly: c.anomaly ?? src?.anomaly,
                    confidence: c.confidence ?? src?.confidence,
                    reason: c.reason ?? src?.reason,
                  },
                  locale,
                )
              : {
                  level: (c.anomaly || (typeof c.confidence === "number" && c.confidence < 0.75)
                    ? "critical"
                    : typeof c.confidence === "number" && c.confidence < 0.85
                      ? "warning"
                      : "none") as AnomalyLevel,
                  isAnomaly:
                    Boolean(c.anomaly) || (typeof c.confidence === "number" && c.confidence < 0.85),
                };
            return {
              ...c,
              source: src,
              isException: info.isAnomaly,
              anomalyLevel: info.level,
            };
          }),
        };
      }

      const previewComputed = item.preview_computed;
      const afterObj: Record<string, unknown> = {
        ...(item.after_data ?? item.after ?? item.data),
        ...previewComputed,
      };
      const beforeObj: Record<string, unknown> = {
        ...(item.before_data ?? item.before ?? existingRec?.data),
        ...existingRec?.computed,
      };
      const excByField = new Map<
        string,
        { severity: string; message: string; confidence?: number }
      >();
      for (const exc of item.exceptions ?? []) {
        if (exc.field_key && !excByField.has(exc.field_key)) {
          excByField.set(exc.field_key, {
            severity: exc.severity,
            message: exc.message,
            confidence: exc.confidence,
          });
        }
      }
      const isInsert = item.action === "insert" || item.action === "create" || !item.record_id;
      const candidateKeys = Object.keys(afterObj).filter((fk) => {
        if (isInsert) return true;
        if (excByField.has(fk) || item.cell_sources?.[fk]) return true;
        return JSON.stringify(beforeObj[fk] ?? null) !== JSON.stringify(afterObj[fk] ?? null);
      });
      const finalKeys = candidateKeys.length > 0 ? candidateKeys : Object.keys(afterObj);
      const cells = finalKeys.map((fieldKey) => {
        const field = fieldMap.get(fieldKey);
        const src = normalizeCellSource(
          item.cell_sources?.[fieldKey] ?? existingRec?.cell_sources?.[fieldKey],
        );
        const afterVal = afterObj[fieldKey];
        const fieldExc = excByField.get(fieldKey);
        const isFieldCrit = fieldExc?.severity === "error" || fieldExc?.severity === "critical";
        const reason = fieldExc?.message ?? item.exception_reason ?? src?.reason;
        const conf = fieldExc?.confidence ?? src?.confidence;
        const info = field
          ? classifyCellAnomaly(
              field,
              afterVal,
              {
                ...src,
                confidence: conf,
                anomaly: Boolean(isFieldCrit || src?.anomaly),
                reason,
              },
              locale,
            )
          : {
              level: (isFieldCrit
                ? "critical"
                : fieldExc || (typeof conf === "number" && conf < 0.85)
                  ? "warning"
                  : "none") as AnomalyLevel,
              isAnomaly: Boolean(fieldExc || (typeof conf === "number" && conf < 0.85)),
            };
        return {
          field_key: fieldKey,
          before: beforeObj[fieldKey],
          after: afterVal,
          confidence: conf,
          anomaly: info.isAnomaly,
          reason,
          source: src,
          isException: info.isAnomaly,
          anomalyLevel: info.level,
        };
      });

      return {
        key: item.record_id ?? `diff-${idx}`,
        recordId: item.record_id,
        rowLabel,
        action: item.action ?? (item.record_id ? "update" : "insert"),
        cells,
      };
    });
  }, [fieldMap, locale, records, stagedBatch]);

  const visibleDiffRows = useMemo(
    () => filterDiffRowsForReview(normalizedDiffRows, exceptionOnly),
    [exceptionOnly, normalizedDiffRows],
  );

  const diffStats = useMemo(() => {
    let total = 0;
    let exceptions = 0;
    let critical = 0;
    let warning = 0;
    for (const row of normalizedDiffRows) {
      for (const cell of row.cells) {
        total += 1;
        if (cell.isException) {
          exceptions += 1;
          if (cell.anomalyLevel === "critical") critical += 1;
          else warning += 1;
        }
      }
    }
    return { total, exceptions, critical, warning };
  }, [normalizedDiffRows]);

  const stagedBatchCount = stagedBatch ? normalizedDiffRows.length || diffStats.exceptions : 0;

  const liveSourceCells = useMemo<LiveSourceCellItem[]>(() => {
    const items: LiveSourceCellItem[] = [];
    for (const rec of records) {
      for (const f of fields) {
        const src = rec.cell_sources?.[f.field_key];
        const val = getRecordFieldValue(rec, f);
        const info = classifyCellAnomaly(f, val, src, locale);
        if (src || info.isAnomaly) {
          items.push({
            key: `${rec.id}:${f.field_key}`,
            rowLabel: `#${rec.auto_number}`,
            field: f,
            value: val,
            displayValue: formatCellValue(f, val, rec, locale),
            source: src,
            isException: info.isAnomaly,
            anomalyLevel: info.level,
            anomalyReason: info.reason,
          });
        }
      }
    }
    return items;
  }, [fields, locale, records]);

  const editableFields = useMemo(
    () => fields.filter((f) => !isFormulaField(f) && f.type !== "auto_number"),
    [fields],
  );

  const viewModeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<ActiveViewMode>>>(
    () => [
      {
        value: "grid",
        label: t("tables.view.grid"),
        icon: (
          <LayoutGrid className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      },
      {
        value: "kanban",
        label: t("tables.view.kanban"),
        icon: (
          <Columns3 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      },
      {
        value: "form",
        label: t("tables.view.form"),
        icon: (
          <FileInput className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      },
    ],
    [t],
  );

  const anomalyFilterOptions = useMemo<ReadonlyArray<ToneSegmentedOption<AnomalyFilterMode>>>(
    () => [
      { value: "all", label: t("tables.anomalyFilter.all") },
      {
        value: "anomalies",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <ToneStatusIcon tone="destructive" size={12} />
            <span className="tone-tabular">
              {t("tables.anomalyFilter.anomalies", { count: recordAnomalyStats.anomalyRows })}
            </span>
          </span>
        ),
      },
      {
        value: "critical",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <ToneStatusIcon tone="destructive" size={12} />
            <span className="tone-tabular">
              {t("tables.anomalyFilter.critical", { count: recordAnomalyStats.criticalRows })}
            </span>
          </span>
        ),
      },
      {
        value: "warning",
        label: (
          <span className="inline-flex items-center gap-1.5">
            <ToneStatusIcon tone="warning" size={12} />
            <span className="tone-tabular">
              {t("tables.anomalyFilter.warning", { count: recordAnomalyStats.warningRows })}
            </span>
          </span>
        ),
      },
    ],
    [
      recordAnomalyStats.anomalyRows,
      recordAnomalyStats.criticalRows,
      recordAnomalyStats.warningRows,
      t,
    ],
  );

  const mobileAnomalySelectOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: t("tables.anomalyFilter.all") },
      {
        value: "anomalies",
        label: t("tables.anomalyFilter.anomalies", { count: recordAnomalyStats.anomalyRows }),
      },
      {
        value: "critical",
        label: t("tables.anomalyFilter.critical", { count: recordAnomalyStats.criticalRows }),
      },
      {
        value: "warning",
        label: t("tables.anomalyFilter.warning", { count: recordAnomalyStats.warningRows }),
      },
    ],
    [
      recordAnomalyStats.anomalyRows,
      recordAnomalyStats.criticalRows,
      recordAnomalyStats.warningRows,
      t,
    ],
  );

  const activeMobileFilterCount =
    (anomalyFilter !== "all" ? 1 : 0) +
    (viewMode === "grid" && groupByFieldKey !== "__none__" ? 1 : 0) +
    (viewMode === "kanban" && kanbanGroupFieldKey !== "__auto__" ? 1 : 0) +
    (activeSavedViewId ? 1 : 0);

  function formatSampleKitLabel(rawName?: string): string {
    if (!rawName?.trim()) return td("tables.ext.installSampleShort");
    const parts = rawName.split(/\s*\/\s*/);
    if (parts.length === 2) {
      return (
        (toneLocale === "zh" ? parts[0] : parts[1])?.trim() || td("tables.ext.installSampleShort")
      );
    }
    return rawName.trim();
  }

  function openSourceInspector(params: {
    rowLabel: string;
    fieldName: string;
    displayValue: string;
    source: CellSource;
    anomalyLevel: AnomalyLevel;
    anomalyReason?: string;
  }) {
    setSourceTarget({
      spaceSlug: selectedSpaceSlug,
      rowLabel: params.rowLabel,
      fieldName: params.fieldName,
      cellDisplayValue: params.displayValue,
      source: params.source,
      anomalyLevel: params.anomalyLevel,
      anomalyReason: params.anomalyReason,
    });
  }

  const handleInstallSampleKit = useCallback(
    async (kitId?: string) => {
      const resolvedKit = kitId || primarySampleKitId;
      if (installingSampleKit || !selectedSpaceSlug) return;
      setInstallingSampleKit(resolvedKit);
      setError(null);
      try {
        const res = await api.installSampleKit(selectedSpaceSlug, resolvedKit);
        toneToast.success(
          t("tables.sampleInstalledToast", {
            tables: res.tables_created,
            files: res.files_created,
            approvals: res.approvals_created,
          }),
        );
        await loadTablesForSpace(selectedSpaceSlug);
        onSampleInstalled?.();
      } catch (err) {
        setError(err instanceof Error ? err.message : t("tables.sampleInstallFailed"));
      } finally {
        setInstallingSampleKit(null);
      }
    },
    [
      installingSampleKit,
      loadTablesForSpace,
      onSampleInstalled,
      primarySampleKitId,
      selectedSpaceSlug,
      t,
    ],
  );

  async function handleSaveCustomView() {
    if (!selectedTableId || savingView) return;
    const trimmed = newViewName.trim();
    if (!trimmed) return;
    setSavingView(true);
    setError(null);
    try {
      const savedGroupBy =
        viewMode === "kanban"
          ? kanbanGroupFieldKey !== "__auto__"
            ? kanbanGroupFieldKey
            : undefined
          : groupByFieldKey !== "__none__"
            ? groupByFieldKey
            : undefined;
      const created = await apiData.createTableView(selectedTableId, {
        name: trimmed,
        kind: viewMode,
        config: {
          sort: sortState,
          anomaly_filter: anomalyFilter,
          group_by: savedGroupBy,
        },
      });
      setSavedViews((prev) => [...prev, created]);
      setActiveSavedViewId(created.id);
      setNewViewName("");
      setSaveViewOpen(false);
      toneToast.success(td("tables.ext.viewSavedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("tables.loadFailed"));
    } finally {
      setSavingView(false);
    }
  }

  function applySavedView(view: TableView) {
    setActiveSavedViewId(view.id);
    setPage(1);
    const nextKind: ActiveViewMode =
      view.kind === "grid" || view.kind === "kanban" || view.kind === "form" ? view.kind : viewMode;
    setViewMode(nextKind);
    const cfg = view.config ?? {};
    if (nextKind === "kanban") {
      setKanbanGroupFieldKey(
        typeof cfg.group_by === "string" && cfg.group_by ? cfg.group_by : "__auto__",
      );
      setGroupByFieldKey("__none__");
      setAggregateResult(null);
    } else if (typeof cfg.group_by === "string" && cfg.group_by) {
      setGroupByFieldKey(cfg.group_by);
    } else {
      setGroupByFieldKey("__none__");
      setAggregateResult(null);
    }
    if (
      cfg.anomaly_filter === "all" ||
      cfg.anomaly_filter === "anomalies" ||
      cfg.anomaly_filter === "critical" ||
      cfg.anomaly_filter === "warning"
    ) {
      setAnomalyFilter(cfg.anomaly_filter);
    } else {
      setAnomalyFilter("all");
    }
    const rawSort = cfg.sort as
      | { fieldKey?: unknown; field?: unknown; dir?: unknown }
      | null
      | undefined;
    if (rawSort && typeof rawSort === "object") {
      const fk =
        typeof rawSort.fieldKey === "string"
          ? rawSort.fieldKey
          : typeof rawSort.field === "string"
            ? rawSort.field
            : "";
      const dir = rawSort.dir === "desc" ? "desc" : rawSort.dir === "asc" ? "asc" : null;
      setSortState(fk && dir ? { fieldKey: fk, dir } : null);
    } else {
      setSortState(null);
    }
  }

  async function handleCreateTable() {
    const name = newTableName.trim();
    const rawSlug = newTableSlug.trim();
    if (!name) {
      setCreateTableErr(td("tables.ext.tableNameRequired"));
      return;
    }
    const slug = rawSlug || deriveIdentifierFromName(name, "slug");
    if (rawSlug && !isValidTableSlug(rawSlug)) {
      setCreateTableErr(td("tables.ext.tableSlugInvalid"));
      return;
    }
    setCreatingTable(true);
    setCreateTableErr(null);
    try {
      const created = await api.createTable(selectedSpaceSlug, {
        slug,
        name,
        description: newTableDesc.trim(),
      });
      setCreateTableOpen(false);
      setNewTableSlug("");
      setNewTableName("");
      setNewTableDesc("");
      toneToast.success(t("tables.tableCreatedToast", { name: created.name || name }));
      await loadTablesForSpace(selectedSpaceSlug, created.id);
    } catch (err) {
      setCreateTableErr(err instanceof Error ? err.message : t("tables.tableCreateFailed"));
    } finally {
      setCreatingTable(false);
    }
  }

  async function handleDeleteTable() {
    if (!selectedTableId || deletingTable) return;
    setDeletingTable(true);
    setError(null);
    try {
      await apiData.deleteTable(selectedTableId);
      setDeleteTableOpen(false);
      toneToast.success(td("tables.ext.tableDeletedToast"));
      await loadTablesForSpace(selectedSpaceSlug);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("tables.loadFailed"));
    } finally {
      setDeletingTable(false);
    }
  }

  async function handleCreateField(payload: {
    field_key: string;
    name: string;
    type: TableFieldType;
    options: Record<string, unknown>;
    sensitive: boolean;
  }) {
    if (!selectedTableId) return;
    setSavingField(true);
    setFieldModalErr(null);
    try {
      await api.createTableField(selectedTableId, payload);
      setFieldModalOpen(false);
      toneToast.success(t("tables.fieldCreatedToast", { name: payload.name }));
      await loadSelectedTableData(selectedTableId);
    } catch (err) {
      setFieldModalErr(err instanceof Error ? err.message : t("tables.fieldCreateFailed"));
    } finally {
      setSavingField(false);
    }
  }

  async function handleUpdateField(
    fieldId: string,
    payload: { name: string; options: Record<string, unknown>; sensitive: boolean },
  ) {
    if (!selectedTableId) return;
    setSavingField(true);
    setFieldModalErr(null);
    try {
      await apiData.updateTableField(selectedTableId, fieldId, payload);
      setFieldModalOpen(false);
      setEditingField(null);
      toneToast.success(td("tables.ext.fieldUpdatedToast"));
      await loadSelectedTableData(selectedTableId);
    } catch (err) {
      setFieldModalErr(err instanceof Error ? err.message : t("tables.fieldCreateFailed"));
    } finally {
      setSavingField(false);
    }
  }

  async function handleConfirmDeleteField(field: TableField, force: boolean) {
    if (!selectedTableId || deletingField) return;
    setDeletingField(true);
    setError(null);
    try {
      await apiData.deleteTableField(selectedTableId, field.id, force);
      setPendingDeleteField(null);
      toneToast.success(td("tables.ext.fieldDeletedToast"));
      await loadSelectedTableData(selectedTableId);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("tables.loadFailed"));
    } finally {
      setDeletingField(false);
    }
  }

  async function handleToggleFieldIndex(fieldId: string, enable: boolean) {
    if (!selectedTableId) return;
    setSavingField(true);
    try {
      const res = await apiData.toggleTableFieldIndex(selectedTableId, fieldId, enable);
      setFields((prev) => prev.map((f) => (f.id === fieldId ? { ...f, indexed: res.indexed } : f)));
      setEditingField((prev) =>
        prev && prev.id === fieldId ? { ...prev, indexed: res.indexed } : prev,
      );
      toneToast.success(td("tables.ext.fieldIndexedToast"));
    } catch (err) {
      setFieldModalErr(err instanceof Error ? err.message : t("tables.loadFailed"));
    } finally {
      setSavingField(false);
    }
  }

  async function handleQuickAddRow(preset?: Record<string, unknown>) {
    if (!selectedTableId) return;
    setError(null);
    try {
      const initialData: Record<string, unknown> = {};
      for (const f of fields) {
        if (isFormulaField(f) || f.type === "auto_number") continue;
        if (preset && Object.prototype.hasOwnProperty.call(preset, f.field_key)) continue;
        if (isSingleSelectField(f)) {
          const choices = extractSelectChoices(f);
          if (choices[0]) initialData[f.field_key] = choices[0];
        } else if (f.type === "checkbox") {
          initialData[f.field_key] = false;
        }
      }
      const payload: Record<string, unknown> = { ...initialData };
      if (preset) {
        for (const [k, v] of Object.entries(preset)) {
          if (v === "" || v === undefined) {
            delete payload[k];
          } else {
            payload[k] = v;
          }
        }
      }
      await api.createTableRecord(selectedTableId, payload);
      toneToast.success(t("tables.recordCreatedToast"));
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("tables.recordCreateFailed"));
    }
  }

  function runSerializedRecordPatch(
    record: TableRecord,
    patch: Record<string, unknown>,
  ): Promise<TableRecord> {
    const tableId = selectedTableId;
    const prevTask = recordPatchQueueRef.current.get(record.id) ?? Promise.resolve();
    const nextTask = prevTask
      .catch(() => {})
      .then(async () => {
        const expectedVersion = recordVersionsRef.current.get(record.id) ?? record.data_version;
        const updated = await api.updateTableRecord(tableId, record.id, patch, expectedVersion);
        if (typeof updated.data_version === "number") {
          recordVersionsRef.current.set(record.id, updated.data_version);
        } else if (typeof expectedVersion === "number") {
          recordVersionsRef.current.set(record.id, expectedVersion + 1);
        }
        return updated;
      });
    const tracked = nextTask.finally(() => {
      if (recordPatchQueueRef.current.get(record.id) === tracked) {
        recordPatchQueueRef.current.delete(record.id);
      }
    });
    recordPatchQueueRef.current.set(record.id, tracked);
    return nextTask;
  }

  function handleVersionConflict(err: unknown): boolean {
    if (err instanceof ApiError && err.status === 409) {
      const msg = td("tables.ext.versionConflict");
      setError(msg);
      setDetailError(msg);
      toneToast.error(msg);
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
      return true;
    }
    return false;
  }

  async function commitInlineCell(
    record: TableRecord,
    field: TableField,
    nextRaw: string,
    opts?: { silentToast?: boolean },
  ): Promise<boolean> {
    if (!selectedTableId) return false;
    const prevValue = record.data?.[field.field_key];
    const coerced = coerceInputValue(field, nextRaw, prevValue);
    if (JSON.stringify(coerced ?? null) === JSON.stringify(prevValue ?? null)) return true;

    const cellId = `${record.id}:${field.field_key}`;
    setSavingCellKey(cellId);
    setError(null);
    try {
      const updated = await runSerializedRecordPatch(record, { [field.field_key]: coerced });
      setRecords((prev) =>
        prev.map((r) =>
          r.id === record.id
            ? {
                ...r,
                ...updated,
                data: { ...r.data, ...(updated.data ?? { [field.field_key]: coerced }) },
              }
            : r,
        ),
      );
      if (!opts?.silentToast) {
        toneToast.success(t("tables.cellSavedToast"));
      }
      return true;
    } catch (err) {
      if (!handleVersionConflict(err)) {
        const msg = err instanceof Error ? err.message : t("tables.saveCellFailed");
        setError(msg);
        toneToast.error(msg);
      }
      return false;
    } finally {
      setSavingCellKey(null);
    }
  }

  async function handleToggleCheckbox(record: TableRecord, field: TableField, next: boolean) {
    if (!selectedTableId || record.locked) return;
    const cellId = `${record.id}:${field.field_key}`;
    setSavingCellKey(cellId);
    try {
      const updated = await runSerializedRecordPatch(record, { [field.field_key]: next });
      setRecords((prev) =>
        prev.map((r) =>
          r.id === record.id
            ? {
                ...r,
                ...updated,
                data: { ...r.data, ...(updated.data ?? { [field.field_key]: next }) },
              }
            : r,
        ),
      );
    } catch (err) {
      if (!handleVersionConflict(err)) {
        const msg = err instanceof Error ? err.message : t("tables.saveCellFailed");
        setError(msg);
        toneToast.error(msg);
      }
    } finally {
      setSavingCellKey(null);
    }
  }

  async function handleSaveRecordPatch(record: TableRecord, patch: Record<string, unknown>) {
    if (!selectedTableId) return;
    setSavingDetail(true);
    setError(null);
    setDetailError(null);
    try {
      const updated = await runSerializedRecordPatch(record, patch);
      const mergeUpdated = (r: TableRecord): TableRecord => ({
        ...r,
        ...updated,
        data: { ...r.data, ...(updated.data ?? patch) },
      });
      setRecords((prev) => prev.map((r) => (r.id === record.id ? mergeUpdated(r) : r)));
      setDeepLinkedRecord((prev) => (prev && prev.id === record.id ? mergeUpdated(prev) : prev));
      setDetailRecordId(null);
      setDetailError(null);
      toneToast.success(t("tables.cellSavedToast"));
    } catch (err) {
      if (!handleVersionConflict(err)) {
        const msg = err instanceof Error ? err.message : t("tables.saveCellFailed");
        setDetailError(msg);
        toneToast.error(msg);
      }
    } finally {
      setSavingDetail(false);
    }
  }

  async function handleDeleteSingleRecord(record: TableRecord) {
    if (!selectedTableId || deletingDetail) return;
    setDeletingDetail(true);
    setError(null);
    setDetailError(null);
    try {
      await apiData.deleteTableRecord(selectedTableId, record.id);
      setRecords((prev) => prev.filter((r) => r.id !== record.id));
      setDeepLinkedRecord((prev) => (prev && prev.id === record.id ? null : prev));
      setTotalRecords((n) => Math.max(0, n - 1));
      setPendingDeleteRecord(null);
      setDetailRecordId(null);
      toneToast.success(td("tables.ext.rowDeletedToast"));
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.loadFailed");
      setError(msg);
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setDeletingDetail(false);
    }
  }

  async function handleBulkDeleteSelected() {
    if (!selectedTableId || selectedRowIds.size === 0 || bulkDeleting) return;
    setBulkDeleting(true);
    setError(null);
    const ids = Array.from(selectedRowIds);
    try {
      const results = await Promise.allSettled(
        ids.map((id) => apiData.deleteTableRecord(selectedTableId, id)),
      );
      const succeededIds = new Set<string>();
      const rejectedReasons: string[] = [];
      results.forEach((res, idx) => {
        if (res.status === "fulfilled") {
          succeededIds.add(ids[idx]!);
        } else {
          rejectedReasons.push(
            res.reason instanceof Error ? res.reason.message : t("tables.loadFailed"),
          );
        }
      });

      if (rejectedReasons.length > 0) {
        const reason = rejectedReasons[0] ?? t("tables.loadFailed");
        const msg =
          succeededIds.size > 0
            ? td("tables.ext.bulkDeletePartial", {
                deleted: succeededIds.size,
                failed: rejectedReasons.length,
                reason,
              })
            : reason;
        setError(msg);
        toneToast.error(msg);
        setSelectedRowIds(new Set());
        setBulkDeleteOpen(false);
        loadSelectedTableData(selectedTableId, { recordsOnly: true });
        return;
      }
      setRecords((prev) => prev.filter((r) => !succeededIds.has(r.id)));
      setTotalRecords((n) => Math.max(0, n - succeededIds.size));
      setSelectedRowIds(new Set());
      setBulkDeleteOpen(false);
      toneToast.success(td("tables.ext.bulkDeletedToast", { count: succeededIds.size }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.loadFailed");
      setError(msg);
      toneToast.error(msg);
      setSelectedRowIds(new Set());
      setBulkDeleteOpen(false);
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } finally {
      setBulkDeleting(false);
    }
  }

  function triggerUrlDownload(url: string, filename: string) {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function handleExportSelectedCsv() {
    const selectedRecords = filteredAndSortedRecords.filter((r) => selectedRowIds.has(r.id));
    if (selectedRecords.length === 0) return;
    const csv = buildCsvFromRecords(fields, selectedRecords);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    triggerUrlDownload(url, `${tableDetail?.slug || "table"}-selected.csv`);
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function handleImportCsv(csvText: string) {
    if (!selectedTableId || importingCsv) return;
    setImportingCsv(true);
    setCsvImportErr(null);
    try {
      const res = await apiData.importTableCsv(selectedTableId, csvText);
      const count = (res.inserted ?? 0) + (res.updated ?? 0);
      setCsvImportOpen(false);
      toneToast.success(td("tables.ext.importCsvSuccess", { count }));
      if (res.unmatched_columns && res.unmatched_columns.length > 0) {
        toneToast.info(
          td("tables.ext.importCsvUnmatched", { cols: res.unmatched_columns.join(", ") }),
        );
      }
      if (res.errors && res.errors.length > 0) {
        setError(res.errors.slice(0, 3).join("; "));
      }
      await loadSelectedTableData(selectedTableId);
    } catch (err) {
      setCsvImportErr(err instanceof Error ? err.message : t("tables.loadFailed"));
    } finally {
      setImportingCsv(false);
    }
  }

  async function handleCommitSelectedDiffs(acceptedRowKeys: ReadonlySet<string>) {
    if (!selectedTableId || !stagedBatch || committingBatch) return;
    if (acceptedRowKeys.size === 0) {
      const msg = td("tables.ext.diffNoneSelected");
      setDiffError(msg);
      toneToast.error(msg);
      return;
    }
    setCommittingBatch(true);
    setError(null);
    setDiffError(null);
    try {
      const rawItems: BatchDiffItem[] =
        stagedBatch.rows ?? stagedBatch.items ?? stagedBatch.diffs ?? stagedBatch.changes ?? [];
      const acceptedOps: BatchOperation[] = rawItems
        .map((item, idx) => ({ item, key: item.record_id ?? `diff-${idx}` }))
        .filter(({ key }) => acceptedRowKeys.has(key))
        .map(({ item }) =>
          sanitizeBatchOperationForServer({
            record_id: item.record_id,
            expected_data_version: item.data_version,
            data: item.after_data ?? item.after ?? item.data ?? {},
            cell_sources: item.cell_sources,
          }),
        );
      const summaryText =
        stagedBatch.summary_text ||
        (typeof stagedBatch.summary === "string" ? stagedBatch.summary : undefined);
      const res = await api.commitTableBatch(selectedTableId, {
        batch_id: stagedBatch.batch_id,
        operations: acceptedOps.length > 0 ? acceptedOps : undefined,
        summary: summaryText,
      });
      const count = res.applied ?? res.updated ?? res.created ?? acceptedRowKeys.size;
      setLastCommittedBatch({
        batchId: res.batch_id || stagedBatch.batch_id,
        count,
      });
      setPendingBatches((prev) => prev.filter((b) => b.batch_id !== stagedBatch.batch_id));
      setSelectedBatchId(null);
      setDiffError(null);
      setDiffSheetOpen(false);
      toneToast.success(t("tables.diffCommittedToast"));
      loadSelectedTableData(selectedTableId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.diffCommitFailed");
      setDiffError(msg);
      toneToast.error(msg);
    } finally {
      setCommittingBatch(false);
    }
  }

  async function handleDiscardStagedBatch() {
    if (!selectedTableId || !stagedBatch) return;
    const targetBatchId = stagedBatch.batch_id;
    try {
      await apiData.discardTableBatch(selectedTableId, targetBatchId);
    } catch {
      // Clear locally even if server cache already expired
    }
    setPendingBatches((prev) => prev.filter((b) => b.batch_id !== targetBatchId));
    setSelectedBatchId(null);
    setDiffError(null);
    toneToast.success(td("tables.ext.diffDiscardedToast"));
  }

  async function handleUndoBatch(batchId: string): Promise<boolean> {
    if (!selectedTableId || undoingBatch) return false;
    setUndoingBatch(true);
    setError(null);
    setDiffError(null);
    try {
      const res = await api.undoTableBatch(selectedTableId, batchId);
      const serverUndone =
        typeof res.undone === "number" && res.undone > 0
          ? res.undone
          : (res.restored ?? 0) + (res.deleted ?? 0) || (res.revisions_created ?? 0);
      const count =
        serverUndone > 0
          ? serverUndone
          : lastCommittedBatch?.batchId === batchId
            ? lastCommittedBatch.count
            : 0;
      if (lastCommittedBatch?.batchId === batchId) setLastCommittedBatch(null);
      toneToast.success(t("tables.undoneToast", { count }));
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.undoFailed");
      setError(msg);
      setDiffError(msg);
      toneToast.error(msg);
      return false;
    } finally {
      setUndoingBatch(false);
    }
  }

  async function handleFormSubmit() {
    if (!selectedTableId || submittingForm) return;
    setSubmittingForm(true);
    setError(null);
    try {
      const payload: Record<string, unknown> = {};
      for (const f of fields) {
        if (isFormulaField(f) || f.type === "auto_number") continue;
        const raw = formValues[f.field_key];
        if (raw !== undefined && raw !== "") {
          payload[f.field_key] = coerceInputValue(f, raw, undefined);
        }
      }
      await api.createTableRecord(selectedTableId, payload);
      setFormValues({});
      toneToast.success(t("tables.recordCreatedToast"));
      await loadSelectedTableData(selectedTableId);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("tables.recordCreateFailed"));
    } finally {
      setSubmittingForm(false);
    }
  }

  const tableMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () =>
      selectedTableId
        ? [
            {
              id: "new-table-menu",
              label: t("tables.newTable"),
              icon: (
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ),
              onSelect: () => {
                setCreateTableErr(null);
                setCreateTableOpen(true);
              },
            },
            {
              id: "save-view",
              label: td("tables.ext.saveView"),
              icon: (
                <BookmarkPlus
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => {
                setNewViewName("");
                setSaveViewOpen(true);
              },
            },
            {
              id: "import-csv",
              label: td("tables.ext.importCsv"),
              icon: (
                <Upload
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => {
                setCsvImportErr(null);
                setCsvImportOpen(true);
              },
            },
            {
              id: "export-csv",
              label: td("tables.ext.exportCsv"),
              icon: (
                <Download
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => {
                triggerUrlDownload(
                  apiData.getTableCsvExportUrl(selectedTableId),
                  `${tableDetail?.slug || "table"}.csv`,
                );
              },
            },
            {
              id: "export-xlsx",
              label: t("tables.exportXlsx"),
              icon: (
                <Download
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => {
                triggerUrlDownload(
                  api.getTableExportUrl(selectedTableId),
                  `${tableDetail?.slug || "table"}.xlsx`,
                );
              },
            },
            ...(samples.length > 0
              ? [
                  { type: "separator" as const },
                  {
                    type: "submenu" as const,
                    id: "sample-kits",
                    label: td("tables.ext.sampleKits"),
                    icon: (
                      <PackagePlus
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ),
                    children: samples.map((kit) => {
                      const kid = kit.kit || kit.slug || kit.id || DEFAULT_SAMPLE_KIT;
                      return {
                        id: `sample-${kid}`,
                        label: kit.name || kid,
                        onSelect: () => void handleInstallSampleKit(kid),
                      };
                    }),
                  },
                ]
              : []),
            { type: "separator" },
            {
              id: "delete-table",
              label: td("tables.ext.deleteTable"),
              destructive: true,
              icon: (
                <Trash2
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => setDeleteTableOpen(true),
            },
          ]
        : [],
    [handleInstallSampleKit, samples, selectedTableId, t, tableDetail?.slug, td],
  );

  return (
    <div className="space-y-4">
      <TonePageHeader
        title={tableDetail?.name || t("tables.title")}
        status={
          selectedTableId ? (
            <ToneBadge tone="neutral" className="tone-tabular">
              {t("tables.rowsCount", { count: totalRecords })}
            </ToneBadge>
          ) : undefined
        }
        bordered={tables.length <= 1}
        actions={
          <>
            {spaceOptions.length > 1 && (
              <div className="w-32 sm:w-40 lg:hidden">
                <ToneSelect
                  size="sm"
                  locale={toneLocale}
                  value={selectedSpaceSlug}
                  options={spaceOptions}
                  aria-label={t("tables.selectSpace")}
                  onValueChange={onSelectSpace}
                />
              </div>
            )}

            {tables.length > 0 && (
              <ToneButton
                variant="secondary"
                size="sm"
                className="hidden sm:inline-flex"
                onClick={() => {
                  setCreateTableErr(null);
                  setCreateTableOpen(true);
                }}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("tables.newTable")}
              </ToneButton>
            )}

            {selectedTableId && (
              <>
                <ToneButton
                  variant={stagedBatch ? "primary" : "secondary"}
                  size="sm"
                  aria-pressed={diffSheetOpen}
                  onClick={() => setDiffSheetOpen((prev) => !prev)}
                >
                  <GitCompareArrows
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.aiDiffBtn")}
                  {stagedBatch
                    ? stagedBatchCount > 0 && (
                        <span className="tone-tabular">({stagedBatchCount})</span>
                      )
                    : (diffStats.exceptions > 0 || recordExceptionsCount > 0) && (
                        <ToneBadge
                          tone={recordAnomalyStats.criticalRows > 0 ? "destructive" : "warning"}
                          className="ml-0.5 tone-tabular"
                        >
                          {recordExceptionsCount}
                        </ToneBadge>
                      )}
                </ToneButton>

                <ToneDropdownMenu
                  items={tableMenuItems}
                  locale={toneLocale}
                  align="end"
                  trigger={
                    <ToneButton
                      variant="secondary"
                      size="icon-sm"
                      aria-label={td("vault.ext.moreActions")}
                      className="tone-touch-target"
                    >
                      <MoreHorizontal
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  }
                />

                <ToneTooltip content={t("common.refresh")}>
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    loading={loadingData}
                    aria-label={t("common.refresh")}
                    className="tone-touch-target"
                    onClick={() => loadSelectedTableData(selectedTableId)}
                  >
                    <RefreshCw
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneButton>
                </ToneTooltip>
              </>
            )}
          </>
        }
      />

      {tables.length > 1 && (
        <div className="border-b border-[var(--tone-border)] pb-2">
          <ToneTabs
            size="sm"
            aria-label={t("tables.title")}
            value={selectedTableId}
            onChange={handleSelectTableTab}
            locale={toneLocale}
            items={tableTabItems}
          />
        </div>
      )}

      {/* One-Click Batch Undo Banner */}
      {lastCommittedBatch && (
        <ToneAlert
          tone="success"
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              loading={undoingBatch}
              onClick={() => void handleUndoBatch(lastCommittedBatch.batchId)}
            >
              <RotateCcw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {undoingBatch ? t("tables.undoing") : t("tables.undoAction")}
            </ToneButton>
          }
          dismissible
          onDismiss={() => setLastCommittedBatch(null)}
        >
          <span className="tone-tabular">
            {t("tables.undoBanner", { count: lastCommittedBatch.count })}
          </span>
        </ToneAlert>
      )}

      {error && (
        <ToneAlert
          tone="destructive"
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              onClick={() =>
                selectedTableId
                  ? void loadSelectedTableData(selectedTableId)
                  : void loadTablesForSpace(selectedSpaceSlug)
              }
            >
              {t("common.refresh")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Main Content */}
      {loadingTables ? (
        <div className="space-y-3 py-6">
          <ToneSkeleton className="h-9 w-full" />
          <ToneSkeleton variant="text" lines={6} />
        </div>
      ) : tables.length === 0 ? (
        <div className="py-6">
          <ToneEmptyState
            illustration="empty"
            title={t("tables.emptyTitle")}
            description={t("tables.emptyDesc")}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                {(samples.length > 0
                  ? samples
                  : [{ id: DEFAULT_SAMPLE_KIT, name: t("tables.installSample") }]
                ).map((kit, idx) => {
                  const kid = kit.kit || kit.slug || kit.id || DEFAULT_SAMPLE_KIT;
                  return (
                    <ToneButton
                      key={kid}
                      variant={idx === 0 ? "primary" : "secondary"}
                      size="sm"
                      loading={installingSampleKit === kid}
                      disabled={Boolean(installingSampleKit)}
                      onClick={() => void handleInstallSampleKit(kid)}
                    >
                      <PackagePlus
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="max-w-[200px] truncate">
                        {installingSampleKit === kid
                          ? t("tables.installingSample")
                          : samples.length <= 1
                            ? td("tables.ext.installSampleShort")
                            : formatSampleKitLabel(kit.name)}
                      </span>
                    </ToneButton>
                  );
                })}
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setCreateTableErr(null);
                    setCreateTableOpen(true);
                  }}
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.newTable")}
                </ToneButton>
              </div>
            }
          />
        </div>
      ) : (
        <div className="space-y-3">
          {/* Compact Toolbar: Mobile folds secondary controls into toggleable strip so < sm stays uncluttered */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <ToneSegmentedControl
                  size="sm"
                  options={viewModeOptions}
                  value={viewMode}
                  onChange={(next) => {
                    setViewMode(next);
                    setActiveSavedViewId(null);
                    setPage(1);
                  }}
                  locale={toneLocale}
                  aria-label={t("tables.title")}
                />

                {savedViews.length > 1 && (
                  <div className="hidden w-40 sm:block">
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={activeSavedViewId ?? "__custom__"}
                      options={[
                        { value: "__custom__", label: td("tables.ext.currentView") },
                        ...savedViews.map((v) => ({ value: v.id, label: v.name })),
                      ]}
                      aria-label={td("tables.ext.currentView")}
                      onValueChange={(val) => {
                        if (val === "__custom__") {
                          setActiveSavedViewId(null);
                          return;
                        }
                        const matched = savedViews.find((v) => v.id === val);
                        if (matched) applySavedView(matched);
                      }}
                    />
                  </div>
                )}

                {viewMode !== "form" &&
                  (recordAnomalyStats.anomalyRows > 0 || anomalyFilter !== "all") && (
                    <div className="hidden max-w-full overflow-x-auto sm:block">
                      <ToneSegmentedControl
                        size="sm"
                        options={anomalyFilterOptions}
                        value={anomalyFilter}
                        onChange={setAnomalyFilter}
                        locale={toneLocale}
                        aria-label={t("tables.onlyAnomaliesBtn")}
                      />
                    </div>
                  )}
              </div>

              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                {viewMode !== "form" && (
                  <div className="min-w-[140px] flex-1 sm:w-44 sm:flex-none">
                    <ToneInputGroup size="sm">
                      <ToneInputGroupAddon align="inline-start">
                        <Search
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneInputGroupAddon>
                      <ToneInput
                        size="sm"
                        value={rowSearch}
                        onChange={(e) => setRowSearch(e.target.value)}
                        placeholder={td("tables.ext.searchPlaceholder")}
                        aria-label={t("tables.searchRows")}
                      />
                      {rowSearch && (
                        <ToneInputGroupAddon align="inline-end" className="bg-transparent px-1">
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => setRowSearch("")}
                            aria-label={t("common.close")}
                            className="h-6 w-6"
                          >
                            <X
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        </ToneInputGroupAddon>
                      )}
                    </ToneInputGroup>
                  </div>
                )}

                {viewMode !== "form" && (
                  <ToneButton
                    variant={
                      mobileFiltersOpen || activeMobileFilterCount > 0 ? "secondary" : "ghost"
                    }
                    size="sm"
                    aria-expanded={mobileFiltersOpen}
                    className="sm:hidden"
                    onClick={() => setMobileFiltersOpen((v) => !v)}
                  >
                    <SlidersHorizontal
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span>{td("tables.ext.mobileFilters")}</span>
                    {activeMobileFilterCount > 0 && (
                      <ToneBadge tone="neutral" className="tone-tabular">
                        {activeMobileFilterCount}
                      </ToneBadge>
                    )}
                  </ToneButton>
                )}

                {viewMode === "grid" && groupableFieldOptions.length > 1 && (
                  <div className="hidden w-36 sm:block">
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={groupByFieldKey}
                      options={groupableFieldOptions}
                      aria-label={td("tables.ext.groupSummary")}
                      onValueChange={(val) => {
                        setGroupByFieldKey(val);
                        if (val === "__none__") setAggregateResult(null);
                      }}
                    />
                  </div>
                )}

                {viewMode === "kanban" && kanbanGroupFieldOptions.length > 1 && (
                  <div className="hidden w-40 sm:block">
                    <ToneSelect
                      size="sm"
                      locale={toneLocale}
                      value={kanbanGroupFieldKey}
                      options={kanbanGroupFieldOptions}
                      aria-label={td("tables.ext.kanbanGroupBy")}
                      onValueChange={setKanbanGroupFieldKey}
                    />
                  </div>
                )}

                <ToneButton
                  variant="secondary"
                  size="sm"
                  className={viewMode !== "form" ? "hidden sm:inline-flex" : undefined}
                  onClick={() => {
                    setEditingField(null);
                    setFieldModalErr(null);
                    setFieldModalOpen(true);
                  }}
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.newField")}
                </ToneButton>

                {viewMode !== "form" && (
                  <ToneButton
                    variant={stagedBatch ? "secondary" : "primary"}
                    size="sm"
                    onClick={() => void handleQuickAddRow()}
                  >
                    <Plus
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("tables.newRow")}
                  </ToneButton>
                )}
              </div>
            </div>

            {viewMode !== "form" && mobileFiltersOpen && (
              <div className="grid grid-cols-2 gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)]/50 p-2.5 sm:hidden">
                {(recordAnomalyStats.anomalyRows > 0 || anomalyFilter !== "all") && (
                  <ToneSelect
                    size="sm"
                    locale={toneLocale}
                    value={anomalyFilter}
                    options={mobileAnomalySelectOptions}
                    aria-label={t("tables.onlyAnomaliesBtn")}
                    onValueChange={(val) => setAnomalyFilter(val as AnomalyFilterMode)}
                  />
                )}

                {viewMode === "grid" && groupableFieldOptions.length > 1 && (
                  <ToneSelect
                    size="sm"
                    locale={toneLocale}
                    value={groupByFieldKey}
                    options={groupableFieldOptions}
                    aria-label={td("tables.ext.groupSummary")}
                    onValueChange={(val) => {
                      setGroupByFieldKey(val);
                      if (val === "__none__") setAggregateResult(null);
                    }}
                  />
                )}

                {viewMode === "kanban" && kanbanGroupFieldOptions.length > 1 && (
                  <ToneSelect
                    size="sm"
                    locale={toneLocale}
                    value={kanbanGroupFieldKey}
                    options={kanbanGroupFieldOptions}
                    aria-label={td("tables.ext.kanbanGroupBy")}
                    onValueChange={setKanbanGroupFieldKey}
                  />
                )}

                {savedViews.length > 1 && (
                  <ToneSelect
                    size="sm"
                    locale={toneLocale}
                    value={activeSavedViewId ?? "__custom__"}
                    options={[
                      { value: "__custom__", label: td("tables.ext.currentView") },
                      ...savedViews.map((v) => ({ value: v.id, label: v.name })),
                    ]}
                    aria-label={td("tables.ext.currentView")}
                    onValueChange={(val) => {
                      if (val === "__custom__") {
                        setActiveSavedViewId(null);
                        return;
                      }
                      const matched = savedViews.find((v) => v.id === val);
                      if (matched) applySavedView(matched);
                    }}
                  />
                )}

                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setEditingField(null);
                    setFieldModalErr(null);
                    setFieldModalOpen(true);
                  }}
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.newField")}
                </ToneButton>
              </div>
            )}
          </div>

          {/* Group Summary Strip (Only shown in Grid mode when actively grouping by a field) */}
          {viewMode === "grid" && groupByFieldKey !== "__none__" && aggregateResult && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]/60 px-3 py-1.5 text-[length:var(--tone-text-xs)]">
              <span className="tone-tabular text-[var(--tone-ink-muted)]">
                {td("tables.ext.groupTotal", { count: aggregateResult.total_count })}
              </span>
              {aggregateResult.buckets.slice(0, 8).map((bucket) => (
                <ToneBadge key={bucket.key || "__empty__"} tone="neutral" className="tone-tabular">
                  {bucket.key || "—"}: {bucket.count}
                </ToneBadge>
              ))}
            </div>
          )}

          {loadingData ? (
            <div className="space-y-3 py-6">
              <ToneSkeleton className="h-8 w-full" />
              <ToneSkeleton variant="text" lines={6} />
            </div>
          ) : viewMode === "grid" ? (
            <div className={selectedRowIds.size > 0 ? "space-y-3 pb-16" : "space-y-3"}>
              <div className="overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
                <TablesGrid
                  fields={fields}
                  records={filteredAndSortedRecords}
                  hasSearchQuery={Boolean(rowSearch.trim())}
                  resetScrollKey={`${selectedTableId}:${page}:${anomalyFilter}:${rowSearch}`}
                  anomalyFilter={anomalyFilter}
                  sortState={sortState}
                  selectedRowIds={selectedRowIds}
                  savingCellKey={savingCellKey}
                  onChangeSort={(next) => {
                    setSortState(next);
                    setPage(1);
                  }}
                  onToggleSelectRow={(id, checked) =>
                    setSelectedRowIds((prev) => {
                      const next = new Set(prev);
                      if (checked) next.add(id);
                      else next.delete(id);
                      return next;
                    })
                  }
                  onToggleSelectAll={(checked) =>
                    setSelectedRowIds(
                      checked ? new Set(filteredAndSortedRecords.map((r) => r.id)) : new Set(),
                    )
                  }
                  onCommitCell={commitInlineCell}
                  onToggleCheckbox={handleToggleCheckbox}
                  onOpenRecordDetail={(rec) => {
                    setDetailError(null);
                    setDetailRecordId(rec.id);
                  }}
                  onCopyRecordRef={(rec) => {
                    const uri = buildFdbUri({
                      spaceSlug: selectedSpaceSlug,
                      kind: "record",
                      target: selectedTableId,
                      subTarget: rec.id,
                    });
                    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                      void navigator.clipboard.writeText(uri).then(() => {
                        toneToast.success(td("vault.ext.copiedUri"));
                      });
                    }
                  }}
                  onDeleteRecord={(rec) => setPendingDeleteRecord(rec)}
                  onOpenSourceInspector={openSourceInspector}
                  onOpenDiffSheetForException={() => {
                    setExceptionOnly(true);
                    setDiffSheetOpen(true);
                  }}
                  onEditField={(field) => {
                    setEditingField(field);
                    setFieldModalErr(null);
                    setFieldModalOpen(true);
                  }}
                  onDeleteField={(field) => setPendingDeleteField(field)}
                  onResetAnomalyFilter={() => setAnomalyFilter("all")}
                  onClearSearch={() => setRowSearch("")}
                  onQuickAddRow={() => void handleQuickAddRow()}
                />
              </div>

              {(totalRecords > TABLE_PAGE_SIZE ||
                Boolean(rowSearch.trim()) ||
                anomalyFilter !== "all") && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                  <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {rowSearch.trim() || anomalyFilter !== "all"
                      ? td("tables.ext.filteredRange", {
                          visible: filteredAndSortedRecords.length,
                          pageCount: records.length,
                          total: totalRecords,
                        })
                      : td("tables.ext.pageRange", {
                          start: Math.min(totalRecords, effectiveOffset + 1),
                          end: Math.min(totalRecords, effectiveOffset + records.length),
                          total: totalRecords,
                        })}
                  </span>
                  {totalRecords > TABLE_PAGE_SIZE && (
                    <TonePagination
                      page={page}
                      pageCount={Math.max(1, Math.ceil(totalRecords / TABLE_PAGE_SIZE))}
                      totalItems={totalRecords}
                      onPageChange={setPage}
                      locale={toneLocale}
                    />
                  )}
                </div>
              )}
            </div>
          ) : viewMode === "kanban" ? (
            <TablesKanban
              fields={fields}
              records={filteredAndSortedRecords}
              totalRecords={totalRecords}
              maxLimit={500}
              hasActiveFilters={Boolean(rowSearch.trim()) || anomalyFilter !== "all"}
              preferredGroupFieldKey={
                kanbanGroupFieldKey !== "__auto__" ? kanbanGroupFieldKey : undefined
              }
              onMoveCard={async (rec, groupField, nextLane) => {
                const ok = await commitInlineCell(rec, groupField, nextLane, { silentToast: true });
                if (!ok) return false;
                if (nextLane) {
                  toneToast.success(td("tables.ext.cardMovedToast", { lane: nextLane }));
                } else {
                  toneToast.success(t("tables.cellSavedToast"));
                }
                return true;
              }}
              onAddCardInLane={async (groupField, lane) => {
                await handleQuickAddRow({ [groupField.field_key]: lane });
              }}
              onOpenRecordDetail={(rec) => {
                setDetailError(null);
                setDetailRecordId(rec.id);
              }}
              onCopyRecordRef={(rec) => {
                const uri = buildFdbUri({
                  spaceSlug: selectedSpaceSlug,
                  kind: "record",
                  target: selectedTableId,
                  subTarget: rec.id,
                });
                if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                  void navigator.clipboard.writeText(uri).then(() => {
                    toneToast.success(td("vault.ext.copiedUri"));
                  });
                }
              }}
              onDeleteRecord={(rec) => setPendingDeleteRecord(rec)}
              onResetFilters={() => {
                setRowSearch("");
                setAnomalyFilter("all");
              }}
              onQuickAddRow={() => void handleQuickAddRow()}
            />
          ) : (
            /* Form Intake View */
            <div className="mx-auto max-w-xl py-2 sm:py-4">
              <div className="space-y-4">
                {editableFields.map((field) => {
                  const val = formValues[field.field_key] ?? "";
                  const choices = isSingleSelectField(field) ? extractSelectChoices(field) : [];
                  return (
                    <div key={field.id} className="space-y-1.5">
                      <ToneLabel htmlFor={`form-field-${field.field_key}`}>
                        {field.name}
                        {field.sensitive && (
                          <span className="ml-1.5 text-[var(--tone-warning-ink)]">
                            ({td("tables.ext.sensitiveTag")})
                          </span>
                        )}
                      </ToneLabel>

                      {isSingleSelectField(field) && choices.length > 0 ? (
                        <ToneSelect
                          id={`form-field-${field.field_key}`}
                          locale={toneLocale}
                          value={val}
                          options={choices.map((c) => ({ value: c, label: c }))}
                          onValueChange={(next) =>
                            setFormValues((prev) => ({ ...prev, [field.field_key]: next }))
                          }
                        />
                      ) : field.type === "checkbox" ? (
                        <div className="py-0.5">
                          <ToneSwitch
                            id={`form-field-${field.field_key}`}
                            checked={val === "true"}
                            aria-label={field.name}
                            onCheckedChange={(checked) =>
                              setFormValues((prev) => ({
                                ...prev,
                                [field.field_key]: checked ? "true" : "false",
                              }))
                            }
                          />
                        </div>
                      ) : (
                        <ToneInput
                          id={`form-field-${field.field_key}`}
                          type={
                            field.type === "date"
                              ? "date"
                              : field.type === "number" ||
                                  field.type === "currency" ||
                                  field.type === "percent"
                                ? "number"
                                : "text"
                          }
                          inputMode={
                            field.type === "number" ||
                            field.type === "currency" ||
                            field.type === "percent"
                              ? "decimal"
                              : undefined
                          }
                          className={
                            field.type === "number" ||
                            field.type === "currency" ||
                            field.type === "percent"
                              ? "tone-tabular"
                              : undefined
                          }
                          value={val}
                          onCompositionStart={() => {
                            imeComposingRef.current = true;
                          }}
                          onCompositionEnd={() => {
                            imeComposingRef.current = false;
                            imeLastEndAtRef.current = Date.now();
                          }}
                          onChange={(e) =>
                            setFormValues((prev) => ({
                              ...prev,
                              [field.field_key]: e.target.value,
                            }))
                          }
                          onKeyDown={(e) => {
                            if (
                              e.nativeEvent.isComposing ||
                              e.keyCode === 229 ||
                              shouldIgnoreEnterForIME(
                                e,
                                imeComposingRef.current,
                                imeLastEndAtRef.current,
                              )
                            ) {
                              return;
                            }
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleFormSubmit();
                            }
                          }}
                          placeholder={
                            field.type === "currency"
                              ? String(field.options?.currency ?? "USD")
                              : field.name
                          }
                        />
                      )}
                    </div>
                  );
                })}

                <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    disabled={submittingForm}
                    onClick={() => setFormValues({})}
                  >
                    {t("tables.formReset")}
                  </ToneButton>
                  <ToneButton
                    variant={stagedBatch ? "secondary" : "primary"}
                    size="sm"
                    loading={submittingForm}
                    onClick={() => void handleFormSubmit()}
                  >
                    {t("tables.formSubmit")}
                  </ToneButton>
                </div>
              </div>
            </div>
          )}

          {/* Floating Bulk Selection Bar */}
          <ToneFloatingBar
            open={selectedRowIds.size > 0 && viewMode === "grid"}
            position="fixed"
            locale={toneLocale}
            onClear={() => setSelectedRowIds(new Set())}
          >
            <span className="tone-tabular pr-1 font-medium text-[var(--tone-ink)]">
              {td("tables.ext.selectedCount", { count: selectedRowIds.size })}
            </span>
            <ToneButton variant="secondary" size="xs" onClick={handleExportSelectedCsv}>
              <Download
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("tables.ext.exportSelectedCsv")}
            </ToneButton>
            <ToneButton variant="destructive" size="xs" onClick={() => setBulkDeleteOpen(true)}>
              <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {td("tables.ext.bulkDelete")}
            </ToneButton>
          </ToneFloatingBar>
        </div>
      )}

      {/* AI Diff & Revisions Sheet */}
      <TablesDiffSheet
        open={diffSheetOpen}
        tableId={selectedTableId}
        onClose={() => {
          setDiffSheetOpen(false);
          setDiffError(null);
        }}
        exceptionOnly={exceptionOnly}
        onChangeExceptionOnly={setExceptionOnly}
        stagedBatch={stagedBatch}
        pendingBatches={pendingBatches}
        onSelectBatch={setSelectedBatchId}
        allDiffRows={normalizedDiffRows}
        visibleDiffRows={visibleDiffRows}
        diffStats={diffStats}
        liveSourceCells={liveSourceCells}
        fieldMap={fieldMap}
        recordNumberMap={recordNumberMap}
        committingBatch={committingBatch}
        lastCommittedBatch={lastCommittedBatch}
        undoingBatch={undoingBatch}
        error={diffError}
        onDismissError={() => setDiffError(null)}
        onDiscardBatch={() => void handleDiscardStagedBatch()}
        onCommitSelected={handleCommitSelectedDiffs}
        onUndoBatch={handleUndoBatch}
        onOpenSourceInspector={openSourceInspector}
      />

      {/* Record Detail Side-Drawer */}
      <TablesRecordDrawer
        open={Boolean(detailRecord)}
        record={detailRecord}
        fields={fields}
        saving={savingDetail}
        deleting={deletingDetail}
        error={detailError}
        onDismissError={() => setDetailError(null)}
        onClose={() => {
          setDetailRecordId(null);
          setDetailError(null);
          if (initialRecordId) setDismissedRecordId(initialRecordId);
        }}
        onSavePatch={handleSaveRecordPatch}
        onDeleteRecord={(rec) => setPendingDeleteRecord(rec)}
        onAskAiRecord={
          onNavigateUri
            ? (rec) => {
                const uri = buildFdbUri({
                  spaceSlug: selectedSpaceSlug,
                  kind: "record",
                  target: selectedTableId,
                  subTarget: rec.id,
                });
                const prompt = td("tables.ext.askAiRecordPrompt", { uri });
                setDetailRecordId(null);
                onNavigateUri(
                  `fdb://${encodeURIComponent(selectedSpaceSlug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
                );
              }
            : undefined
        }
        onOpenCollabRecord={(rec) => {
          const uri = buildFdbUri({
            spaceSlug: selectedSpaceSlug,
            kind: "record",
            target: selectedTableId,
            subTarget: rec.id,
          });
          setCollabTarget({
            uri,
            title: `${tableDetail?.name || t("tables.title")} #${rec.auto_number}`,
          });
        }}
        onOpenSourceInspector={openSourceInspector}
      />

      {/* Universal fdb:// Collab Drawer for Table Records */}
      {collabTarget && (
        <Suspense fallback={null}>
          <CollabDrawer
            open={Boolean(collabTarget)}
            onClose={() => setCollabTarget(null)}
            spaceSlug={selectedSpaceSlug}
            targetUri={collabTarget.uri}
            targetTitle={collabTarget.title}
            currentUserId={currentUserId}
            onNavigateUri={onNavigateUri}
            onOpenUri={(uri) => {
              setCollabTarget(null);
              onNavigateUri?.(uri);
            }}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded Source BBox Viewer */}
      {sourceTarget && (
        <Suspense fallback={null}>
          <SourceBboxViewer
            open={Boolean(sourceTarget)}
            target={sourceTarget}
            onClose={() => setSourceTarget(null)}
            onOpenFullFile={onOpenSourceFile}
            onNavigateUri={onNavigateUri}
          />
        </Suspense>
      )}

      {/* New Table Dialog */}
      <ToneDialog
        open={createTableOpen}
        onClose={() => {
          if (!creatingTable) setCreateTableOpen(false);
        }}
        closeDisabled={creatingTable}
        title={t("tables.createTableTitle")}
        maxWidth="md"
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingTable}
              onClick={() => setCreateTableOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingTable}
              onClick={() => void handleCreateTable()}
            >
              {t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {createTableErr && <ToneAlert tone="destructive">{createTableErr}</ToneAlert>}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <ToneLabel htmlFor="new-table-name" required>
                {t("tables.tableName")}
              </ToneLabel>
              <ToneInput
                id="new-table-name"
                value={newTableName}
                onCompositionStart={() => {
                  imeComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  imeComposingRef.current = false;
                  imeLastEndAtRef.current = Date.now();
                }}
                onChange={(e) => {
                  setNewTableName(e.target.value);
                  setCreateTableErr(null);
                }}
                onKeyDown={(e) => {
                  if (
                    e.nativeEvent.isComposing ||
                    e.keyCode === 229 ||
                    shouldIgnoreEnterForIME(e, imeComposingRef.current, imeLastEndAtRef.current)
                  ) {
                    return;
                  }
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCreateTable();
                  }
                }}
                placeholder={t("tables.tableNamePlaceholder")}
              />
            </div>
            <div className="space-y-1.5">
              <ToneLabel htmlFor="new-table-slug" optionalLabel={t("common.optional")}>
                {t("tables.tableSlug")}
              </ToneLabel>
              <ToneInput
                id="new-table-slug"
                value={newTableSlug}
                onCompositionStart={() => {
                  imeComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  imeComposingRef.current = false;
                  imeLastEndAtRef.current = Date.now();
                }}
                onChange={(e) => {
                  setNewTableSlug(e.target.value);
                  setCreateTableErr(null);
                }}
                onKeyDown={(e) => {
                  if (
                    e.nativeEvent.isComposing ||
                    e.keyCode === 229 ||
                    shouldIgnoreEnterForIME(e, imeComposingRef.current, imeLastEndAtRef.current)
                  ) {
                    return;
                  }
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCreateTable();
                  }
                }}
                placeholder={
                  deriveIdentifierFromName(newTableName, "slug") ||
                  td("tables.ext.tableSlugAutoHint")
                }
                className="font-mono"
              />
            </div>
          </div>
          <div className="space-y-1.5">
            <ToneLabel htmlFor="new-table-desc" optionalLabel={t("common.optional")}>
              {t("tables.tableDesc")}
            </ToneLabel>
            <ToneInput
              id="new-table-desc"
              value={newTableDesc}
              onCompositionStart={() => {
                imeComposingRef.current = true;
              }}
              onCompositionEnd={() => {
                imeComposingRef.current = false;
                imeLastEndAtRef.current = Date.now();
              }}
              onChange={(e) => setNewTableDesc(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.nativeEvent.isComposing ||
                  e.keyCode === 229 ||
                  shouldIgnoreEnterForIME(e, imeComposingRef.current, imeLastEndAtRef.current)
                ) {
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleCreateTable();
                }
              }}
              placeholder={t("tables.tableDescPlaceholder")}
            />
          </div>
        </div>
      </ToneDialog>

      {/* Create / Edit Field Dialog */}
      <TableFieldModal
        open={fieldModalOpen}
        editingField={editingField}
        fieldTypeOptions={fieldTypeOptions}
        submitting={savingField}
        error={fieldModalErr}
        onClose={() => {
          setFieldModalOpen(false);
          setEditingField(null);
        }}
        onSubmitCreate={handleCreateField}
        onSubmitEdit={handleUpdateField}
        onToggleFieldIndex={handleToggleFieldIndex}
      />

      {/* Save Custom View Dialog */}
      <ToneDialog
        open={saveViewOpen}
        onClose={() => {
          if (!savingView) setSaveViewOpen(false);
        }}
        closeDisabled={savingView}
        title={td("tables.ext.saveViewTitle")}
        maxWidth="sm"
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={savingView}
              onClick={() => setSaveViewOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={savingView}
              disabled={!newViewName.trim()}
              onClick={() => void handleSaveCustomView()}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-1.5">
          <ToneLabel htmlFor="save-view-name" required>
            {td("tables.ext.saveView")}
          </ToneLabel>
          <ToneInput
            id="save-view-name"
            value={newViewName}
            onCompositionStart={() => {
              imeComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              imeComposingRef.current = false;
              imeLastEndAtRef.current = Date.now();
            }}
            onChange={(e) => setNewViewName(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.nativeEvent.isComposing ||
                e.keyCode === 229 ||
                shouldIgnoreEnterForIME(e, imeComposingRef.current, imeLastEndAtRef.current)
              ) {
                return;
              }
              if (e.key === "Enter") {
                e.preventDefault();
                void handleSaveCustomView();
              }
            }}
            placeholder={td("tables.ext.viewNamePlaceholder")}
          />
        </div>
      </ToneDialog>

      {/* Delete Field Impact Confirmation */}
      <DeleteFieldImpactModal
        open={pendingDeleteField !== null}
        tableId={selectedTableId}
        field={pendingDeleteField}
        deleting={deletingField}
        onClose={() => setPendingDeleteField(null)}
        onConfirmDelete={handleConfirmDeleteField}
      />

      {/* CSV Import Modal */}
      <TableCsvImportModal
        open={csvImportOpen}
        importing={importingCsv}
        error={csvImportErr}
        onClose={() => setCsvImportOpen(false)}
        onImport={handleImportCsv}
      />

      {/* Bulk Delete Rows Confirm */}
      <ToneConfirmDialog
        open={bulkDeleteOpen}
        onClose={() => {
          if (!bulkDeleting) setBulkDeleteOpen(false);
        }}
        onConfirm={() => void handleBulkDeleteSelected()}
        title={td("tables.ext.bulkDelete")}
        message={td("tables.ext.bulkDeleteConfirm", { count: selectedRowIds.size })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={bulkDeleting}
        locale={toneLocale}
      />

      {/* Single Record Delete Confirm */}
      <ToneConfirmDialog
        open={pendingDeleteRecord !== null}
        onClose={() => {
          if (!deletingDetail) setPendingDeleteRecord(null);
        }}
        onConfirm={() => {
          if (pendingDeleteRecord) void handleDeleteSingleRecord(pendingDeleteRecord);
        }}
        title={td("tables.ext.deleteRow")}
        message={
          pendingDeleteRecord
            ? td("tables.ext.deleteRowConfirm", { num: pendingDeleteRecord.auto_number })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingDetail}
        locale={toneLocale}
      />

      {/* Delete Table Confirm */}
      <ToneConfirmDialog
        open={deleteTableOpen}
        onClose={() => {
          if (!deletingTable) setDeleteTableOpen(false);
        }}
        onConfirm={() => void handleDeleteTable()}
        title={td("tables.ext.deleteTable")}
        message={
          tableDetail ? td("tables.ext.deleteTableConfirm", { name: tableDetail.name }) : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingTable}
        locale={toneLocale}
      />
    </div>
  );
}
