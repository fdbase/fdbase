import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import { ApiError, ApprovalRequiredError, isApprovalRequiredError } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type TableRecordSearchHit } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { useI18n } from "@/lib/i18n";
import type { TableField, TableRecord } from "@/types";

import {
  applyAiFillResultsToRecords,
  buildAiCellKey,
  collectAiCellKeys,
  collectAiColumnRunCellKeys,
  type AiFillMode,
} from "./table-ai-fill-utils";
import type { CommittedBatchInfo } from "./table-diff-utils";

interface UseTableAiColumnFillArgs {
  selectedTableId: string;
  records: TableRecord[];
  setRecords: Dispatch<SetStateAction<TableRecord[]>>;
  setDeepLinkedRecord: Dispatch<SetStateAction<TableRecord | null>>;
  setLastCommittedBatch: Dispatch<SetStateAction<CommittedBatchInfo | null>>;
  recordVersionsRef: MutableRefObject<Map<string, number>>;
  setError: Dispatch<SetStateAction<string | null>>;
  handleApprovalRequired: (err: unknown) => boolean;
  loadSelectedTableData: (tableId: string, opts?: { recordsOnly?: boolean }) => void;
  t: ReturnType<typeof useI18n>["t"];
}

export function useTableAiColumnFill({
  selectedTableId,
  records,
  setRecords,
  setDeepLinkedRecord,
  setLastCommittedBatch,
  recordVersionsRef,
  setError,
  handleApprovalRequired,
  loadSelectedTableData,
  t,
}: UseTableAiColumnFillArgs) {
  const [aiRunningCells, setAiRunningCells] = useState<ReadonlySet<string>>(() => new Set());

  const runAiFill = useCallback(
    async (params: {
      mode: AiFillMode;
      fieldKeys: string[];
      recordIds?: string[];
      promptOverride?: string;
      runningKeys: string[];
    }): Promise<boolean> => {
      if (!selectedTableId || params.fieldKeys.length === 0) return false;
      const runKeys = params.runningKeys;
      setError(null);
      if (runKeys.length > 0) {
        setAiRunningCells((prev) => {
          const next = new Set(prev);
          for (const k of runKeys) next.add(k);
          return next;
        });
      }

      try {
        const res = await apiData.fillTableAiColumn(selectedTableId, {
          mode: params.mode,
          field_keys: params.fieldKeys,
          ...(params.recordIds && params.recordIds.length > 0
            ? { record_ids: params.recordIds }
            : {}),
          ...(params.promptOverride?.trim()
            ? { prompt_override: params.promptOverride.trim() }
            : {}),
        });

        // Defense-in-depth: also handle approval_required if backend returns 200/202 body without throwing
        if (res.status === "approval_required") {
          handleApprovalRequired(
            new ApprovalRequiredError({
              code: "APPROVAL_REQUIRED",
              status: res.status,
              approval_id: res.approval_id,
              batch_id: res.batch_id,
              locked_fields: res.locked_fields ?? [],
              message: res.message || t("tables.approval.queued"),
            }),
          );
          return false;
        }

        let appliedLocally = 0;
        if (Array.isArray(res.results) && res.results.length > 0) {
          setRecords((prev) => {
            const merged = applyAiFillResultsToRecords(
              prev,
              res.results,
              recordVersionsRef.current,
            );
            appliedLocally = merged.changedCount;
            return merged.changedCount > 0 ? merged.records : prev;
          });
          setDeepLinkedRecord((prev) => {
            if (!prev) return prev;
            const merged = applyAiFillResultsToRecords([prev], res.results);
            return merged.changedCount > 0 ? (merged.records[0] ?? prev) : prev;
          });
        }

        const updated = res.updated_count ?? appliedLocally;
        const skipped = res.skipped_count ?? 0;
        const failed = res.failed_count ?? 0;

        if (res.batch_id && updated > 0) {
          setLastCommittedBatch({ batchId: res.batch_id, count: updated });
        }

        if (updated === 0 && failed === 0) {
          toneToast.info(t("tables.aiFill.noEligibleCellsToast"));
        } else if (skipped > 0 || failed > 0) {
          toneToast.info(t("tables.aiFill.appliedWithPartialToast", { updated, skipped, failed }));
        } else {
          toneToast.success(t("tables.aiFill.appliedToast", { updated }));
        }

        // Refresh records if backend updated more rows than currently mounted or didn't return inline values
        if (updated > appliedLocally) {
          loadSelectedTableData(selectedTableId, { recordsOnly: true });
        }
        return updated > 0;
      } catch (err) {
        if (isApprovalRequiredError(err) && handleApprovalRequired(err)) {
          return false;
        }
        if (err instanceof ApiError && err.code === "AI_PROVIDER_NOT_CONFIGURED") {
          const msg = t("tables.aiFill.providerNotConfigured");
          setError(msg);
          toneToast.error(msg);
          return false;
        }
        const msg = formatHumanError(err, t, "tables.aiFill.failed").message;
        setError(msg);
        toneToast.error(msg);
        return false;
      } finally {
        if (runKeys.length > 0) {
          setAiRunningCells((prev) => {
            const next = new Set(prev);
            for (const k of runKeys) next.delete(k);
            return next;
          });
        }
      }
    },
    [
      handleApprovalRequired,
      loadSelectedTableData,
      recordVersionsRef,
      selectedTableId,
      setDeepLinkedRecord,
      setError,
      setLastCommittedBatch,
      setRecords,
      t,
    ],
  );

  const handleRunAiColumn = useCallback(
    async (field: TableField, mode: "all" | "empty_only") => {
      const runningKeys = collectAiColumnRunCellKeys(records, field.field_key, mode);
      await runAiFill({
        mode,
        fieldKeys: [field.field_key],
        runningKeys,
      });
    },
    [records, runAiFill],
  );

  const handleRunAiSelection = useCallback(
    async (recordIds: string[], fieldKeys: string[], promptOverride?: string) => {
      if (recordIds.length === 0 || fieldKeys.length === 0) return;
      const runningKeys = collectAiCellKeys(recordIds, fieldKeys);
      await runAiFill({
        mode: "selection",
        recordIds,
        fieldKeys,
        promptOverride,
        runningKeys,
      });
    },
    [runAiFill],
  );

  const handleRunAiCell = useCallback(
    async (record: TableRecord, field: TableField, promptOverride?: string) => {
      await runAiFill({
        mode: "selection",
        recordIds: [record.id],
        fieldKeys: [field.field_key],
        promptOverride,
        runningKeys: [buildAiCellKey(record.id, field.field_key)],
      });
    },
    [runAiFill],
  );

  return {
    aiRunningCells,
    aiRunningCount: aiRunningCells.size,
    handleRunAiColumn,
    handleRunAiSelection,
    handleRunAiCell,
  };
}

export type TableAiColumnFillSlice = ReturnType<typeof useTableAiColumnFill>;

export function useTableHybridSearch(params: {
  selectedTableId: string;
  schemaReadyTableId: string | null;
  debouncedSearch: string;
  effectiveLimit: number;
  tableRefreshTick: number;
  records: ReadonlyArray<TableRecord>;
}) {
  const {
    selectedTableId,
    schemaReadyTableId,
    debouncedSearch,
    effectiveLimit,
    tableRefreshTick,
    records,
  } = params;
  const [state, setState] = useState<{
    key: string;
    hits: TableRecordSearchHit[];
    total: number;
  }>({ key: "", hits: [], total: 0 });

  const searchKey = debouncedSearch ? `${selectedTableId}\0${debouncedSearch}` : "";

  useEffect(() => {
    if (!selectedTableId || schemaReadyTableId !== selectedTableId || !debouncedSearch) return;
    let active = true;
    const controller = new AbortController();
    const key = `${selectedTableId}\0${debouncedSearch}`;
    apiData
      .searchTableRecords(
        selectedTableId,
        { query: debouncedSearch, limit: Math.min(effectiveLimit, 100) },
        { signal: controller.signal },
      )
      .then((res) => {
        if (!active) return;
        setState({ key, hits: res.items, total: res.total });
      })
      .catch(() => {
        if (active) setState({ key, hits: [], total: 0 });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [debouncedSearch, effectiveLimit, schemaReadyTableId, selectedTableId, tableRefreshTick]);

  const hits = useMemo(
    () => (searchKey && state.key === searchKey ? state.hits : []),
    [searchKey, state.hits, state.key],
  );
  const total = searchKey && state.key === searchKey ? state.total : 0;

  const enrichedRecords = useMemo(() => {
    if (hits.length === 0) return records as TableRecord[];
    const hitById = new Map<string, TableRecordSearchHit>();
    for (const h of hits) {
      if (h.record_id) hitById.set(h.record_id, h);
    }
    return records.map((rec) => {
      const hit = hitById.get(rec.id);
      if (!hit) return rec;
      return {
        ...rec,
        search_score: hit.score,
        match_snippet: hit.match_snippet,
        match_kind: hit.match_kind,
      };
    });
  }, [hits, records]);

  return { hits, total, enrichedRecords };
}
