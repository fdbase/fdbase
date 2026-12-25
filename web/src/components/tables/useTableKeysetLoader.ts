import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import { api, isAbortError } from "@/api";
import { apiData } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { useI18n } from "@/lib/i18n";
import {
  areTableFieldsEquivalent,
  parseStableFilterKey,
  parseStableSortKey,
} from "@/lib/tables-ux";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type {
  CellSource,
  SpaceSummary,
  TableField,
  TableRecord,
  TableSummary,
  TableView,
} from "@/types";

import { TABLE_PAGE_SIZE } from "./table-diff-utils";
import { normalizeCellSource } from "./table-format";
import type { StagedBatchWithMeta } from "./TablesDiffSheet";
import type { ActiveTableViewMode } from "./TableViewBar";

export const GRID_KEYSET_BATCH_SIZE = 100;

export interface TablesViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  currentUserId?: string;
  onSelectSpace: (slug: string) => void;
  onOpenSourceFile: (spaceSlug: string, relPath: string) => void;
  onSampleInstalled?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  initialRecordId?: string;
  initialView?: string;
  onInitialViewHandled?: () => void;
}

export function computeTableQueryWindow(viewMode: ActiveTableViewMode, page: number) {
  const isKeysetGridMode = viewMode === "grid";
  const isWideView = viewMode === "kanban" || viewMode === "calendar" || viewMode === "gantt";
  return {
    isKeysetGridMode,
    effectiveLimit: isWideView ? 500 : isKeysetGridMode ? GRID_KEYSET_BATCH_SIZE : TABLE_PAGE_SIZE,
    effectiveOffset: isWideView || isKeysetGridMode ? 0 : (page - 1) * TABLE_PAGE_SIZE,
  };
}

export function buildTableApprovalUri(spaceSlug: string, approvalId?: string): string {
  const encodedSpace = encodeURIComponent(spaceSlug);
  return approvalId
    ? `fdb://${encodedSpace}/approvals/approval/${encodeURIComponent(approvalId)}`
    : `fdb://${encodedSpace}/approvals/approval/queue`;
}

const VALID_VIEW_MODES: ReadonlySet<ActiveTableViewMode> = new Set([
  "grid",
  "kanban",
  "calendar",
  "gallery",
  "gantt",
  "form",
  "dashboard",
]);

export function resolveRequestedTableView(
  requestedView: string,
  viewsList: ReadonlyArray<TableView>,
): { kind: "saved"; view: TableView } | { kind: "mode"; mode: ActiveTableViewMode } | null {
  const trimmed = requestedView.trim();
  if (!trimmed) return null;
  const lowerReq = trimmed.toLowerCase();
  const matchedSaved =
    viewsList.find((v) => v.id === trimmed) ??
    viewsList.find((v) => v.kind.toLowerCase() === lowerReq) ??
    viewsList.find((v) => v.name.toLowerCase() === lowerReq);
  if (matchedSaved) {
    return { kind: "saved", view: matchedSaved };
  }
  if (VALID_VIEW_MODES.has(lowerReq as ActiveTableViewMode)) {
    return { kind: "mode", mode: lowerReq as ActiveTableViewMode };
  }
  return null;
}

export function normalizeTableRecordList(
  items: ReadonlyArray<TableRecord>,
  recordVersionsRef: MutableRefObject<Map<string, number>>,
): TableRecord[] {
  return items.map((rec) => {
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
}

interface UseTableSchemaAndInitialViewArgs {
  selectedTableId: string;
  schemaRefreshTick: number;
  schemaReadyTableId: string | null;
  savedViews: TableView[];
  initialView?: string;
  onInitialViewHandled?: () => void;
  activeSavedViewIdRef: MutableRefObject<string | null>;
  lastBatchesFetchedRef: MutableRefObject<{ tableId: string; ts: number } | null>;
  applySavedView: (view: TableView, tableIdForWidths?: string) => void;
  setTableDetail: Dispatch<SetStateAction<TableSummary | null>>;
  setSavedViews: Dispatch<SetStateAction<TableView[]>>;
  setFields: Dispatch<SetStateAction<TableField[]>>;
  setPendingBatches: Dispatch<SetStateAction<StagedBatchWithMeta[]>>;
  setSelectedBatchId: Dispatch<SetStateAction<string | null>>;
  setActiveSavedViewId: Dispatch<SetStateAction<string | null>>;
  setViewMode: Dispatch<SetStateAction<ActiveTableViewMode>>;
  setSchemaReadyTableId: Dispatch<SetStateAction<string | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  tRef: MutableRefObject<ReturnType<typeof useI18n>["t"]>;
}

export function useTableSchemaAndInitialView({
  selectedTableId,
  schemaRefreshTick,
  schemaReadyTableId,
  savedViews,
  initialView,
  onInitialViewHandled,
  activeSavedViewIdRef,
  lastBatchesFetchedRef,
  applySavedView,
  setTableDetail,
  setSavedViews,
  setFields,
  setPendingBatches,
  setSelectedBatchId,
  setActiveSavedViewId,
  setViewMode,
  setSchemaReadyTableId,
  setError,
  tRef,
}: UseTableSchemaAndInitialViewArgs) {
  const pendingInitialViewRef = useRef<string | null>(initialView?.trim() || null);
  useEffect(() => {
    if (initialView?.trim()) {
      pendingInitialViewRef.current = initialView.trim();
    }
  }, [initialView]);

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
        const requestedView = pendingInitialViewRef.current;
        if (requestedView) {
          pendingInitialViewRef.current = null;
          const resolved = resolveRequestedTableView(requestedView, viewsList);
          if (resolved?.kind === "saved") {
            applySavedView(resolved.view, selectedTableId);
          } else if (resolved?.kind === "mode") {
            setActiveSavedViewId(null);
            setViewMode(resolved.mode);
          } else if (!activeSavedViewIdRef.current && viewsList.length > 0) {
            const defaultGrid = viewsList.find((v) => v.kind === "grid") ?? viewsList[0]!;
            applySavedView(defaultGrid, selectedTableId);
          }
          onInitialViewHandled?.();
        } else if (!activeSavedViewIdRef.current && viewsList.length > 0) {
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
  }, [
    activeSavedViewIdRef,
    applySavedView,
    lastBatchesFetchedRef,
    onInitialViewHandled,
    schemaRefreshTick,
    selectedTableId,
    setActiveSavedViewId,
    setError,
    setFields,
    setPendingBatches,
    setSavedViews,
    setSchemaReadyTableId,
    setSelectedBatchId,
    setTableDetail,
    setViewMode,
    tRef,
  ]);

  // Apply `?view=...` dynamically if user navigates while the table is already loaded
  useEffect(() => {
    const req = initialView?.trim();
    if (!req || schemaReadyTableId !== selectedTableId || !selectedTableId) return;
    if (pendingInitialViewRef.current !== req) return;
    let active = true;
    void Promise.resolve().then(() => {
      if (!active || pendingInitialViewRef.current !== req) return;
      pendingInitialViewRef.current = null;
      const resolved = resolveRequestedTableView(req, savedViews);
      if (resolved?.kind === "saved") applySavedView(resolved.view, selectedTableId);
      else if (resolved?.kind === "mode") {
        setActiveSavedViewId(null);
        setViewMode(resolved.mode);
      }
      onInitialViewHandled?.();
    });
    return () => {
      active = false;
    };
  }, [
    applySavedView,
    initialView,
    onInitialViewHandled,
    savedViews,
    schemaReadyTableId,
    selectedTableId,
    setActiveSavedViewId,
    setViewMode,
  ]);
}

export function useTableKeysetAppend(args: {
  selectedTableId: string;
  isKeysetGridMode: boolean;
  tableLoadKey: string;
  debouncedSearch: string;
  filterKey: string;
  sortKey: string;
  recordsLength: number;
  totalRecords: number;
  recordVersionsRef: MutableRefObject<Map<string, number>>;
  setRecords: Dispatch<SetStateAction<TableRecord[]>>;
  setTotalRecords: Dispatch<SetStateAction<number>>;
}) {
  const {
    selectedTableId,
    isKeysetGridMode,
    tableLoadKey,
    debouncedSearch,
    filterKey,
    sortKey,
    recordsLength,
    totalRecords,
    recordVersionsRef,
    setRecords,
    setTotalRecords,
  } = args;

  const [cursorState, setCursorState] = useState<{ key: string; cursor: string | null }>({
    key: "",
    cursor: null,
  });
  const [loadingMore, setLoadingMore] = useState(false);

  const recordNextCursor = useCallback((key: string, nextCursorRaw: unknown) => {
    setCursorState({
      key,
      cursor:
        typeof nextCursorRaw === "string" && nextCursorRaw.trim() ? nextCursorRaw.trim() : null,
    });
  }, []);

  const nextCursor = cursorState.key === tableLoadKey ? cursorState.cursor : null;
  const hasMoreRecords = isKeysetGridMode && (Boolean(nextCursor) || recordsLength < totalRecords);

  const handleLoadMoreRecords = useCallback(async () => {
    if (!selectedTableId || !isKeysetGridMode || loadingMore) return;
    if (!nextCursor && recordsLength >= totalRecords) return;
    setLoadingMore(true);
    try {
      const { conjunction, filters } = parseStableFilterKey(filterKey);
      const sorts = parseStableSortKey(sortKey);
      const queryRes = await apiData.queryTableRecords(selectedTableId, {
        limit: GRID_KEYSET_BATCH_SIZE,
        ...(nextCursor ? { cursor: nextCursor } : { offset: recordsLength }),
        ...(debouncedSearch ? { search: debouncedSearch } : {}),
        ...(filters.length > 0 ? { filters, filter_conjunction: conjunction } : {}),
        ...(sorts.length > 0 ? { sorts } : {}),
      });
      const fetched = normalizeTableRecordList(queryRes.items ?? [], recordVersionsRef);
      setRecords((prev) => {
        if (fetched.length === 0) return prev;
        const existingIds = new Set(prev.map((r) => r.id));
        const appended = fetched.filter((r) => !existingIds.has(r.id));
        return appended.length > 0 ? [...prev, ...appended] : prev;
      });
      if (typeof queryRes.total === "number") {
        setTotalRecords(queryRes.total);
      }
      recordNextCursor(tableLoadKey, queryRes.next_cursor);
    } catch {
      // Preserve loaded window on transient load-more error.
    } finally {
      setLoadingMore(false);
    }
  }, [
    debouncedSearch,
    filterKey,
    isKeysetGridMode,
    loadingMore,
    nextCursor,
    recordNextCursor,
    recordVersionsRef,
    recordsLength,
    selectedTableId,
    setRecords,
    setTotalRecords,
    sortKey,
    tableLoadKey,
    totalRecords,
  ]);

  return { hasMoreRecords, loadingMore, recordNextCursor, handleLoadMoreRecords };
}
