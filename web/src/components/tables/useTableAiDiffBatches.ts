import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import { api } from "@/api";
import type { SourceBboxTarget } from "@/components/SourceBboxViewer";
import { toneToast } from "@/components/ui/toaster";
import { apiData, sanitizeBatchOperationForServer } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { useI18n } from "@/lib/i18n";
import { buildFdbUri, type FdbNavigateHandler } from "@/lib/navigation";
import { filterDiffRowsForReview } from "@/lib/tables-ux";
import type { BatchDiffItem, BatchOperation, TableField, TableRecord, TableSummary } from "@/types";

import {
  buildLiveSourceCells,
  buildNormalizedDiffRows,
  computeDiffStats,
  type CommittedBatchInfo,
  type SourceInspectorParams,
} from "./table-diff-utils";
import type { StagedBatchWithMeta } from "./TablesDiffSheet";

interface UseTableAiDiffBatchesArgs {
  selectedSpaceSlug: string;
  selectedTableId: string;
  tableDetail: TableSummary | null;
  initialRecordId?: string;
  fields: TableField[];
  fieldMap: ReadonlyMap<string, TableField>;
  records: TableRecord[];
  displayRecords: TableRecord[];
  pendingBatches: StagedBatchWithMeta[];
  setPendingBatches: Dispatch<SetStateAction<StagedBatchWithMeta[]>>;
  selectedBatchId: string | null;
  setSelectedBatchId: Dispatch<SetStateAction<string | null>>;
  lastBatchesFetchedRef: MutableRefObject<{ tableId: string; ts: number } | null>;
  lastCommittedBatch: CommittedBatchInfo | null;
  setLastCommittedBatch: Dispatch<SetStateAction<CommittedBatchInfo | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  loadSelectedTableData: (tableId: string, opts?: { recordsOnly?: boolean }) => void;
  onNavigateUri?: FdbNavigateHandler;
  locale: "zh-CN" | "en";
  t: ReturnType<typeof useI18n>["t"];
}

export function useTableAiDiffBatches({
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
  lastBatchesFetchedRef,
  lastCommittedBatch,
  setLastCommittedBatch,
  setError,
  loadSelectedTableData,
  onNavigateUri,
  locale,
  t,
}: UseTableAiDiffBatchesArgs) {
  const [deepLinkedRecord, setDeepLinkedRecord] = useState<TableRecord | null>(null);
  const [detailRecordId, setDetailRecordId] = useState<string | null>(initialRecordId ?? null);
  const [dismissedRecordId, setDismissedRecordId] = useState<string | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [sourceTarget, setSourceTarget] = useState<SourceBboxTarget | null>(null);

  const [importWizardOpen, setImportWizardOpen] = useState(false);
  const [takeoverOpen, setTakeoverOpen] = useState(false);
  const [aiExtractOpen, setAiExtractOpen] = useState(false);
  const [diffSheetOpen, setDiffSheetOpen] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [exceptionOnly, setExceptionOnly] = useState(false);
  const [committingBatch, setCommittingBatch] = useState(false);
  const [undoingBatch, setUndoingBatch] = useState(false);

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

  const recordNumberMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const rec of records) map.set(rec.id, rec.auto_number);
    if (deepLinkedRecord) map.set(deepLinkedRecord.id, deepLinkedRecord.auto_number);
    return map;
  }, [deepLinkedRecord, records]);

  const stagedBatch = useMemo(
    () => pendingBatches.find((b) => b.batch_id === selectedBatchId) ?? pendingBatches[0] ?? null,
    [pendingBatches, selectedBatchId],
  );

  const normalizedDiffRows = useMemo(
    () => buildNormalizedDiffRows(stagedBatch, records, fieldMap, locale),
    [fieldMap, locale, records, stagedBatch],
  );

  const visibleDiffRows = useMemo(
    () => filterDiffRowsForReview(normalizedDiffRows, exceptionOnly),
    [exceptionOnly, normalizedDiffRows],
  );

  const diffStats = useMemo(() => computeDiffStats(normalizedDiffRows), [normalizedDiffRows]);
  const stagedBatchCount = stagedBatch ? normalizedDiffRows.length || diffStats.exceptions : 0;

  const liveSourceCells = useMemo(
    () => buildLiveSourceCells(records, fields, locale),
    [fields, locale, records],
  );

  const resetSelectionOverlays = useCallback(() => {
    setSourceTarget(null);
    setDetailError(null);
    setDiffError(null);
  }, []);

  function openSourceInspector(params: SourceInspectorParams) {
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

  async function handleCommitSelectedDiffs(
    acceptedRowKeys: ReadonlySet<string>,
    cellOverrides?: ReadonlyMap<string, Record<string, unknown>>,
  ) {
    if (!selectedTableId || !stagedBatch || committingBatch) return;
    if (acceptedRowKeys.size === 0) {
      const msg = t("tables.ext.diffNoneSelected");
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
    toneToast.success(t("tables.ext.diffDiscardedToast"));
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
    const prompt = t("tables.ext.askAiTablePrompt", {
      uri,
      name: tableDetail?.name || t("tables.title"),
    });
    onNavigateUri(
      `fdb://${encodeURIComponent(selectedSpaceSlug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
    );
  }, [onNavigateUri, selectedSpaceSlug, selectedTableId, t, tableDetail?.name]);

  // Refresh pending AI proposals when opening Diff drawer
  useEffect(() => {
    if (!diffSheetOpen || !selectedTableId) return;
    const recent = lastBatchesFetchedRef.current;
    if (recent && recent.tableId === selectedTableId && Date.now() - recent.ts < 3000) return;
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
  }, [
    diffSheetOpen,
    lastBatchesFetchedRef,
    selectedTableId,
    setPendingBatches,
    setSelectedBatchId,
  ]);

  return {
    deepLinkedRecord,
    setDeepLinkedRecord,
    detailRecord,
    detailRecordIdx,
    setDetailRecordId,
    setDismissedRecordId,
    detailError,
    setDetailError,
    sourceTarget,
    setSourceTarget,
    recordNumberMap,
    importWizardOpen,
    setImportWizardOpen,
    takeoverOpen,
    setTakeoverOpen,
    aiExtractOpen,
    setAiExtractOpen,
    diffSheetOpen,
    setDiffSheetOpen,
    diffError,
    setDiffError,
    exceptionOnly,
    setExceptionOnly,
    committingBatch,
    undoingBatch,
    stagedBatch,
    normalizedDiffRows,
    visibleDiffRows,
    diffStats,
    stagedBatchCount,
    liveSourceCells,
    resetSelectionOverlays,
    openSourceInspector,
    handleCommitSelectedDiffs,
    handleDiscardStagedBatch,
    handleUndoBatch,
    handleAskAiAboutTable,
  };
}

export type TableAiDiffBatchesSlice = ReturnType<typeof useTableAiDiffBatches>;
