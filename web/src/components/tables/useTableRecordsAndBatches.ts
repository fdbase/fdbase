import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import { ApiError, ApprovalRequiredError, api, isApprovalRequiredError } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiData } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { useI18n } from "@/lib/i18n";
import { buildCsvFromRecords, type GridSelectionRange } from "@/lib/tables-ux";
import type { TableField, TableRecord, TableSummary } from "@/types";

import {
  buildClearRangePlan,
  buildInitialRowPayload,
  buildPasteMatrixPlan,
  triggerUrlDownload,
  type CommittedBatchInfo,
} from "./table-diff-utils";
import { coerceInputValue, isFormulaField } from "./table-format";
import { useTableAiColumnFill } from "./useTableAiColumnFill";

export interface PendingApprovalNotice {
  approvalId?: string;
  batchId?: string;
  lockedFields: string[];
  message?: string;
}

interface UseTableRecordsAndBatchesArgs {
  selectedTableId: string;
  tableDetail: TableSummary | null;
  fields: TableField[];
  visibleFields: TableField[];
  records: TableRecord[];
  setRecords: Dispatch<SetStateAction<TableRecord[]>>;
  displayRecords: TableRecord[];
  setDeepLinkedRecord: Dispatch<SetStateAction<TableRecord | null>>;
  setDetailRecordId: Dispatch<SetStateAction<string | null>>;
  setDetailError: Dispatch<SetStateAction<string | null>>;
  setTotalRecords: Dispatch<SetStateAction<number>>;
  selectedRowIds: Set<string>;
  setSelectedRowIds: Dispatch<SetStateAction<Set<string>>>;
  setLastCommittedBatch: Dispatch<SetStateAction<CommittedBatchInfo | null>>;
  recordVersionsRef: MutableRefObject<Map<string, number>>;
  setError: Dispatch<SetStateAction<string | null>>;
  loadSelectedTableData: (tableId: string, opts?: { recordsOnly?: boolean }) => void;
  t: ReturnType<typeof useI18n>["t"];
}

export function useTableRecordsAndBatches(args: UseTableRecordsAndBatchesArgs) {
  const {
    selectedTableId,
    tableDetail,
    fields,
    visibleFields,
    setRecords,
    displayRecords,
    setDeepLinkedRecord,
    setDetailRecordId,
    setDetailError,
    setTotalRecords,
    selectedRowIds,
    setSelectedRowIds,
    setLastCommittedBatch,
    recordVersionsRef,
    setError,
    loadSelectedTableData,
    t,
  } = args;
  const recordPatchQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());

  const [savingCellKey, setSavingCellKey] = useState<string | null>(null);
  const [savingDetail, setSavingDetail] = useState(false);
  const [deletingDetail, setDeletingDetail] = useState(false);
  const [duplicatingDetail, setDuplicatingDetail] = useState(false);
  const [pendingDeleteRecord, setPendingDeleteRecord] = useState<TableRecord | null>(null);

  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [pendingApprovalNotice, setPendingApprovalNotice] = useState<PendingApprovalNotice | null>(
    null,
  );

  function handleApprovalRequired(err: unknown): boolean {
    if (!isApprovalRequiredError(err)) return false;
    const approvalId = err instanceof ApprovalRequiredError ? err.approvalId : undefined;
    const batchId = err instanceof ApprovalRequiredError ? err.batchId : undefined;
    const lockedFields = err instanceof ApprovalRequiredError ? [...err.lockedFields] : [];
    setPendingApprovalNotice({ approvalId, batchId, lockedFields, message: err.message });
    toneToast.info(
      approvalId
        ? t("tables.approval.queuedWithId", { id: approvalId })
        : t("tables.approval.queued"),
    );
    return true;
  }

  async function handleQuickAddRow(preset?: Record<string, unknown>) {
    if (!selectedTableId) return;
    setError(null);
    try {
      const payload = buildInitialRowPayload(fields, preset);
      await api.createTableRecord(selectedTableId, payload);
      toneToast.success(t("tables.recordCreatedToast"));
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } catch (err) {
      if (handleApprovalRequired(err)) return;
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
        let updated: TableRecord;
        try {
          updated = await apiData.patchTableRecordCells(tableId, record.id, {
            cells: patch,
            ...(expectedVersion !== undefined ? { expected_data_version: expectedVersion } : {}),
          });
        } catch (err) {
          if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
            updated = await api.updateTableRecord(tableId, record.id, patch, expectedVersion);
          } else {
            throw err;
          }
        }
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
      const msg = t("tables.ext.versionConflict");
      setError(msg);
      setDetailError(msg);
      toneToast.error(msg);
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
      return true;
    }
    return false;
  }

  function applyUpdatedRecord(
    recordId: string,
    updated: TableRecord,
    fallbackPatch: Record<string, unknown>,
  ) {
    const merge = (r: TableRecord): TableRecord => ({
      ...r,
      ...updated,
      data: { ...r.data, ...(updated.data ?? fallbackPatch) },
    });
    setRecords((prev) => prev.map((r) => (r.id === recordId ? merge(r) : r)));
    return merge;
  }

  async function commitCellPatch(
    record: TableRecord,
    fieldKey: string,
    nextValue: unknown,
    opts?: { silentToast?: boolean; setBannerError?: boolean },
  ): Promise<boolean> {
    if (!selectedTableId) return false;
    setSavingCellKey(`${record.id}:${fieldKey}`);
    if (opts?.setBannerError) setError(null);
    try {
      const patch = { [fieldKey]: nextValue };
      const updated = await runSerializedRecordPatch(record, patch);
      applyUpdatedRecord(record.id, updated, patch);
      if (opts?.silentToast === false) toneToast.success(t("tables.cellSavedToast"));
      return true;
    } catch (err) {
      if (handleApprovalRequired(err)) return false;
      if (!handleVersionConflict(err)) {
        const msg = formatHumanError(err, t, "tables.saveCellFailed").message;
        if (opts?.setBannerError) setError(msg);
        toneToast.error(msg);
      }
      return false;
    } finally {
      setSavingCellKey(null);
    }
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
    return commitCellPatch(record, field.field_key, coerced, {
      silentToast: opts?.silentToast ?? false,
      setBannerError: true,
    });
  }

  async function commitInlineCellValue(record: TableRecord, field: TableField, nextValue: unknown) {
    return commitCellPatch(record, field.field_key, nextValue, { silentToast: true });
  }

  async function handleRescheduleRecord(
    record: TableRecord,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    if (!selectedTableId) return false;
    try {
      const updated = await runSerializedRecordPatch(record, patch);
      applyUpdatedRecord(record.id, updated, patch);
      return true;
    } catch (err) {
      if (handleApprovalRequired(err)) return false;
      if (!handleVersionConflict(err)) {
        toneToast.error(formatHumanError(err, t, "tables.saveCellFailed").message);
      }
      return false;
    }
  }

  async function commitInlineMultiSelect(
    record: TableRecord,
    field: TableField,
    nextValues: string[],
  ) {
    return commitCellPatch(record, field.field_key, nextValues, { silentToast: true });
  }

  async function handlePasteMatrix(startRow: number, startCol: number, matrix: string[][]) {
    if (!selectedTableId || matrix.length === 0) return;
    if (matrix.length === 1 && matrix[0]!.length === 1) {
      const rec = displayRecords[startRow];
      const field = visibleFields[startCol];
      if (!rec || !field) return;
      if (isFormulaField(field) || field.type === "auto_number" || rec.locked) return;
      await commitInlineCell(rec, field, matrix[0]![0]!);
      return;
    }

    const { valuesList, writtenCells, skippedReadOnly } = buildPasteMatrixPlan(
      startRow,
      startCol,
      matrix,
      displayRecords,
      visibleFields,
      recordVersionsRef.current,
    );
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
          ? t("tables.ext.pastePartialSkipped", { cells: writtenCells, skipped: skippedReadOnly })
          : t("tables.ext.pasteSuccess", { cells: writtenCells }),
      );
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } catch (err) {
      if (handleApprovalRequired(err)) return;
      toneToast.error(formatHumanError(err, t, "tables.saveCellFailed").message);
    }
  }

  async function handleClearRange(range: GridSelectionRange) {
    if (!selectedTableId) return;
    const { valuesList, clearedCells } = buildClearRangePlan(
      range,
      displayRecords,
      visibleFields,
      recordVersionsRef.current,
    );
    if (valuesList.length === 0) return;
    try {
      const res = await apiData.bulkTableRecords(selectedTableId, {
        action: "update",
        values_list: valuesList,
      });
      if (res.batch_id) {
        setLastCommittedBatch({ batchId: res.batch_id, count: res.affected || valuesList.length });
      }
      toneToast.success(t("tables.ext.clearedCells", { cells: clearedCells }));
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } catch (err) {
      if (handleApprovalRequired(err)) return;
      toneToast.error(formatHumanError(err, t, "tables.saveCellFailed").message);
    }
  }

  async function handleToggleCheckbox(record: TableRecord, field: TableField, next: boolean) {
    if (!selectedTableId || record.locked) return;
    await commitCellPatch(record, field.field_key, next, {
      silentToast: true,
      setBannerError: true,
    });
  }

  async function handleSaveRecordPatch(record: TableRecord, patch: Record<string, unknown>) {
    if (!selectedTableId) return;
    setSavingDetail(true);
    setError(null);
    setDetailError(null);
    try {
      const updated = await runSerializedRecordPatch(record, patch);
      const mergeUpdated = applyUpdatedRecord(record.id, updated, patch);
      setDeepLinkedRecord((prev) => (prev && prev.id === record.id ? mergeUpdated(prev) : prev));
      setDetailRecordId(null);
      setDetailError(null);
      toneToast.success(t("tables.cellSavedToast"));
    } catch (err) {
      if (handleApprovalRequired(err)) {
        setDetailRecordId(null);
        return;
      }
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
      toneToast.success(t("tables.ext.rowDuplicatedToast"));
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } catch (err) {
      if (handleApprovalRequired(err)) return;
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
      toneToast.success(t("tables.ext.rowDeletedToast"));
    } catch (err) {
      if (handleApprovalRequired(err)) {
        setPendingDeleteRecord(null);
        setDetailRecordId(null);
        return;
      }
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
      toneToast.success(t("tables.ext.bulkDuplicatedToast", { count: res.affected || ids.length }));
      loadSelectedTableData(selectedTableId, { recordsOnly: true });
    } catch (err) {
      if (handleApprovalRequired(err)) {
        setSelectedRowIds(new Set());
        return;
      }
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
      toneToast.success(t("tables.ext.bulkDeletedToast", { count: res.deleted || ids.length }));
    } catch (err) {
      if (handleApprovalRequired(err)) {
        setSelectedRowIds(new Set());
        setBulkDeleteOpen(false);
        return;
      }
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

  function handleExportSelectedCsv() {
    const selectedRecords = displayRecords.filter((r) => selectedRowIds.has(r.id));
    if (selectedRecords.length === 0) return;
    const url = URL.createObjectURL(
      new Blob([buildCsvFromRecords(visibleFields, selectedRecords)], {
        type: "text/csv;charset=utf-8;",
      }),
    );
    triggerUrlDownload(url, `${tableDetail?.slug || "table"}-selected.csv`);
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  const aiFill = useTableAiColumnFill({ ...args, handleApprovalRequired });

  return {
    aiFill,
    savingCellKey,
    savingDetail,
    deletingDetail,
    duplicatingDetail,
    pendingDeleteRecord,
    setPendingDeleteRecord,
    bulkDeleteOpen,
    setBulkDeleteOpen,
    bulkDeleting,
    pendingApprovalNotice,
    dismissPendingApprovalNotice: () => setPendingApprovalNotice(null),
    handleApprovalRequired,
    handleQuickAddRow,
    commitInlineCell,
    commitInlineCellValue,
    commitInlineMultiSelect,
    handleRescheduleRecord,
    handlePasteMatrix,
    handleClearRange,
    handleToggleCheckbox,
    handleSaveRecordPatch,
    handleDuplicateRecord,
    handleDeleteSingleRecord,
    handleBulkDuplicateSelected,
    handleBulkDeleteSelected,
    handleExportSelectedCsv,
  };
}

export type TableRecordsAndBatchesSlice = ReturnType<typeof useTableRecordsAndBatches>;
