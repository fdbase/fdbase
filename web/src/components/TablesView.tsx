import {
  AlertTriangle,
  BookmarkPlus,
  Copy,
  Cpu,
  Download,
  GitCompareArrows,
  MoreHorizontal,
  PackagePlus,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Table2,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, api, isAbortError } from "@/api";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import type { SourceBboxTarget } from "@/components/SourceBboxViewer";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneFloatingBar } from "@/components/ui/floating-bar";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneLabel } from "@/components/ui/label";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { TonePagination } from "@/components/ui/pagination";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTabs, type ToneTabItem } from "@/components/ui/tabs";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { TablesMatrixIllustration } from "@/components/visuals/WorkspaceIllustrations";
import {
  apiData,
  sanitizeBatchOperationForServer,
  type TableAiExtractResponse,
  type TableColumnSummary,
  useDataT,
} from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { type FdbNavigateHandler, buildFdbUri } from "@/lib/navigation";
import {
  type AnomalyLevel,
  type ColumnSummaryFn,
  type GridSelectionRange,
  type KanbanViewConfig,
  type NormalizedTableViewConfig,
  type TableFilterRule,
  type TableRowDensity,
  type TableSortRule,
  applyFieldVisibilityAndOrder,
  areTableFieldsEquivalent,
  buildCsvFromRecords,
  classifyCellAnomaly,
  countRecordAnomalies,
  createDefaultViewConfig,
  deriveIdentifierFromName,
  filterDiffRowsForReview,
  filterRecordsForReview,
  getRecordFieldValue,
  isValidTableSlug,
  isViewConfigDirty,
  normalizeGridSelection,
  parseStableFilterKey,
  parseStableSortKey,
  parseTableViewConfig,
  serializeTableViewConfig,
  shouldIgnoreEnterForIME,
  toServerQueryFilters,
} from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type {
  BatchDiffItem,
  BatchOperation,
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
  extractSelectChoices,
  formatCellValue,
  isFormulaField,
  isSingleSelectField,
  normalizeCellSource,
} from "./tables/table-format";
import type {
  LiveSourceCellItem,
  NormalizedDiffRow,
  StagedBatchWithMeta,
} from "./tables/TablesDiffSheet";
import type { TableFormConfig } from "./tables/TablesFormView";
import { type TableSortState, TablesGrid } from "./tables/TablesGrid";
import {
  DensityPopover,
  FieldsVisibilityPopover,
  FilterBuilderPopover,
  KanbanConfigPopover,
  SortBuilderPopover,
} from "./tables/TableToolbarPopovers";
import { type ActiveTableViewMode, TableViewBar } from "./tables/TableViewBar";

const TablesKanban = lazy(() =>
  import("./tables/TablesKanban").then((m) => ({ default: m.TablesKanban })),
);
const TablesFormView = lazy(() =>
  import("./tables/TablesFormView").then((m) => ({ default: m.TablesFormView })),
);
const TablesDiffSheet = lazy(() =>
  import("./tables/TablesDiffSheet").then((m) => ({ default: m.TablesDiffSheet })),
);
const TablesAiExtractSheet = lazy(() =>
  import("./tables/TablesAiExtractSheet").then((m) => ({ default: m.TablesAiExtractSheet })),
);
const TablesRecordDrawer = lazy(() =>
  import("./tables/TablesRecordDrawer").then((m) => ({ default: m.TablesRecordDrawer })),
);
const TableImportWizardModal = lazy(() =>
  import("./tables/TableImportWizardModal").then((m) => ({ default: m.TableImportWizardModal })),
);
const TableFieldModal = lazy(() =>
  import("./tables/TablesModals").then((m) => ({ default: m.TableFieldModal })),
);
const DeleteFieldImpactModal = lazy(() =>
  import("./tables/TablesModals").then((m) => ({ default: m.DeleteFieldImpactModal })),
);
const SourceBboxViewer = lazy(() =>
  import("./SourceBboxViewer").then((m) => ({ default: m.SourceBboxViewer })),
);

const TABLE_PAGE_SIZE = 50;
const DEFAULT_SAMPLE_KIT = "trade-quote-bilingual";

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

function loadLocalColumnWidths(tableId: string): Record<string, number> {
  if (typeof window === "undefined" || !tableId) return {};
  try {
    const raw = window.localStorage.getItem(`fdbase:table:widths:${tableId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 80 && n <= 800) out[k] = Math.round(n);
    }
    return out;
  } catch {
    return {};
  }
}

function saveLocalColumnWidths(tableId: string, widths: Record<string, number>) {
  if (typeof window === "undefined" || !tableId) return;
  try {
    window.localStorage.setItem(`fdbase:table:widths:${tableId}`, JSON.stringify(widths));
  } catch {
    // Ignore storage quota errors
  }
}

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
  const [serverColumnSummaries, setServerColumnSummaries] = useState<
    Record<string, TableColumnSummary> | undefined
  >(undefined);

  // Unified view configuration (persisted to saved views)
  const [viewMode, setViewMode] = useState<ActiveTableViewMode>("grid");
  const [viewConfig, setViewConfig] = useState<NormalizedTableViewConfig>(() =>
    createDefaultViewConfig(),
  );

  // Search (debounced -> real cross-page server search)
  const [rowSearch, setRowSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(rowSearch.trim());
    }, 220);
    return () => window.clearTimeout(timer);
  }, [rowSearch]);

  const [page, setPage] = useState(1);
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
  const activeSavedViewIdRef = useRef<string | null>(activeSavedViewId);
  useEffect(() => {
    activeSavedViewIdRef.current = activeSavedViewId;
  }, [activeSavedViewId]);
  const lastBatchesFetchedRef = useRef<{ tableId: string; ts: number } | null>(null);
  const recordVersionsRef = useRef<Map<string, number>>(new Map());
  const recordPatchQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());
  const imeComposingRef = useRef(false);
  const imeLastEndAtRef = useRef(0);

  // Save/Delete view & rename table modals
  const [saveViewOpen, setSaveViewOpen] = useState(false);
  const [newViewName, setNewViewName] = useState("");
  const [savingView, setSavingView] = useState(false);
  const [pendingDeleteView, setPendingDeleteView] = useState<TableView | null>(null);
  const [deletingView, setDeletingView] = useState(false);

  const [renameTableOpen, setRenameTableOpen] = useState(false);
  const [renameTableDraft, setRenameTableDraft] = useState("");
  const [renamingTable, setRenamingTable] = useState(false);

  // Selection, inline saving, record detail & collab
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(() => new Set());
  const [savingCellKey, setSavingCellKey] = useState<string | null>(null);
  const [detailRecordId, setDetailRecordId] = useState<string | null>(initialRecordId ?? null);
  const [dismissedRecordId, setDismissedRecordId] = useState<string | null>(null);
  const [savingDetail, setSavingDetail] = useState(false);
  const [deletingDetail, setDeletingDetail] = useState(false);
  const [duplicatingDetail, setDuplicatingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [pendingDeleteRecord, setPendingDeleteRecord] = useState<TableRecord | null>(null);
  const [sourceTarget, setSourceTarget] = useState<SourceBboxTarget | null>(null);

  // Sample kits
  const [samples, setSamples] = useState<SampleKitInfo[]>([]);
  const [installingSampleKit, setInstallingSampleKit] = useState<string | null>(null);

  // Table create/delete dialogs
  const [createTableOpen, setCreateTableOpen] = useState(false);
  const [newTableSlug, setNewTableSlug] = useState("");
  const [newTableName, setNewTableName] = useState("");
  const [newTableDesc, setNewTableDesc] = useState("");
  const [creatingTable, setCreatingTable] = useState(false);
  const [createTableErr, setCreateTableErr] = useState<string | null>(null);
  const [deleteTableOpen, setDeleteTableOpen] = useState(false);
  const [deletingTable, setDeletingTable] = useState(false);

  // Field modals
  const [fieldModalOpen, setFieldModalOpen] = useState(false);
  const [editingField, setEditingField] = useState<TableField | null>(null);
  const [savingField, setSavingField] = useState(false);
  const [fieldModalErr, setFieldModalErr] = useState<string | null>(null);
  const [pendingDeleteField, setPendingDeleteField] = useState<TableField | null>(null);
  const [deletingField, setDeletingField] = useState(false);

  // Bulk delete & Import wizard
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [importWizardOpen, setImportWizardOpen] = useState(false);

  // AI Extract & Diff sheets + Undo banner
  const [aiExtractOpen, setAiExtractOpen] = useState(false);
  const [diffSheetOpen, setDiffSheetOpen] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [exceptionOnly, setExceptionOnly] = useState(false);
  const [pendingBatches, setPendingBatches] = useState<StagedBatchWithMeta[]>([]);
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

  const activeSavedView = useMemo(
    () => savedViews.find((v) => v.id === activeSavedViewId) ?? null,
    [activeSavedViewId, savedViews],
  );

  const isViewDirty = useMemo(
    () => Boolean(activeSavedView && isViewConfigDirty(activeSavedView.config, viewConfig)),
    [activeSavedView, viewConfig],
  );

  const fieldMap = useMemo(() => {
    const map = new Map<string, TableField>();
    for (const f of fields) map.set(f.field_key, f);
    return map;
  }, [fields]);

  const { orderedAll: orderedFields, visible: visibleFields } = useMemo(
    () => applyFieldVisibilityAndOrder(fields, viewConfig.field_order, viewConfig.hidden_fields),
    [fields, viewConfig.field_order, viewConfig.hidden_fields],
  );

  const primarySortState = useMemo<TableSortState | null>(() => {
    const first = viewConfig.sorts[0];
    return first ? { fieldKey: first.field, dir: first.dir } : null;
  }, [viewConfig.sorts]);

  const serverQueryFilters = useMemo(
    () => toServerQueryFilters(viewConfig.filters, fieldMap),
    [fieldMap, viewConfig.filters],
  );

  const serverQuerySorts = useMemo(
    () => viewConfig.sorts.map((s) => ({ field: s.field, dir: s.dir, desc: s.dir === "desc" })),
    [viewConfig.sorts],
  );

  const filterKey = useMemo(
    () => JSON.stringify({ c: viewConfig.filter_conjunction, f: serverQueryFilters }),
    [serverQueryFilters, viewConfig.filter_conjunction],
  );
  const sortKey = useMemo(() => JSON.stringify(serverQuerySorts), [serverQuerySorts]);

  const effectiveLimit = viewMode === "kanban" ? 500 : TABLE_PAGE_SIZE;
  const effectiveOffset = viewMode === "kanban" ? 0 : (page - 1) * TABLE_PAGE_SIZE;
  const loadingTables = loadedSpaceKey !== `${selectedSpaceSlug}\0${spaceRefreshTick}`;
  const tableLoadKey = `${selectedTableId}\0${effectiveLimit}\0${effectiveOffset}\0${debouncedSearch}\0${filterKey}\0${sortKey}\0${tableRefreshTick}`;
  const loadingData = Boolean(selectedTableId) && loadedTableKey !== tableLoadKey;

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

  const fieldTypeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "text", label: t("tables.fieldType.text") },
      { value: "long_text", label: td("tables.ext.fieldType.long_text") },
      { value: "number", label: t("tables.fieldType.number") },
      { value: "currency", label: t("tables.fieldType.currency") },
      { value: "percent", label: t("tables.fieldType.percent") },
      { value: "single_select", label: t("tables.fieldType.select") },
      { value: "multi_select", label: td("tables.ext.fieldType.multi_select") },
      { value: "checkbox", label: t("tables.fieldType.checkbox") },
      { value: "date", label: t("tables.fieldType.date") },
      { value: "datetime", label: td("tables.ext.fieldType.datetime") },
      { value: "url", label: td("tables.ext.fieldType.url") },
      { value: "email", label: td("tables.ext.fieldType.email") },
      { value: "link", label: td("tables.ext.fieldType.link") },
      { value: "lookup", label: td("tables.ext.fieldType.lookup") },
      { value: "rollup", label: td("tables.ext.fieldType.rollup") },
      { value: "formula", label: t("tables.fieldType.formula") },
    ],
    [t, td],
  );

  const applySavedView = useCallback((view: TableView, tableIdForWidths?: string) => {
    setActiveSavedViewId(view.id);
    setPage(1);
    const nextKind: ActiveTableViewMode =
      view.kind === "kanban" || view.kind === "form" ? view.kind : "grid";
    setViewMode(nextKind);
    const parsed = parseTableViewConfig(view.config);
    const localWidths = loadLocalColumnWidths(tableIdForWidths ?? selectedTableIdRef.current);
    if (Object.keys(parsed.column_widths).length === 0 && Object.keys(localWidths).length > 0) {
      parsed.column_widths = localWidths;
    }
    setViewConfig(parsed);
  }, []);

  function handleSelectTableTab(tableId: string) {
    setSelectedTableId(tableId);
    setPage(1);
    setRowSearch("");
    setDebouncedSearch("");
    setActiveSavedViewId(null);
    setViewMode("grid");
    setViewConfig({
      ...createDefaultViewConfig(),
      column_widths: loadLocalColumnWidths(tableId),
    });
    setServerColumnSummaries(undefined);
    setSelectedRowIds(new Set());
    setSourceTarget(null);
    setPendingBatches([]);
    setSelectedBatchId(null);
    setLastCommittedBatch(null);
    setDetailError(null);
    setDiffError(null);
  }

  const [schemaReadyTableId, setSchemaReadyTableId] = useState<string | null>(null);
  const samplesLoadedRef = useRef(false);

  // Lazy-load sample templates only when the space has zero tables (empty template state)
  useEffect(() => {
    if (samplesLoadedRef.current || !loadedSpaceKey || tables.length > 0) return;
    samplesLoadedRef.current = true;
    let active = true;
    api
      .listSamples()
      .then((list) => {
        if (active) setSamples(list);
      })
      .catch(() => {
        samplesLoadedRef.current = false;
      });
    return () => {
      active = false;
    };
  }, [loadedSpaceKey, tables.length]);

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
          setActiveSavedViewId(null);
          setViewMode("grid");
          setViewConfig({
            ...createDefaultViewConfig(),
            column_widths: loadLocalColumnWidths(nextId),
          });
        }
        setSelectedTableId(nextId);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setTables([]);
        setSelectedTableId("");
        setError(formatHumanError(err, tRef.current, "tables.loadFailed").message);
      })
      .finally(() => {
        if (active) setLoadedSpaceKey(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [initialTargetId, selectedSpaceSlug, spaceRefreshTick]);

  const loadSelectedTableData = useCallback((tableId: string, opts?: { recordsOnly?: boolean }) => {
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
  }, []);

  // Effect A: Table schema, views & pending AI batches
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
        const viewsList = detail.views ?? [];
        setSavedViews(viewsList);
        const nextFields = detail.fields ?? [];
        setFields((prev) => (areTableFieldsEquivalent(prev, nextFields) ? prev : nextFields));
        setPendingBatches(batchList);
        lastBatchesFetchedRef.current = { tableId: selectedTableId, ts: Date.now() };
        setSelectedBatchId((prev) =>
          prev && batchList.some((b) => b.batch_id === prev)
            ? prev
            : (batchList[0]?.batch_id ?? null),
        );
        // Bind to first saved view automatically if none selected yet (batched before marking schema ready)
        if (!activeSavedViewIdRef.current && viewsList.length > 0) {
          const defaultGrid = viewsList.find((v) => v.kind === "grid") ?? viewsList[0]!;
          applySavedView(defaultGrid, selectedTableId);
        }
        setSchemaReadyTableId(selectedTableId);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(formatHumanError(err, tRef.current, "tables.loadFailed").message);
        setSchemaReadyTableId(selectedTableId);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [applySavedView, schemaRefreshTick, selectedTableId]);

  // Effect B: Server-side cross-page records query (waits for schemaReadyTableId so default saved view never aborts & refetches;
  // depends strictly on primitive filterKey/sortKey so fields updates never re-trigger an infinite query loop)
  useEffect(() => {
    if (!selectedTableId || schemaReadyTableId !== selectedTableId) return;
    let active = true;
    const controller = new AbortController();
    const key = tableLoadKey;
    const { conjunction, filters } = parseStableFilterKey(filterKey);
    const sorts = parseStableSortKey(sortKey);
    apiData
      .queryTableRecords(
        selectedTableId,
        {
          limit: effectiveLimit,
          offset: effectiveOffset,
          ...(debouncedSearch ? { search: debouncedSearch } : {}),
          ...(filters.length > 0
            ? {
                filters,
                filter_conjunction: conjunction,
              }
            : {}),
          ...(sorts.length > 0 ? { sorts } : {}),
        },
        { signal: controller.signal },
      )
      .then((queryRes) => {
        if (!active) return;
        if (queryRes.fields && queryRes.fields.length > 0) {
          const nextFields = queryRes.fields;
          setFields((prev) => (areTableFieldsEquivalent(prev, nextFields) ? prev : nextFields));
        }
        const normalizedRecords = (queryRes.items ?? []).map((rec) => {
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
        setTotalRecords(queryRes.total ?? normalizedRecords.length);
        setSelectedRowIds(new Set());
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(formatHumanError(err, tRef.current, "tables.loadFailed").message);
      })
      .finally(() => {
        if (active) setLoadedTableKey(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    debouncedSearch,
    effectiveLimit,
    effectiveOffset,
    filterKey,
    schemaReadyTableId,
    selectedTableId,
    sortKey,
    tableLoadKey,
  ]);

  // Effect C: Full-table column summaries for sticky footer (waits for schemaReadyTableId to avoid aborted double-fire;
  // depends strictly on primitive filterKey to prevent fields-driven abort storms)
  useEffect(() => {
    if (!selectedTableId || schemaReadyTableId !== selectedTableId || viewMode !== "grid") return;
    let active = true;
    const controller = new AbortController();
    const { conjunction, filters } = parseStableFilterKey(filterKey);
    apiData
      .aggregateTableAdvanced(
        selectedTableId,
        {
          ...(debouncedSearch ? { search: debouncedSearch } : {}),
          ...(filters.length > 0
            ? {
                filters,
                filter_conjunction: conjunction,
              }
            : {}),
          include_column_summaries: true,
        },
        { signal: controller.signal },
      )
      .then((res) => {
        if (active && res?.column_summaries) {
          setServerColumnSummaries(res.column_summaries);
        }
      })
      .catch(() => {
        if (active) setServerColumnSummaries(undefined);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [debouncedSearch, filterKey, schemaReadyTableId, selectedTableId, tableRefreshTick, viewMode]);

  // Refresh pending AI proposals when opening Diff drawer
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

  // Deep-linked record fallback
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

  // Only apply client anomalyFilter (search & sort are authoritative on server!)
  const displayRecords = useMemo(() => {
    if (viewConfig.anomaly_filter === "all") return records;
    return filterRecordsForReview(records, fields, {
      anomalyFilter: viewConfig.anomaly_filter,
    });
  }, [fields, records, viewConfig.anomaly_filter]);

  const recordAnomalyStats = useMemo(
    () => countRecordAnomalies(records, fields),
    [fields, records],
  );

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

  const detailRecordIdx = useMemo(
    () => (detailRecord ? displayRecords.findIndex((r) => r.id === detailRecord.id) : -1),
    [detailRecord, displayRecords],
  );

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
    for (const rec of records) map.set(rec.id, rec.auto_number);
    if (deepLinkedRecord) map.set(deepLinkedRecord.id, deepLinkedRecord.auto_number);
    return map;
  }, [deepLinkedRecord, records]);

  // Normalized Diff rows for AI Diff Sheet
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
        loadTablesForSpace(selectedSpaceSlug);
        onSampleInstalled?.();
      } catch (err) {
        setError(formatHumanError(err, t, "tables.sampleInstallFailed").message);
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

  // --- View CRUD ---
  async function handleCreateView(input: { name: string; kind: ActiveTableViewMode }) {
    if (!selectedTableId) return;
    setError(null);
    const created = await apiData.createTableView(selectedTableId, {
      name: input.name,
      kind: input.kind,
      config: serializeTableViewConfig(
        input.kind === viewMode ? viewConfig : createDefaultViewConfig(),
      ),
    });
    setSavedViews((prev) => [...prev, created]);
    applySavedView(created, selectedTableId);
    toneToast.success(td("tables.ext.viewSavedToast"));
  }

  async function handleSaveCurrentView() {
    if (!selectedTableId || !activeSavedView || savingView) return;
    setSavingView(true);
    setError(null);
    try {
      const updated = await apiData.updateTableView(selectedTableId, activeSavedView.id, {
        kind: viewMode,
        config: serializeTableViewConfig(viewConfig),
      });
      setSavedViews((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
      toneToast.success(td("tables.ext.viewUpdatedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "tables.loadFailed").message;
      setError(msg);
      toneToast.error(msg);
    } finally {
      setSavingView(false);
    }
  }

  async function handleSaveAsNewView() {
    if (!selectedTableId || savingView) return;
    const trimmed = newViewName.trim();
    if (!trimmed) return;
    setSavingView(true);
    setError(null);
    try {
      const created = await apiData.createTableView(selectedTableId, {
        name: trimmed,
        kind: viewMode,
        config: serializeTableViewConfig(viewConfig),
      });
      setSavedViews((prev) => [...prev, created]);
      setActiveSavedViewId(created.id);
      setNewViewName("");
      setSaveViewOpen(false);
      toneToast.success(td("tables.ext.viewSavedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setSavingView(false);
    }
  }

  async function handleRenameView(view: TableView, nextName: string) {
    if (!selectedTableId) return;
    try {
      const updated = await apiData.updateTableView(selectedTableId, view.id, { name: nextName });
      setSavedViews((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
      toneToast.success(td("tables.ext.viewUpdatedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.loadFailed").message);
    }
  }

  async function handleDuplicateView(view: TableView) {
    if (!selectedTableId) return;
    try {
      const created = await apiData.createTableView(selectedTableId, {
        name: `${view.name} (2)`,
        kind: view.kind,
        config: view.config ?? {},
      });
      setSavedViews((prev) => [...prev, created]);
      applySavedView(created, selectedTableId);
      toneToast.success(td("tables.ext.viewSavedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.loadFailed").message);
    }
  }

  async function handleConfirmDeleteView() {
    if (!selectedTableId || !pendingDeleteView || deletingView) return;
    setDeletingView(true);
    try {
      await apiData.deleteTableView(selectedTableId, pendingDeleteView.id);
      const remaining = savedViews.filter((v) => v.id !== pendingDeleteView.id);
      setSavedViews(remaining);
      if (activeSavedViewId === pendingDeleteView.id) {
        if (remaining[0]) applySavedView(remaining[0], selectedTableId);
        else setActiveSavedViewId(null);
      }
      setPendingDeleteView(null);
      toneToast.success(td("tables.ext.viewDeletedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setDeletingView(false);
    }
  }

  async function handleSaveFormConfig(nextFormConfig: TableFormConfig) {
    if (!selectedTableId) return;
    const nextCfg: NormalizedTableViewConfig = {
      ...viewConfig,
      form: nextFormConfig as unknown as Record<string, unknown>,
    };
    setViewConfig(nextCfg);
    const payloadConfig = {
      ...serializeTableViewConfig(nextCfg),
      form_settings: nextFormConfig,
      form: nextFormConfig,
    };
    if (activeSavedView && activeSavedView.kind === "form") {
      const updated = await apiData.updateTableView(selectedTableId, activeSavedView.id, {
        config: payloadConfig,
      });
      setSavedViews((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
    } else {
      const created = await apiData.createTableView(selectedTableId, {
        name: t("tables.view.form"),
        kind: "form",
        config: payloadConfig,
      });
      setSavedViews((prev) => [...prev, created]);
      setActiveSavedViewId(created.id);
    }
  }

  // --- Table CRUD ---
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
      loadTablesForSpace(selectedSpaceSlug, created.id);
    } catch (err) {
      setCreateTableErr(formatHumanError(err, t, "tables.tableCreateFailed").message);
    } finally {
      setCreatingTable(false);
    }
  }

  async function handleRenameTable() {
    if (!selectedTableId || renamingTable) return;
    const trimmed = renameTableDraft.trim();
    if (!trimmed) return;
    setRenamingTable(true);
    try {
      const updated = await apiData.updateTable(selectedTableId, { name: trimmed });
      setTableDetail(updated);
      setTables((prev) =>
        prev.map((tb) => (tb.id === updated.id ? { ...tb, name: updated.name } : tb)),
      );
      setRenameTableOpen(false);
      toneToast.success(td("tables.ext.tableRenamedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setRenamingTable(false);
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
      loadTablesForSpace(selectedSpaceSlug);
    } catch (err) {
      setError(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setDeletingTable(false);
    }
  }

  // --- Field CRUD & Reorder ---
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
      loadSelectedTableData(selectedTableId);
    } catch (err) {
      setFieldModalErr(formatHumanError(err, t, "tables.fieldCreateFailed").message);
      throw err;
    } finally {
      setSavingField(false);
    }
  }

  async function handleUpdateField(
    fieldId: string,
    payload: {
      name: string;
      type?: TableFieldType;
      options: Record<string, unknown>;
      merge_options?: boolean;
      sensitive: boolean;
    },
  ) {
    if (!selectedTableId) return;
    setSavingField(true);
    setFieldModalErr(null);
    try {
      await apiData.updateTableField(selectedTableId, fieldId, payload);
      setFieldModalOpen(false);
      setEditingField(null);
      toneToast.success(td("tables.ext.fieldUpdatedToast"));
      loadSelectedTableData(selectedTableId);
    } catch (err) {
      setFieldModalErr(formatHumanError(err, t, "tables.fieldCreateFailed").message);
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
      loadSelectedTableData(selectedTableId);
    } catch (err) {
      setError(formatHumanError(err, t, "tables.loadFailed").message);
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
      setFieldModalErr(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setSavingField(false);
    }
  }

  function handleMoveField(fieldKey: string, delta: -1 | 1) {
    const keys = orderedFields.map((f) => f.field_key);
    const idx = keys.indexOf(fieldKey);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= keys.length) return;
    const swapped = [...keys];
    [swapped[idx], swapped[nextIdx]] = [swapped[nextIdx]!, swapped[idx]!];
    setViewConfig((prev) => ({ ...prev, field_order: swapped }));
    // Persist canonical order to backend as well when no custom order divergence
    if (selectedTableId) {
      const idByKey = new Map(fields.map((f) => [f.field_key, f.id]));
      const fieldIds = swapped.map((k) => idByKey.get(k)).filter((id): id is string => Boolean(id));
      if (fieldIds.length === fields.length) {
        void apiData.reorderTableFields(selectedTableId, fieldIds).catch(() => {});
      }
    }
  }

  function handleChangeColumnWidth(fieldKey: string, width: number) {
    setViewConfig((prev) => {
      const nextWidths = { ...prev.column_widths, [fieldKey]: width };
      saveLocalColumnWidths(selectedTableId, nextWidths);
      return { ...prev, column_widths: nextWidths };
    });
  }

  function handleChangeColumnSummary(fieldKey: string, fn: ColumnSummaryFn) {
    setViewConfig((prev) => ({
      ...prev,
      summaries: { ...prev.summaries, [fieldKey]: fn },
    }));
  }

  // --- Record CRUD, Inline Editing, Paste & Bulk Ops ---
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
      setError(formatHumanError(err, t, "tables.recordCreateFailed").message);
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
        const msg = formatHumanError(err, t, "tables.saveCellFailed").message;
        setError(msg);
        toneToast.error(msg);
      }
      return false;
    } finally {
      setSavingCellKey(null);
    }
  }

  async function commitInlineMultiSelect(
    record: TableRecord,
    field: TableField,
    nextValues: string[],
  ): Promise<boolean> {
    if (!selectedTableId) return false;
    const cellId = `${record.id}:${field.field_key}`;
    setSavingCellKey(cellId);
    try {
      const updated = await runSerializedRecordPatch(record, { [field.field_key]: nextValues });
      setRecords((prev) =>
        prev.map((r) =>
          r.id === record.id
            ? {
                ...r,
                ...updated,
                data: { ...r.data, ...(updated.data ?? { [field.field_key]: nextValues }) },
              }
            : r,
        ),
      );
      return true;
    } catch (err) {
      if (!handleVersionConflict(err)) {
        toneToast.error(formatHumanError(err, t, "tables.saveCellFailed").message);
      }
      return false;
    } finally {
      setSavingCellKey(null);
    }
  }

  async function handlePasteMatrix(startRow: number, startCol: number, matrix: string[][]) {
    if (!selectedTableId || matrix.length === 0) return;
    // Fast path for single cell
    if (matrix.length === 1 && matrix[0]!.length === 1) {
      const rec = displayRecords[startRow];
      const field = visibleFields[startCol];
      if (!rec || !field) return;
      if (isFormulaField(field) || field.type === "auto_number" || rec.locked) return;
      await commitInlineCell(rec, field, matrix[0]![0]!);
      return;
    }

    const valuesList: Array<{
      record_id?: string;
      expected_data_version?: number;
      data: Record<string, unknown>;
    }> = [];
    let writtenCells = 0;
    let skippedReadOnly = 0;

    for (let rOff = 0; rOff < matrix.length; rOff += 1) {
      const rowVals = matrix[rOff]!;
      const targetRec = displayRecords[startRow + rOff];
      if (targetRec?.locked) {
        skippedReadOnly += rowVals.length;
        continue;
      }
      const patch: Record<string, unknown> = {};
      for (let cOff = 0; cOff < rowVals.length; cOff += 1) {
        const field = visibleFields[startCol + cOff];
        if (!field) continue;
        if (isFormulaField(field) || field.type === "auto_number") {
          skippedReadOnly += 1;
          continue;
        }
        const prevVal = targetRec?.data?.[field.field_key];
        patch[field.field_key] = coerceInputValue(field, rowVals[cOff]!, prevVal);
        writtenCells += 1;
      }
      if (Object.keys(patch).length > 0) {
        valuesList.push({
          ...(targetRec
            ? {
                record_id: targetRec.id,
                expected_data_version:
                  recordVersionsRef.current.get(targetRec.id) ?? targetRec.data_version,
              }
            : {}),
          data: patch,
        });
      }
    }

    if (valuesList.length === 0) return;

    try {
      const res = await apiData.bulkTableRecords(selectedTableId, {
        action: "update",
        values_list: valuesList,
      });
      if (res.batch_id) {
        setLastCommittedBatch({ batchId: res.batch_id, count: res.affected || valuesList.length });
      }
      toneToast.success(
        skippedReadOnly > 0
          ? td("tables.ext.pastePartialSkipped", { cells: writtenCells, skipped: skippedReadOnly })
          : td("tables.ext.pasteSuccess", { cells: writtenCells }),
      );
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.saveCellFailed").message);
    }
  }

  async function handleClearRange(range: GridSelectionRange) {
    if (!selectedTableId) return;
    const { minRow, maxRow, minCol, maxCol } = normalizeGridSelection(range);
    const valuesList: Array<{
      record_id: string;
      expected_data_version?: number;
      data: Record<string, unknown>;
    }> = [];
    let clearedCells = 0;

    for (let r = minRow; r <= maxRow; r += 1) {
      const rec = displayRecords[r];
      if (!rec || rec.locked) continue;
      const patch: Record<string, unknown> = {};
      for (let c = minCol; c <= maxCol; c += 1) {
        const field = visibleFields[c];
        if (!field || isFormulaField(field) || field.type === "auto_number") continue;
        patch[field.field_key] =
          field.type === "multi_select" ? [] : field.type === "checkbox" ? false : null;
        clearedCells += 1;
      }
      if (Object.keys(patch).length > 0) {
        valuesList.push({
          record_id: rec.id,
          expected_data_version: recordVersionsRef.current.get(rec.id) ?? rec.data_version,
          data: patch,
        });
      }
    }
    if (valuesList.length === 0) return;
    try {
      const res = await apiData.bulkTableRecords(selectedTableId, {
        action: "update",
        values_list: valuesList,
      });
      if (res.batch_id) {
        setLastCommittedBatch({ batchId: res.batch_id, count: res.affected || valuesList.length });
      }
      toneToast.success(td("tables.ext.clearedCells", { cells: clearedCells }));
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.saveCellFailed").message);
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
        const msg = formatHumanError(err, t, "tables.saveCellFailed").message;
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
        const msg = formatHumanError(err, t, "tables.saveCellFailed").message;
        setDetailError(msg);
        toneToast.error(msg);
      }
    } finally {
      setSavingDetail(false);
    }
  }

  async function handleDuplicateRecord(record: TableRecord) {
    if (!selectedTableId || duplicatingDetail) return;
    setDuplicatingDetail(true);
    try {
      await apiData.duplicateTableRecord(selectedTableId, record.id);
      toneToast.success(td("tables.ext.rowDuplicatedToast"));
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.recordCreateFailed").message);
    } finally {
      setDuplicatingDetail(false);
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
      const msg = formatHumanError(err, t, "tables.loadFailed").message;
      setError(msg);
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setDeletingDetail(false);
    }
  }

  async function handleBulkDuplicateSelected() {
    if (!selectedTableId || selectedRowIds.size === 0) return;
    try {
      const ids = Array.from(selectedRowIds);
      const res = await apiData.bulkTableRecords(selectedTableId, {
        action: "duplicate",
        record_ids: ids,
      });
      if (res.batch_id) {
        setLastCommittedBatch({ batchId: res.batch_id, count: res.affected || ids.length });
      }
      setSelectedRowIds(new Set());
      toneToast.success(
        td("tables.ext.bulkDuplicatedToast", { count: res.affected || ids.length }),
      );
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.loadFailed").message);
    }
  }

  async function handleBulkDeleteSelected() {
    if (!selectedTableId || selectedRowIds.size === 0 || bulkDeleting) return;
    setBulkDeleting(true);
    setError(null);
    const ids = Array.from(selectedRowIds);
    try {
      const res = await apiData.bulkTableRecords(selectedTableId, {
        action: "delete",
        record_ids: ids,
      });
      if (res.batch_id) {
        setLastCommittedBatch({ batchId: res.batch_id, count: res.deleted || ids.length });
      }
      const idSet = new Set(ids);
      setRecords((prev) => prev.filter((r) => !idSet.has(r.id)));
      setTotalRecords((n) => Math.max(0, n - ids.length));
      setSelectedRowIds(new Set());
      setBulkDeleteOpen(false);
      toneToast.success(td("tables.ext.bulkDeletedToast", { count: res.deleted || ids.length }));
    } catch (err) {
      const msg = formatHumanError(err, t, "tables.loadFailed").message;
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
    const selectedRecords = displayRecords.filter((r) => selectedRowIds.has(r.id));
    if (selectedRecords.length === 0) return;
    const csv = buildCsvFromRecords(visibleFields, selectedRecords);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    triggerUrlDownload(url, `${tableDetail?.slug || "table"}-selected.csv`);
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // --- AI Diff Commit / Discard / Undo ---
  async function handleCommitSelectedDiffs(
    acceptedRowKeys: ReadonlySet<string>,
    cellOverrides?: ReadonlyMap<string, Record<string, unknown>>,
  ) {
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
        .map(({ item, key }) => {
          const baseData = item.after_data ?? item.after ?? item.data ?? {};
          const overrides = cellOverrides?.get(key);
          return sanitizeBatchOperationForServer({
            record_id: item.record_id,
            expected_data_version: item.data_version,
            data: overrides ? { ...baseData, ...overrides } : baseData,
            cell_sources: item.cell_sources,
          });
        });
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
      const msg = formatHumanError(err, t, "tables.diffCommitFailed").message;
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
      const msg = formatHumanError(err, t, "tables.undoFailed").message;
      setError(msg);
      setDiffError(msg);
      toneToast.error(msg);
      return false;
    } finally {
      setUndoingBatch(false);
    }
  }

  const handleAskAiAboutTable = useCallback(() => {
    if (!onNavigateUri || !selectedTableId) return;
    const uri = buildFdbUri({
      spaceSlug: selectedSpaceSlug,
      kind: "table",
      target: selectedTableId,
    });
    const prompt = td("tables.ext.askAiTablePrompt", {
      uri,
      name: tableDetail?.name || t("tables.title"),
    });
    onNavigateUri(
      `fdb://${encodeURIComponent(selectedSpaceSlug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
    );
  }, [onNavigateUri, selectedSpaceSlug, selectedTableId, t, tableDetail?.name, td]);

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
              id: "rename-table-menu",
              label: td("tables.ext.renameTable"),
              icon: (
                <Pencil
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => {
                setRenameTableDraft(tableDetail?.name ?? "");
                setRenameTableOpen(true);
              },
            },
            ...(onNavigateUri
              ? [
                  {
                    id: "ask-ai-table",
                    label: td("tables.ext.askAiTableBtn"),
                    icon: (
                      <Cpu
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    ),
                    onSelect: handleAskAiAboutTable,
                  },
                ]
              : []),
            {
              id: "save-view-menu",
              label: td("tables.ext.saveViewAs"),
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
            { type: "separator" },
            {
              id: "import-data",
              label: td("tables.ext.importData"),
              icon: (
                <Upload
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              ),
              onSelect: () => setImportWizardOpen(true),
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
    [
      handleAskAiAboutTable,
      handleInstallSampleKit,
      onNavigateUri,
      samples,
      selectedTableId,
      t,
      tableDetail?.name,
      tableDetail?.slug,
      td,
    ],
  );

  const anomalyMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        id: "anom-all",
        label: t("tables.anomalyFilter.all"),
        onSelect: () => setViewConfig((prev) => ({ ...prev, anomaly_filter: "all" })),
      },
      {
        id: "anom-any",
        label: t("tables.anomalyFilter.anomalies", { count: recordAnomalyStats.anomalyRows }),
        onSelect: () => setViewConfig((prev) => ({ ...prev, anomaly_filter: "anomalies" })),
      },
      {
        id: "anom-critical",
        label: t("tables.anomalyFilter.critical", { count: recordAnomalyStats.criticalRows }),
        onSelect: () => setViewConfig((prev) => ({ ...prev, anomaly_filter: "critical" })),
      },
      {
        id: "anom-warning",
        label: t("tables.anomalyFilter.warning", { count: recordAnomalyStats.warningRows }),
        onSelect: () => setViewConfig((prev) => ({ ...prev, anomaly_filter: "warning" })),
      },
    ],
    [
      recordAnomalyStats.anomalyRows,
      recordAnomalyStats.criticalRows,
      recordAnomalyStats.warningRows,
      t,
    ],
  );

  return (
    <div className="min-w-0 max-w-full space-y-3">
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
          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            {spaceOptions.length > 1 && (
              <div className="w-28 max-w-full sm:w-36 lg:hidden">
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

            {selectedTableId && (
              <>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => setAiExtractOpen(true)}
                  aria-label={td("tables.ext.aiExtractBtn")}
                  className="tone-touch-target shrink-0"
                >
                  <Cpu className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  <span className="hidden sm:inline">{td("tables.ext.aiExtractBtn")}</span>
                </ToneButton>

                {/* Primary CTA ONLY when real staged AI batch awaits review (no misleading red anomaly count!) */}
                <ToneButton
                  variant={stagedBatch ? "primary" : "secondary"}
                  size="sm"
                  aria-pressed={diffSheetOpen}
                  aria-label={t("tables.aiDiffBtn")}
                  onClick={() => setDiffSheetOpen((prev) => !prev)}
                  className="tone-touch-target shrink-0"
                >
                  <GitCompareArrows
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="hidden sm:inline">{t("tables.aiDiffBtn")}</span>
                  {stagedBatch && stagedBatchCount > 0 && (
                    <span className="tone-tabular">({stagedBatchCount})</span>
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
                      className="tone-touch-target shrink-0"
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
                    className="tone-touch-target shrink-0"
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
          </div>
        }
      />

      {tables.length > 1 && (
        <div className="min-w-0 max-w-full border-b border-[var(--tone-border)] pb-1.5">
          <ToneTabs
            size="sm"
            aria-label={t("tables.title")}
            value={selectedTableId}
            onChange={handleSelectTableTab}
            locale={toneLocale}
            items={tableTabItems}
            rootClassName="min-w-0 max-w-full"
          />
        </div>
      )}

      {/* One-Click Batch Undo Banner */}
      {lastCommittedBatch && (
        <ToneAlert
          tone="success"
          title={toneLocale === "zh" ? "批量写入已提交" : "Batch changes applied"}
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
          title={toneLocale === "zh" ? "数据表操作失败" : "Table operation failed"}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              onClick={() =>
                selectedTableId
                  ? loadSelectedTableData(selectedTableId)
                  : loadTablesForSpace(selectedSpaceSlug)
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
            illustration={<TablesMatrixIllustration size="md" animated />}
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
        <div className="space-y-2.5">
          {/* First-Class View Tab Bar (Airtable / Feishu style) */}
          <TableViewBar
            savedViews={savedViews}
            activeSavedViewId={activeSavedViewId}
            viewMode={viewMode}
            isDirty={isViewDirty}
            savingView={savingView}
            onSelectSavedView={(view) => applySavedView(view, selectedTableId)}
            onSelectBuiltInMode={(mode) => {
              setActiveSavedViewId(null);
              setViewMode(mode);
              setPage(1);
            }}
            onCreateView={handleCreateView}
            onSaveCurrentView={handleSaveCurrentView}
            onOpenSaveAsDialog={() => {
              setNewViewName("");
              setSaveViewOpen(true);
            }}
            onRenameView={handleRenameView}
            onDuplicateView={handleDuplicateView}
            onDeleteView={(view) => setPendingDeleteView(view)}
          />

          {/* Minimal Action Strip (<= 5 visual anchors, hidden in Form mode) */}
          {viewMode !== "form" && (
            <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
                <FilterBuilderPopover
                  fields={fields}
                  filters={viewConfig.filters}
                  conjunction={viewConfig.filter_conjunction}
                  onChangeFilters={(next: TableFilterRule[]) => {
                    setViewConfig((prev) => ({ ...prev, filters: next }));
                    setPage(1);
                  }}
                  onChangeConjunction={(next) => {
                    setViewConfig((prev) => ({ ...prev, filter_conjunction: next }));
                    setPage(1);
                  }}
                />

                <SortBuilderPopover
                  fields={fields}
                  sorts={viewConfig.sorts}
                  onChangeSorts={(next: TableSortRule[]) => {
                    setViewConfig((prev) => ({ ...prev, sorts: next }));
                    setPage(1);
                  }}
                />

                {viewMode === "grid" && (
                  <>
                    <FieldsVisibilityPopover
                      orderedFields={orderedFields}
                      hiddenFields={viewConfig.hidden_fields}
                      freezePrimary={viewConfig.freeze_primary}
                      onChangeHiddenFields={(next) =>
                        setViewConfig((prev) => ({ ...prev, hidden_fields: next }))
                      }
                      onMoveField={handleMoveField}
                      onChangeFreezePrimary={(next) =>
                        setViewConfig((prev) => ({ ...prev, freeze_primary: next }))
                      }
                    />
                    <DensityPopover
                      density={viewConfig.row_density}
                      onChangeDensity={(next: TableRowDensity) =>
                        setViewConfig((prev) => ({ ...prev, row_density: next }))
                      }
                    />
                  </>
                )}

                {viewMode === "kanban" && (
                  <>
                    {kanbanGroupFieldOptions.length > 1 && (
                      <div className="w-36">
                        <ToneSelect
                          size="sm"
                          locale={toneLocale}
                          value={viewConfig.kanban.group_field ?? "__auto__"}
                          options={kanbanGroupFieldOptions}
                          aria-label={td("tables.ext.kanbanGroupBy")}
                          onValueChange={(val) =>
                            setViewConfig((prev) => ({
                              ...prev,
                              kanban: {
                                ...prev.kanban,
                                group_field: val === "__auto__" ? undefined : val,
                              },
                            }))
                          }
                        />
                      </div>
                    )}
                    <KanbanConfigPopover
                      fields={fields}
                      kanbanConfig={viewConfig.kanban}
                      activeGroupFieldKey={viewConfig.kanban.group_field}
                      onChangeKanbanConfig={(patch: Partial<KanbanViewConfig>) =>
                        setViewConfig((prev) => ({
                          ...prev,
                          kanban: { ...prev.kanban, ...patch },
                        }))
                      }
                    />
                  </>
                )}

                {/* Compact Anomaly Pill (only when anomalies exist or filter active) */}
                {(recordAnomalyStats.anomalyRows > 0 || viewConfig.anomaly_filter !== "all") && (
                  <ToneDropdownMenu
                    items={anomalyMenuItems}
                    locale={toneLocale}
                    align="start"
                    trigger={
                      <ToneButton
                        variant={viewConfig.anomaly_filter !== "all" ? "secondary" : "ghost"}
                        size="sm"
                        className={toneCn(
                          "h-8 gap-1.5 px-2.5 text-[length:var(--tone-text-xs)]",
                          recordAnomalyStats.criticalRows > 0
                            ? "text-[var(--tone-danger-ink)]"
                            : "text-[var(--tone-warning-ink)]",
                        )}
                      >
                        <AlertTriangle
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        <span className="tone-tabular">
                          {viewConfig.anomaly_filter === "all"
                            ? td("tables.ext.anomalyPill", {
                                count: recordAnomalyStats.anomalyRows,
                              })
                            : viewConfig.anomaly_filter === "critical"
                              ? t("tables.anomalyFilter.critical", {
                                  count: recordAnomalyStats.criticalRows,
                                })
                              : viewConfig.anomaly_filter === "warning"
                                ? t("tables.anomalyFilter.warning", {
                                    count: recordAnomalyStats.warningRows,
                                  })
                                : t("tables.anomalyFilter.anomalies", {
                                    count: recordAnomalyStats.anomalyRows,
                                  })}
                        </span>
                      </ToneButton>
                    }
                  />
                )}
              </div>

              <div className="flex w-full min-w-0 items-center gap-2 sm:w-auto">
                <div className="min-w-0 flex-1 sm:w-48 sm:flex-none">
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
                      onChange={(e) => {
                        setRowSearch(e.target.value);
                        setPage(1);
                      }}
                      placeholder={td("tables.ext.searchPlaceholder")}
                      aria-label={t("tables.searchRows")}
                    />
                    {rowSearch && (
                      <ToneInputGroupAddon align="inline-end" className="bg-transparent px-1">
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => {
                            setRowSearch("");
                            setPage(1);
                          }}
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

                <ToneButton
                  variant={stagedBatch ? "secondary" : "primary"}
                  size="sm"
                  onClick={() => void handleQuickAddRow()}
                  className="shrink-0"
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.newRow")}
                </ToneButton>
              </div>
            </div>
          )}

          {loadingData ? (
            <div className="space-y-3 py-6">
              <ToneSkeleton className="h-8 w-full" />
              <ToneSkeleton variant="text" lines={6} />
            </div>
          ) : (
            <ToneTransitionPanel
              activeKey={viewMode}
              direction={viewMode === "grid" ? -1 : viewMode === "form" ? 1 : 0}
            >
              {viewMode === "grid" ? (
                <div
                  className={
                    selectedRowIds.size > 0
                      ? "min-w-0 max-w-full space-y-3 pb-16"
                      : "min-w-0 max-w-full space-y-3"
                  }
                >
                  <ToneCard radius="lg" className="min-w-0 max-w-full overflow-hidden">
                    <TablesGrid
                      fields={visibleFields}
                      records={displayRecords}
                      hasSearchQuery={Boolean(debouncedSearch)}
                      hasActiveFilters={serverQueryFilters.length > 0}
                      resetScrollKey={`${selectedTableId}:${page}:${viewConfig.anomaly_filter}:${debouncedSearch}:${filterKey}`}
                      anomalyFilter={viewConfig.anomaly_filter}
                      sortState={primarySortState}
                      selectedRowIds={selectedRowIds}
                      savingCellKey={savingCellKey}
                      rowDensity={viewConfig.row_density}
                      freezePrimary={viewConfig.freeze_primary}
                      columnWidths={viewConfig.column_widths}
                      summaries={viewConfig.summaries}
                      serverColumnSummaries={serverColumnSummaries}
                      totalRecords={totalRecords}
                      onChangeSort={(next) => {
                        setViewConfig((prev) => ({
                          ...prev,
                          sorts: next ? [{ field: next.fieldKey, dir: next.dir }] : [],
                        }));
                        setPage(1);
                      }}
                      onChangeColumnWidth={handleChangeColumnWidth}
                      onChangeColumnSummary={handleChangeColumnSummary}
                      onHideField={(fieldKey) =>
                        setViewConfig((prev) => ({
                          ...prev,
                          hidden_fields: Array.from(new Set([...prev.hidden_fields, fieldKey])),
                        }))
                      }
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
                          checked ? new Set(displayRecords.map((r) => r.id)) : new Set(),
                        )
                      }
                      onCommitCell={commitInlineCell}
                      onCommitMultiSelect={commitInlineMultiSelect}
                      onPasteMatrix={handlePasteMatrix}
                      onClearRange={handleClearRange}
                      onToggleCheckbox={handleToggleCheckbox}
                      onOpenRecordDetail={(rec) => {
                        setDetailError(null);
                        setDetailRecordId(rec.id);
                      }}
                      onDuplicateRecord={(rec) => void handleDuplicateRecord(rec)}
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
                      onQuickCreateField={handleCreateField}
                      onOpenAdvancedAddField={() => {
                        setEditingField(null);
                        setFieldModalErr(null);
                        setFieldModalOpen(true);
                      }}
                      onResetAnomalyFilter={() =>
                        setViewConfig((prev) => ({ ...prev, anomaly_filter: "all" }))
                      }
                      onClearSearch={() => {
                        setRowSearch("");
                        setDebouncedSearch("");
                      }}
                      onClearFilters={() => {
                        setViewConfig((prev) => ({ ...prev, filters: [] }));
                        setPage(1);
                      }}
                      onQuickAddRow={() => handleQuickAddRow()}
                    />
                  </ToneCard>

                  {(totalRecords > TABLE_PAGE_SIZE ||
                    Boolean(debouncedSearch) ||
                    serverQueryFilters.length > 0 ||
                    viewConfig.anomaly_filter !== "all") && (
                    <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                      <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {viewConfig.anomaly_filter !== "all"
                          ? td("tables.ext.filteredRange", {
                              visible: displayRecords.length,
                              pageCount: records.length,
                              total: totalRecords,
                            })
                          : td("tables.ext.pageRange", {
                              start:
                                totalRecords === 0
                                  ? 0
                                  : Math.min(totalRecords, effectiveOffset + 1),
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
                <Suspense
                  fallback={
                    <div className="space-y-3 py-6">
                      <ToneSkeleton className="h-48 w-full" />
                    </div>
                  }
                >
                  <TablesKanban
                    fields={orderedFields}
                    records={displayRecords}
                    totalRecords={totalRecords}
                    maxLimit={500}
                    hasActiveFilters={
                      Boolean(debouncedSearch) ||
                      serverQueryFilters.length > 0 ||
                      viewConfig.anomaly_filter !== "all"
                    }
                    preferredGroupFieldKey={viewConfig.kanban.group_field}
                    kanbanConfig={viewConfig.kanban}
                    onChangeKanbanConfig={(patch) =>
                      setViewConfig((prev) => ({
                        ...prev,
                        kanban: { ...prev.kanban, ...patch },
                      }))
                    }
                    onMoveCard={async (rec, groupField, nextLaneValue, nextLaneLabel) => {
                      const ok = await commitInlineCell(rec, groupField, nextLaneValue, {
                        silentToast: true,
                      });
                      if (!ok) return false;
                      if (nextLaneLabel) {
                        toneToast.success(td("tables.ext.cardMovedToast", { lane: nextLaneLabel }));
                      } else {
                        toneToast.success(t("tables.cellSavedToast"));
                      }
                      return true;
                    }}
                    onAddCardInLane={async (groupField, laneValue, titleField, titleText) => {
                      const preset: Record<string, unknown> = { [groupField.field_key]: laneValue };
                      if (titleField && titleText?.trim()) {
                        preset[titleField.field_key] = titleText.trim();
                      }
                      await handleQuickAddRow(preset);
                    }}
                    onOpenRecordDetail={(rec) => {
                      setDetailError(null);
                      setDetailRecordId(rec.id);
                    }}
                    onDuplicateRecord={(rec) => void handleDuplicateRecord(rec)}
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
                      setDebouncedSearch("");
                      setViewConfig((prev) => ({
                        ...prev,
                        filters: [],
                        anomaly_filter: "all",
                      }));
                    }}
                    onQuickAddRow={() => void handleQuickAddRow()}
                  />
                </Suspense>
              ) : (
                <Suspense
                  fallback={
                    <div className="space-y-3 py-6">
                      <ToneSkeleton className="h-48 w-full" />
                    </div>
                  }
                >
                  <TablesFormView
                    spaceSlug={selectedSpaceSlug}
                    tableId={selectedTableId}
                    tableName={tableDetail?.name || t("tables.title")}
                    tableDescription={tableDetail?.description}
                    fields={orderedFields}
                    activeView={activeSavedView}
                    onSubmitted={() => {
                      loadSelectedTableData(selectedTableId, { recordsOnly: true });
                    }}
                    onOpenRecord={(rec) => {
                      setViewMode("grid");
                      setDetailRecordId(rec.id);
                    }}
                    onSaveFormConfig={handleSaveFormConfig}
                  />
                </Suspense>
              )}
            </ToneTransitionPanel>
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
            <ToneButton
              variant="secondary"
              size="xs"
              onClick={() => void handleBulkDuplicateSelected()}
            >
              <Copy className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {td("tables.ext.bulkDuplicate")}
            </ToneButton>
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

      {/* Lazy-Loaded AI Extract Sheet */}
      {aiExtractOpen && selectedTableId && (
        <Suspense fallback={null}>
          <TablesAiExtractSheet
            open={aiExtractOpen}
            spaceSlug={selectedSpaceSlug}
            tableId={selectedTableId}
            tableName={tableDetail?.name || t("tables.title")}
            fields={orderedFields}
            onClose={() => setAiExtractOpen(false)}
            onProposalCreated={(proposal: TableAiExtractResponse) => {
              setPendingBatches((prev) => [
                proposal,
                ...prev.filter((b) => b.batch_id !== proposal.batch_id),
              ]);
              setSelectedBatchId(proposal.batch_id);
              setAiExtractOpen(false);
              setExceptionOnly(false);
              setDiffSheetOpen(true);
            }}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded AI Diff & Revisions Sheet */}
      {diffSheetOpen && selectedTableId && (
        <Suspense fallback={null}>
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
            onOpenAiExtract={() => {
              setDiffSheetOpen(false);
              setAiExtractOpen(true);
            }}
            onDiscardBatch={() => void handleDiscardStagedBatch()}
            onCommitSelected={handleCommitSelectedDiffs}
            onUndoBatch={handleUndoBatch}
            onOpenSourceInspector={openSourceInspector}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded Record Detail Side-Drawer */}
      {detailRecord && selectedTableId && (
        <Suspense fallback={null}>
          <TablesRecordDrawer
            open={Boolean(detailRecord)}
            tableId={selectedTableId}
            spaceSlug={selectedSpaceSlug}
            tableName={tableDetail?.name || t("tables.title")}
            record={detailRecord}
            fields={orderedFields}
            saving={savingDetail}
            deleting={deletingDetail}
            duplicating={duplicatingDetail}
            error={detailError}
            hasPrev={detailRecordIdx > 0}
            hasNext={detailRecordIdx >= 0 && detailRecordIdx < displayRecords.length - 1}
            onPrevRecord={() => {
              if (detailRecordIdx > 0) {
                setDetailRecordId(displayRecords[detailRecordIdx - 1]!.id);
              }
            }}
            onNextRecord={() => {
              if (detailRecordIdx >= 0 && detailRecordIdx < displayRecords.length - 1) {
                setDetailRecordId(displayRecords[detailRecordIdx + 1]!.id);
              }
            }}
            onDismissError={() => setDetailError(null)}
            onClose={() => {
              setDetailRecordId(null);
              setDetailError(null);
              if (initialRecordId) setDismissedRecordId(initialRecordId);
            }}
            onSavePatch={handleSaveRecordPatch}
            onDeleteRecord={(rec) => setPendingDeleteRecord(rec)}
            onDuplicateRecord={(rec) => void handleDuplicateRecord(rec)}
            onUndoBatch={handleUndoBatch}
            onNavigateUri={onNavigateUri}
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
              shellPluginRegistry.openResourceDrawer({
                spaceSlug: selectedSpaceSlug,
                uri,
                title: `${tableDetail?.name || t("tables.title")} #${rec.auto_number}`,
                currentUserId,
                onNavigateUri,
              });
            }}
            onOpenSourceInspector={openSourceInspector}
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

      {/* Lazy-Loaded Create / Edit Field Dialog */}
      {fieldModalOpen && (
        <Suspense fallback={null}>
          <TableFieldModal
            open={fieldModalOpen}
            tableId={selectedTableId}
            fields={orderedFields}
            tables={tables}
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
        </Suspense>
      )}

      {/* Lazy-Loaded Delete Field Impact Confirmation */}
      {pendingDeleteField && (
        <Suspense fallback={null}>
          <DeleteFieldImpactModal
            open={pendingDeleteField !== null}
            tableId={selectedTableId}
            field={pendingDeleteField}
            deleting={deletingField}
            onClose={() => setPendingDeleteField(null)}
            onConfirmDelete={handleConfirmDeleteField}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded 2-Step CSV/XLSX Import Wizard */}
      {importWizardOpen && selectedTableId && (
        <Suspense fallback={null}>
          <TableImportWizardModal
            open={importWizardOpen}
            tableId={selectedTableId}
            tableName={tableDetail?.name}
            fields={orderedFields}
            onClose={() => setImportWizardOpen(false)}
            onImported={(res) => {
              if (res.batchId) {
                setLastCommittedBatch({
                  batchId: res.batchId,
                  count: res.inserted + res.updated,
                });
              }
              loadSelectedTableData(selectedTableId);
            }}
            onUndoBatch={handleUndoBatch}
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
          {createTableErr && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "创建业务表失败" : "Failed to create table"}
              dismissible
              onDismiss={() => setCreateTableErr(null)}
            >
              {createTableErr}
            </ToneAlert>
          )}
          <div className="space-y-3">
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
            <ToneL2Disclosure
              label={t("l2.advancedIdentifier")}
              count={newTableSlug.trim() ? 1 : undefined}
              open={Boolean(createTableErr && newTableSlug.trim()) || undefined}
              locale={toneLocale}
            >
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
            </ToneL2Disclosure>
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

      {/* Rename Table Dialog */}
      <ToneDialog
        open={renameTableOpen}
        onClose={() => {
          if (!renamingTable) setRenameTableOpen(false);
        }}
        closeDisabled={renamingTable}
        title={td("tables.ext.renameTable")}
        maxWidth="sm"
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={renamingTable}
              onClick={() => setRenameTableOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={renamingTable}
              disabled={!renameTableDraft.trim()}
              onClick={() => void handleRenameTable()}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-1.5">
          <ToneLabel htmlFor="rename-table-input" required>
            {t("tables.tableName")}
          </ToneLabel>
          <ToneInput
            id="rename-table-input"
            autoFocus
            value={renameTableDraft}
            onCompositionStart={() => {
              imeComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              imeComposingRef.current = false;
              imeLastEndAtRef.current = Date.now();
            }}
            onChange={(e) => setRenameTableDraft(e.target.value)}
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
                void handleRenameTable();
              }
            }}
          />
        </div>
      </ToneDialog>

      {/* Save As Custom View Dialog */}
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
              onClick={() => void handleSaveAsNewView()}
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
            autoFocus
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
                void handleSaveAsNewView();
              }
            }}
            placeholder={td("tables.ext.viewNamePlaceholder")}
          />
        </div>
      </ToneDialog>

      {/* Delete View Confirm */}
      <ToneConfirmDialog
        open={pendingDeleteView !== null}
        onClose={() => {
          if (!deletingView) setPendingDeleteView(null);
        }}
        onConfirm={() => void handleConfirmDeleteView()}
        title={td("tables.ext.deleteView")}
        message={
          pendingDeleteView
            ? td("tables.ext.deleteViewConfirm", { name: pendingDeleteView.name })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingView}
        locale={toneLocale}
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
