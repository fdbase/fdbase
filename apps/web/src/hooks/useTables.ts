import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  getTable,
  getTableRecord,
  listSpaceMembers,
  listTables,
  queryTableRecords,
} from '../api/endpoints';
import type {
  FieldId,
  SpaceId,
  SpaceMemberSummary,
  TableDetail,
  TableId,
  TableRecordView,
  TableSummary,
  TableViewConfig,
} from '../api/types';
import { useAppRealtime, useAppSession } from '../state/app-store';
import {
  EMPTY_UI_FILTER_GROUP,
  FIELD_TYPE_OPTIONS,
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  PAGE_SIZE,
  STARTER_PRESETS,
  buildRecordMarkdownProjection,
  countActiveFilterConditions,
  getFieldChoices,
  isImeEvent,
  parseChoicesInput,
  serializeServerFilterGroup,
  type StarterPreset,
  type StarterPresetKey,
  type UiFilterGroup,
} from './tables/tableContract';
import type {
  CanvasNotice,
  EditingCellState,
  RosterSearchState,
  RowViewMode,
  TableQueryState,
  TablesAsyncPhase,
  TablesExportPhase,
  TablesModalState,
  TablesPopoverState,
  UseTablesOptions,
} from './tables/tablesStateTypes';
import { useTableRecordMutations } from './tables/useTableRecordMutations';
import { useTableSchemaMutations } from './tables/useTableSchemaMutations';
import { useTableViews } from './tables/useTableViews';

export {
  EMPTY_UI_FILTER_GROUP,
  FIELD_TYPE_OPTIONS,
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  PAGE_SIZE,
  STARTER_PRESETS,
  buildRecordMarkdownProjection,
  getFieldChoices,
  isImeEvent,
  parseChoicesInput,
  type CanvasNotice,
  type EditingCellState,
  type RowViewMode,
  type StarterPreset,
  type StarterPresetKey,
  type TablesAsyncPhase,
  type TablesExportPhase,
  type TablesModalState,
  type TablesPopoverState,
  type UiFilterGroup,
  type UseTablesOptions,
};

const INITIAL_QUERY_STATE: TableQueryState = {
  queryInput: '',
  effectiveQuery: '',
  sortField: '',
  sortDir: 'asc',
  filterGroup: EMPTY_UI_FILTER_GROUP,
  pageOffset: 0,
};

export function useTables({
  spaces,
  selectedTableId,
  onSelectTable,
  initialRecordId = null,
  onConsumeInitialRecordId,
}: UseTablesOptions) {
  const { resyncEpoch } = useAppRealtime();
  const { user } = useAppSession();
  const defaultSpaceId = useMemo<SpaceId>(() => {
    const found = spaces.find((s) => s.is_default) ?? spaces[0];
    return found?.id ?? '';
  }, [spaces]);

  const [activeSpaceId, setActiveSpaceId] = useState<SpaceId>('');
  useEffect(() => {
    if (!activeSpaceId && defaultSpaceId) setActiveSpaceId(defaultSpaceId);
  }, [activeSpaceId, defaultSpaceId]);

  const effectiveSpaceId = activeSpaceId || defaultSpaceId;
  const effectiveSpaceIdRef = useRef<SpaceId>(effectiveSpaceId);
  effectiveSpaceIdRef.current = effectiveSpaceId;

  const [tables, setTables] = useState<TableSummary[]>([]);
  const [rosterPhase, setRosterPhase] = useState<TablesAsyncPhase>('idle');
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [rosterSearch, setRosterSearch] = useState<RosterSearchState>({
    mode: 'closed',
    input: '',
    effective: '',
  });
  const rosterSearchComposingRef = useRef(false);
  const rosterSearchInputRef = useRef<HTMLInputElement | null>(null);
  const [spaceMembers, setSpaceMembers] = useState<SpaceMemberSummary[]>([]);

  const [tableDetail, setTableDetail] = useState<TableDetail | null>(null);
  const [detailPhase, setDetailPhase] = useState<TablesAsyncPhase>('idle');
  const [records, setRecords] = useState<TableRecordView[]>([]);
  const [totalRecords, setTotalRecords] = useState(0);
  const [recordsPhase, setRecordsPhase] = useState<TablesAsyncPhase>('idle');
  const [canvasNotice, setCanvasNotice] = useState<CanvasNotice | null>(null);
  const [exportPhase, setExportPhase] = useState<TablesExportPhase>('idle');
  const [filterBarMode, setFilterBarMode] = useState<'closed' | 'open'>('closed');
  const [rowViewMode, setRowViewMode] = useState<RowViewMode>('peek');

  const [queryState, setQueryState] = useState<TableQueryState>(INITIAL_QUERY_STATE);
  const queryComposingRef = useRef(false);
  const [editingCell, setEditingCell] = useState<EditingCellState | null>(null);
  const cellComposingRef = useRef(false);
  const [columnWidths, setColumnWidths] = useState<Record<FieldId, number>>({});
  const [resizingFieldId, setResizingFieldId] = useState<FieldId | null>(null);
  const [popover, setPopover] = useState<TablesPopoverState>({ kind: 'none' });
  const [modal, setModal] = useState<TablesModalState>({ kind: 'none' });

  const refreshAbortRef = useRef<AbortController | null>(null);
  const recordsReqSeqRef = useRef(0);

  useEffect(() => () => {
    refreshAbortRef.current?.abort();
    refreshAbortRef.current = null;
  }, []);

  useEffect(() => {
    if (canvasNotice?.kind !== 'info') return;
    const timer = window.setTimeout(() => {
      setCanvasNotice((prev) => (prev?.kind === 'info' ? null : prev));
    }, 2800);
    return () => window.clearTimeout(timer);
  }, [canvasNotice]);

  const setCanvasError = useCallback((message: string | null) => {
    setCanvasNotice(message ? { kind: 'error', message } : null);
  }, []);

  const showCanvasInfo = useCallback((message: string) => {
    setCanvasNotice({ kind: 'info', message });
  }, []);

  const loadTablesList = useCallback(async (spaceId: SpaceId, signal?: AbortSignal) => {
    if (!spaceId) return;
    setRosterPhase('loading');
    setRosterError(null);
    try {
      const list = await listTables(spaceId, signal);
      if (!signal?.aborted) setTables(list);
    } catch (err) {
      if (!signal?.aborted) setRosterError(humanizeApiError(err));
    } finally {
      if (!signal?.aborted) setRosterPhase('idle');
    }
  }, []);

  useEffect(() => {
    if (!effectiveSpaceId) return;
    const controller = new AbortController();
    void loadTablesList(effectiveSpaceId, controller.signal);
    return () => controller.abort();
  }, [effectiveSpaceId, loadTablesList]);

  useEffect(() => {
    if (!effectiveSpaceId) {
      setSpaceMembers([]);
      return;
    }
    const controller = new AbortController();
    listSpaceMembers(effectiveSpaceId, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setSpaceMembers(Array.isArray(list) ? list : []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setSpaceMembers([]);
      });
    return () => controller.abort();
  }, [effectiveSpaceId]);

  const memberNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of spaceMembers) {
      map.set(m.user_id, m.display_name || m.email || m.user_id);
    }
    return map;
  }, [spaceMembers]);

  useEffect(() => {
    if (!selectedTableId && tables.length > 0) onSelectTable(tables[0].id);
  }, [onSelectTable, selectedTableId, tables]);

  useEffect(() => {
    if (rosterSearch.mode === 'open') {
      requestAnimationFrame(() => rosterSearchInputRef.current?.focus());
    } else {
      setRosterSearch((prev) =>
        prev.input || prev.effective ? { ...prev, input: '', effective: '' } : prev,
      );
    }
  }, [rosterSearch.mode]);

  const loadTableDetail = useCallback(
    async (tableId: TableId, signal?: AbortSignal) => {
      setDetailPhase('loading');
      setCanvasError(null);
      try {
        const detail = await getTable(tableId, signal);
        if (signal?.aborted) return;
        setTableDetail(detail);
        if (detail.table.space_id && detail.table.space_id !== effectiveSpaceIdRef.current) {
          setActiveSpaceId(detail.table.space_id);
        }
        const widthMap: Record<FieldId, number> = {};
        for (const f of detail.fields) widthMap[f.id] = f.width_px;
        setColumnWidths(widthMap);
      } catch (err) {
        if (!signal?.aborted) setCanvasError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) setDetailPhase('idle');
      }
    },
    [setCanvasError],
  );

  useEffect(() => {
    if (!selectedTableId) {
      setTableDetail(null);
      setRecords([]);
      setTotalRecords(0);
      setQueryState(INITIAL_QUERY_STATE);
      setFilterBarMode('closed');
      setModal((prev) => (prev.kind === 'detail_sheet' ? { kind: 'none' } : prev));
      return;
    }
    setQueryState(INITIAL_QUERY_STATE);
    setFilterBarMode('closed');
    setEditingCell(null);
    setPopover({ kind: 'none' });
    setModal((prev) => (prev.kind === 'detail_sheet' ? { kind: 'none' } : prev));
    const controller = new AbortController();
    void loadTableDetail(selectedTableId, controller.signal);
    return () => controller.abort();
  }, [loadTableDetail, selectedTableId]);

  const orderedFields = useMemo(
    () => (tableDetail ? [...tableDetail.fields].sort((a, b) => a.position - b.position) : []),
    [tableDetail],
  );

  const handleApplyViewState = useCallback(
    (patch: { filterGroup: UiFilterGroup; sortField: string; sortDir: 'asc' | 'desc' }) => {
      setQueryState((prev) => ({ ...prev, ...patch, pageOffset: 0 }));
      if (countActiveFilterConditions(patch.filterGroup) > 0) setFilterBarMode('open');
    },
    [],
  );

  const handleViewsPersisted = useCallback(
    (nextViews: TableViewConfig[]) => {
      setTableDetail((prev) =>
        prev
          ? { ...prev, table: { ...prev.table, views: nextViews, views_json: nextViews } }
          : prev,
      );
      showCanvasInfo('视图配置已保存');
    },
    [showCanvasInfo],
  );

  const views = useTableViews({
    tableId: selectedTableId,
    table: tableDetail?.table ?? null,
    fields: orderedFields,
    filterGroup: queryState.filterGroup,
    sortField: queryState.sortField,
    sortDir: queryState.sortDir,
    onApplyViewState: handleApplyViewState,
    onError: (msg) => setCanvasError(msg),
    onViewsPersisted: handleViewsPersisted,
  });

  const visibleFields = useMemo(() => {
    if (views.hiddenFields.length === 0) return orderedFields;
    const hiddenSet = new Set(views.hiddenFields);
    const filtered = orderedFields.filter((f) => !hiddenSet.has(f.key));
    return filtered.length > 0 ? filtered : orderedFields;
  }, [orderedFields, views.hiddenFields]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!queryComposingRef.current) {
        const trimmed = queryState.queryInput.trim();
        setQueryState((prev) =>
          prev.effectiveQuery === trimmed && prev.pageOffset === 0
            ? prev
            : { ...prev, effectiveQuery: trimmed, pageOffset: 0 },
        );
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [queryState.queryInput]);

  const serializedFilterGroup = useMemo(
    () => serializeServerFilterGroup(queryState.filterGroup, orderedFields),
    [orderedFields, queryState.filterGroup],
  );

  const loadRecords = useCallback(
    async (signal?: AbortSignal) => {
      if (!selectedTableId) return;
      const reqSeq = ++recordsReqSeqRef.current;
      setRecordsPhase('loading');
      setCanvasError(null);
      try {
        const res = await queryTableRecords(
          selectedTableId,
          {
            q: queryState.effectiveQuery || undefined,
            filter_group: serializedFilterGroup ?? undefined,
            sorts: queryState.sortField
              ? [{ field: queryState.sortField, dir: queryState.sortDir }]
              : undefined,
            sort_field: queryState.sortField || undefined,
            sort_dir: queryState.sortField ? queryState.sortDir : undefined,
            view_id: views.activeViewId ?? undefined,
            limit: PAGE_SIZE,
            offset: queryState.pageOffset,
          },
          signal,
        );
        if (signal?.aborted || reqSeq !== recordsReqSeqRef.current) return;
        setRecords(res.records);
        setTotalRecords(res.total);
      } catch (err) {
        if (!signal?.aborted && reqSeq === recordsReqSeqRef.current) {
          setCanvasError(humanizeApiError(err));
        }
      } finally {
        if (!signal?.aborted && reqSeq === recordsReqSeqRef.current) setRecordsPhase('idle');
      }
    },
    [
      queryState.effectiveQuery,
      queryState.pageOffset,
      queryState.sortDir,
      queryState.sortField,
      selectedTableId,
      serializedFilterGroup,
      setCanvasError,
      views.activeViewId,
    ],
  );

  useEffect(() => {
    if (!selectedTableId) return;
    const controller = new AbortController();
    void loadRecords(controller.signal);
    return () => controller.abort();
  }, [loadRecords, selectedTableId]);

  useEffect(() => {
    if (!initialRecordId || !selectedTableId || !tableDetail || tableDetail.table.id !== selectedTableId) {
      return;
    }
    const openSheet = (rec: TableRecordView) => {
      setModal({
        kind: 'detail_sheet',
        record: rec,
        draft: { ...rec.data },
        bodyMarkdown: rec.body_markdown ?? '',
        phase: 'idle',
        error: null,
      });
      onConsumeInitialRecordId?.();
    };
    const existing = records.find((r) => r.id === initialRecordId);
    if (existing) {
      openSheet(existing);
      return;
    }
    const controller = new AbortController();
    getTableRecord(selectedTableId, initialRecordId, controller.signal)
      .then((rec) => {
        if (!controller.signal.aborted) openSheet(rec);
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setCanvasError(humanizeApiError(err));
          onConsumeInitialRecordId?.();
        }
      });
    return () => controller.abort();
  }, [initialRecordId, onConsumeInitialRecordId, records, selectedTableId, setCanvasError, tableDetail]);

  const lastResyncEpochRef = useRef(resyncEpoch);
  useEffect(() => {
    if (resyncEpoch === 0 || resyncEpoch === lastResyncEpochRef.current) return;
    lastResyncEpochRef.current = resyncEpoch;
    const controller = new AbortController();
    if (effectiveSpaceId) void loadTablesList(effectiveSpaceId, controller.signal);
    if (selectedTableId) {
      void loadTableDetail(selectedTableId, controller.signal);
      void loadRecords(controller.signal);
    }
    return () => controller.abort();
  }, [effectiveSpaceId, loadRecords, loadTableDetail, loadTablesList, resyncEpoch, selectedTableId]);

  const filteredRosterTables = useMemo(() => {
    const q = rosterSearch.effective.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q) ||
        t.slug.toLowerCase().includes(q),
    );
  }, [rosterSearch.effective, tables]);

  const refreshTableAndRoster = useCallback(async () => {
    if (!selectedTableId) return;
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    await Promise.all([
      loadTableDetail(selectedTableId, controller.signal),
      loadRecords(controller.signal),
      effectiveSpaceIdRef.current
        ? loadTablesList(effectiveSpaceIdRef.current, controller.signal)
        : Promise.resolve(),
    ]);
  }, [loadRecords, loadTableDetail, loadTablesList, selectedTableId]);

  const schemaMutations = useTableSchemaMutations({
    effectiveSpaceId,
    selectedTableId,
    modal,
    columnWidths,
    setActiveSpaceId,
    setTableDetail,
    setQueryState,
    setColumnWidths,
    setResizingFieldId,
    setPopover,
    setModal,
    setCanvasError,
    loadTablesList,
    refreshTableAndRoster,
    onSelectTable,
  });

  const recordMutations = useTableRecordMutations({
    selectedTableId,
    effectiveSpaceIdRef,
    tableDetail,
    orderedFields,
    records,
    editingCell,
    modal,
    exportPhase,
    setRecords,
    setTotalRecords,
    setEditingCell,
    setQueryState,
    setPopover,
    setModal,
    setExportPhase,
    setCanvasError,
    showCanvasInfo,
    loadTablesList,
    refreshTableAndRoster,
  });

  const activeFilterCount = useMemo(
    () => countActiveFilterConditions(queryState.filterGroup),
    [queryState.filterGroup],
  );
  const currentPage = Math.floor(queryState.pageOffset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(totalRecords / PAGE_SIZE));

  return {
    currentUserId: user?.id ?? null,
    effectiveSpaceId,
    handleSpaceChange: useCallback((spaceId: SpaceId) => {
      setActiveSpaceId(spaceId);
      onSelectTable(null);
    }, [onSelectTable]),
    tables,
    filteredRosterTables,
    loadingTables: rosterPhase === 'loading',
    rosterError,
    rosterSearchOpen: rosterSearch.mode === 'open',
    rosterSearchInput: rosterSearch.input,
    rosterSearchInputRef,
    toggleRosterSearch: useCallback(() => {
      setRosterSearch((p) => ({ ...p, mode: p.mode === 'open' ? 'closed' : 'open' }));
    }, []),
    handleRosterSearchChange: useCallback((value: string) => {
      setRosterSearch((p) => ({ ...p, input: value, effective: rosterSearchComposingRef.current ? p.effective : value }));
    }, []),
    handleRosterSearchCompositionStart: useCallback(() => { rosterSearchComposingRef.current = true; }, []),
    handleRosterSearchCompositionEnd: useCallback((value: string) => {
      rosterSearchComposingRef.current = false;
      setRosterSearch((p) => ({ ...p, effective: value }));
    }, []),
    clearRosterSearch: useCallback(() => {
      setRosterSearch((p) => ({ ...p, input: '', effective: '' }));
      rosterSearchInputRef.current?.focus();
    }, []),
    spaceMembers,
    memberNameMap,
    tableDetail,
    loadingDetail: detailPhase === 'loading',
    orderedFields,
    visibleFields,
    records,
    totalRecords,
    loadingRecords: recordsPhase === 'loading',
    canvasNotice,
    dismissCanvasNotice: useCallback(() => setCanvasNotice(null), []),
    showCanvasInfo,
    setCanvasError,
    exportingCsv: exportPhase === 'exporting_csv',
    exportingObsidian: exportPhase === 'exporting_obsidian',
    rowViewMode,
    setRowViewMode,
    ...views,
    queryInput: queryState.queryInput,
    effectiveQuery: queryState.effectiveQuery,
    sortField: queryState.sortField,
    sortDir: queryState.sortDir,
    filterGroup: queryState.filterGroup,
    activeFilterCount,
    filterBarOpen: filterBarMode === 'open',
    toggleFilterBar: useCallback(() => setFilterBarMode((p) => (p === 'open' ? 'closed' : 'open')), []),
    closeFilterBar: useCallback(() => setFilterBarMode('closed'), []),
    handleFilterGroupChange: useCallback((next: UiFilterGroup) => setQueryState((p) => ({ ...p, filterGroup: next, pageOffset: 0 })), []),
    resetFilters: useCallback(() => setQueryState((p) => ({ ...p, filterGroup: EMPTY_UI_FILTER_GROUP, pageOffset: 0 })), []),
    pageOffset: queryState.pageOffset,
    currentPage,
    totalPages,
    handleQueryInputChange: useCallback((v: string) => setQueryState((p) => ({ ...p, queryInput: v })), []),
    handleQueryCompositionStart: useCallback(() => { queryComposingRef.current = true; }, []),
    handleQueryCompositionEnd: useCallback((v: string) => {
      queryComposingRef.current = false;
      setQueryState((p) => ({ ...p, effectiveQuery: v.trim(), pageOffset: 0 }));
    }, []),
    clearQuerySearch: useCallback(() => setQueryState((p) => ({ ...p, queryInput: '', effectiveQuery: '', pageOffset: 0 })), []),
    handleSortFieldChange: useCallback((fieldKey: string) => setQueryState((p) => ({ ...p, sortField: fieldKey, pageOffset: 0 })), []),
    toggleSortDir: useCallback(() => setQueryState((p) => ({ ...p, sortDir: p.sortDir === 'asc' ? 'desc' : 'asc', pageOffset: 0 })), []),
    handleHeaderSortClick: useCallback((fieldKey: string) => {
      setQueryState((p) =>
        p.sortField !== fieldKey
          ? { ...p, sortField: fieldKey, sortDir: 'asc', pageOffset: 0 }
          : p.sortDir === 'asc'
            ? { ...p, sortField: fieldKey, sortDir: 'desc', pageOffset: 0 }
            : { ...p, sortField: '', sortDir: 'asc', pageOffset: 0 },
      );
    }, []),
    goPrevPage: useCallback(() => setQueryState((p) => ({ ...p, pageOffset: Math.max(0, p.pageOffset - PAGE_SIZE) })), []),
    goNextPage: useCallback(() => setQueryState((p) => ({ ...p, pageOffset: p.pageOffset + PAGE_SIZE })), []),
    editingCell,
    cellComposingRef,
    columnWidths,
    resizingFieldId,
    popover,
    setRosterMenuOpen: useCallback((tableId: TableId, open: boolean) => setPopover((p) => (open ? { kind: 'roster_menu', tableId } : p.kind === 'roster_menu' && p.tableId === tableId ? { kind: 'none' } : p)), []),
    setHeaderMenuOpen: useCallback((fieldId: FieldId, open: boolean) => setPopover((p) => (open ? { kind: 'header_menu', fieldId } : p.kind === 'header_menu' && p.fieldId === fieldId ? { kind: 'none' } : p)), []),
    setMultiSelectPopoverOpen: useCallback((cellKey: string, open: boolean) => setPopover((p) => (open ? { kind: 'multi_select', cellKey } : p.kind === 'multi_select' && p.cellKey === cellKey ? { kind: 'none' } : p)), []),
    setMoreActionsOpen: useCallback((open: boolean) => setPopover((p) => (open ? { kind: 'more_actions' } : p.kind === 'more_actions' ? { kind: 'none' } : p)), []),
    setViewsMenuOpen: useCallback((open: boolean) => setPopover((p) => (open ? { kind: 'views_menu' } : p.kind === 'views_menu' ? { kind: 'none' } : p)), []),
    setColumnsVisibilityOpen: useCallback((open: boolean) => setPopover((p) => (open ? { kind: 'columns_visibility' } : p.kind === 'columns_visibility' ? { kind: 'none' } : p)), []),
    modal,
    closeModal: useCallback(() => setModal({ kind: 'none' }), []),
    refreshTableAndRoster,
    ...schemaMutations,
    ...recordMutations,
  };
}
