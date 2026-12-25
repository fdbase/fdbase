import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { apiData, type TableColumnSummary, useDataT } from "@/lib/api-data";
import { getTodayDateKey, parseDateKey } from "@/lib/calendar-grid";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import {
  applyFieldVisibilityAndOrder,
  areTableFieldsEquivalent,
  countRecordAnomalies,
  createDefaultViewConfig,
  filterRecordsForReview,
  isViewConfigDirty,
  parseStableFilterKey,
  parseStableSortKey,
  toServerQueryFilters,
  type NormalizedTableViewConfig,
} from "@/lib/tables-ux";
import type { CellSource, TableField, TableRecord, TableSummary, TableView } from "@/types";

import { buildEffectiveQueryFiltersForView } from "./tables/table-calendar-utils";
import {
  TABLE_PAGE_SIZE,
  type CommittedBatchInfo,
  type TablesViewProps,
} from "./tables/table-diff-utils";
import { normalizeCellSource } from "./tables/table-format";
import { TablesCrudDialogs } from "./tables/TablesCrudDialogs";
import type { StagedBatchWithMeta } from "./tables/TablesDiffSheet";
import type { TableSortState } from "./tables/TablesGrid";
import { TablesLazyOverlays } from "./tables/TablesLazyOverlays";
import { TablesTopHeaderAndBanners } from "./tables/TablesTopHeaderAndBanners";
import { TablesWorkspaceBody } from "./tables/TablesWorkspaceBody";
import type { ActiveTableViewMode } from "./tables/TableViewBar";
import { useTableAiDiffBatches } from "./tables/useTableAiDiffBatches";
import { useTableRecordsAndBatches } from "./tables/useTableRecordsAndBatches";
import { useTableSchemaMutations } from "./tables/useTableSchemaMutations";
import { useTablesSpaceAndViews } from "./tables/useTablesSpaceAndViews";

export type { TablesViewProps } from "./tables/table-diff-utils";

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
  const { locale, t } = useI18n();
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
  const [totalRecords, setTotalRecords] = useState(0);
  const [serverColumnSummaries, setServerColumnSummaries] = useState<
    Record<string, TableColumnSummary> | undefined
  >(undefined);

  const [viewMode, setViewMode] = useState<ActiveTableViewMode>("grid");
  const [viewConfig, setViewConfig] = useState<NormalizedTableViewConfig>(() =>
    createDefaultViewConfig(),
  );
  const [calendarCursor, setCalendarCursor] = useState<{ year: number; month: number }>(() => {
    const parsed = parseDateKey(getTodayDateKey())!;
    return { year: parsed.year, month: parsed.month };
  });

  const [rowSearch, setRowSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(rowSearch.trim());
    }, 220);
    return () => window.clearTimeout(timer);
  }, [rowSearch]);

  const [page, setPage] = useState(1);
  const [loadedTableKey, setLoadedTableKey] = useState<string | null>(null);
  const [schemaRefreshTick, setSchemaRefreshTick] = useState(0);
  const [tableRefreshTick, setTableRefreshTick] = useState(0);
  const [schemaReadyTableId, setSchemaReadyTableId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(() => new Set());
  const [pendingBatches, setPendingBatches] = useState<StagedBatchWithMeta[]>([]);
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [lastCommittedBatch, setLastCommittedBatch] = useState<CommittedBatchInfo | null>(null);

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
  const effectiveQueryFilters = useMemo(
    () =>
      buildEffectiveQueryFiltersForView({
        viewMode,
        fields: orderedFields,
        calendarConfig: viewConfig.calendar,
        calendarYear: calendarCursor.year,
        calendarMonth: calendarCursor.month,
        locale,
        userFilters: serverQueryFilters,
        conjunction: viewConfig.filter_conjunction,
      }),
    [
      calendarCursor.month,
      calendarCursor.year,
      locale,
      orderedFields,
      serverQueryFilters,
      viewConfig.calendar,
      viewConfig.filter_conjunction,
      viewMode,
    ],
  );
  const serverQuerySorts = useMemo(
    () => viewConfig.sorts.map((s) => ({ field: s.field, dir: s.dir, desc: s.dir === "desc" })),
    [viewConfig.sorts],
  );

  const filterKey = useMemo(
    () =>
      JSON.stringify({
        c: effectiveQueryFilters.conjunction,
        f: effectiveQueryFilters.filters,
      }),
    [effectiveQueryFilters.conjunction, effectiveQueryFilters.filters],
  );
  const sortKey = useMemo(() => JSON.stringify(serverQuerySorts), [serverQuerySorts]);

  const effectiveLimit = viewMode === "kanban" || viewMode === "calendar" ? 500 : TABLE_PAGE_SIZE;
  const effectiveOffset =
    viewMode === "kanban" || viewMode === "calendar" ? 0 : (page - 1) * TABLE_PAGE_SIZE;
  const tableLoadKey = `${selectedTableId}\0${effectiveLimit}\0${effectiveOffset}\0${debouncedSearch}\0${filterKey}\0${sortKey}\0${tableRefreshTick}`;
  const loadingData = Boolean(selectedTableId) && loadedTableKey !== tableLoadKey;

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

  const ai = useTableAiDiffBatches({
    selectedSpaceSlug,
    selectedTableId,
    tableDetail,
    initialRecordId,
    fields,
    fieldMap,
    records,
    displayRecords,
    pendingBatches,
    setPendingBatches,
    selectedBatchId,
    setSelectedBatchId,
    lastCommittedBatch,
    setLastCommittedBatch,
    setError,
    loadSelectedTableData,
    onNavigateUri,
    locale,
    t,
    td,
  });

  const sv = useTablesSpaceAndViews({
    selectedSpaceSlug,
    initialTargetId,
    onSampleInstalled,
    tables,
    setTables,
    selectedTableId,
    setSelectedTableId,
    selectedTableIdRef,
    savedViews,
    setSavedViews,
    activeSavedViewId,
    setActiveSavedViewId,
    activeSavedView,
    viewMode,
    setViewMode,
    viewConfig,
    setViewConfig,
    setPage,
    setRowSearch,
    setDebouncedSearch,
    setServerColumnSummaries,
    setSelectedRowIds,
    setPendingBatches,
    setSelectedBatchId,
    setLastCommittedBatch,
    setError,
    onResetSelectionOverlays: ai.resetSelectionOverlays,
    t,
    tRef,
    td,
  });

  const sm = useTableSchemaMutations({
    selectedSpaceSlug,
    selectedTableId,
    setTables,
    setTableDetail,
    fields,
    setFields,
    orderedFields,
    setViewConfig,
    setError,
    loadTablesForSpace: sv.loadTablesForSpace,
    loadSelectedTableData,
    t,
    td,
  });

  const rc = useTableRecordsAndBatches({
    selectedTableId,
    tableDetail,
    fields,
    visibleFields,
    records,
    setRecords,
    displayRecords,
    setDeepLinkedRecord: ai.setDeepLinkedRecord,
    setDetailRecordId: ai.setDetailRecordId,
    setDetailError: ai.setDetailError,
    setTotalRecords,
    selectedRowIds,
    setSelectedRowIds,
    setLastCommittedBatch,
    recordVersionsRef,
    setError,
    loadSelectedTableData,
    t,
    td,
  });

  const { applySavedView } = sv;
  const { diffSheetOpen } = ai;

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

  return (
    <div className="min-w-0 max-w-full space-y-3">
      <TablesTopHeaderAndBanners
        spaces={spaces}
        selectedSpaceSlug={selectedSpaceSlug}
        tables={tables}
        selectedTableId={selectedTableId}
        tableDetail={tableDetail}
        totalRecords={totalRecords}
        loadingData={loadingData}
        lastCommittedBatch={lastCommittedBatch}
        error={error}
        hasNavigateUri={Boolean(onNavigateUri)}
        sv={sv}
        sm={sm}
        ai={ai}
        onSelectSpace={onSelectSpace}
        onRefreshTable={() => loadSelectedTableData(selectedTableId)}
        onDismissCommittedBatch={() => setLastCommittedBatch(null)}
        onDismissError={() => setError(null)}
      />

      {!sv.loadingTables && tables.length > 0 && (
        <TablesWorkspaceBody
          selectedSpaceSlug={selectedSpaceSlug}
          selectedTableId={selectedTableId}
          tableDetail={tableDetail}
          fields={fields}
          orderedFields={orderedFields}
          visibleFields={visibleFields}
          savedViews={savedViews}
          activeSavedViewId={activeSavedViewId}
          setActiveSavedViewId={setActiveSavedViewId}
          activeSavedView={activeSavedView}
          isViewDirty={isViewDirty}
          viewMode={viewMode}
          setViewMode={setViewMode}
          viewConfig={viewConfig}
          setViewConfig={setViewConfig}
          primarySortState={primarySortState}
          records={records}
          displayRecords={displayRecords}
          totalRecords={totalRecords}
          page={page}
          setPage={setPage}
          effectiveOffset={effectiveOffset}
          rowSearch={rowSearch}
          setRowSearch={setRowSearch}
          debouncedSearch={debouncedSearch}
          setDebouncedSearch={setDebouncedSearch}
          hasActiveServerFilters={serverQueryFilters.length > 0}
          filterKey={filterKey}
          loadingData={loadingData}
          calendarCursor={calendarCursor}
          onChangeCalendarMonth={(year, month) => setCalendarCursor({ year, month })}
          recordAnomalyStats={recordAnomalyStats}
          selectedRowIds={selectedRowIds}
          setSelectedRowIds={setSelectedRowIds}
          serverColumnSummaries={serverColumnSummaries}
          sv={sv}
          sm={sm}
          rc={rc}
          ai={ai}
          onFormSubmitted={() => loadSelectedTableData(selectedTableId, { recordsOnly: true })}
        />
      )}

      <TablesLazyOverlays
        selectedSpaceSlug={selectedSpaceSlug}
        selectedTableId={selectedTableId}
        currentUserId={currentUserId}
        initialRecordId={initialRecordId}
        tables={tables}
        tableDetail={tableDetail}
        orderedFields={orderedFields}
        fieldMap={fieldMap}
        displayRecords={displayRecords}
        pendingBatches={pendingBatches}
        setPendingBatches={setPendingBatches}
        setSelectedBatchId={setSelectedBatchId}
        lastCommittedBatch={lastCommittedBatch}
        setLastCommittedBatch={setLastCommittedBatch}
        loadSelectedTableData={loadSelectedTableData}
        onOpenSourceFile={onOpenSourceFile}
        onNavigateUri={onNavigateUri}
        ai={ai}
        rc={rc}
        sm={sm}
      />

      <TablesCrudDialogs
        sm={sm}
        sv={sv}
        rc={rc}
        selectedCount={selectedRowIds.size}
        tableDetail={tableDetail}
      />
    </div>
  );
}
