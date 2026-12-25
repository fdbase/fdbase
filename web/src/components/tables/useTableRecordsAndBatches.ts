import { useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import { ApiError, api } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type useDataT } from "@/lib/api-data";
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
  td: ReturnType<typeof useDataT>;
}

export function useTableRecordsAndBatches({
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
  td,
}: UseTableRecordsAndBatchesArgs) {
  const recordPatchQueueRef = useRef<Map<string, Promise<unknown>>>(new Map());

  const [savingCellKey, setSavingCellKey] = useState<string | null>(null);
  const [savingDetail, setSavingDetail] = useState(false);
  const [deletingDetail, setDeletingDetail] = useState(false);
  const [duplicatingDetail, setDuplicatingDetail] = useState(false);
  const [pendingDeleteRecord, setPendingDeleteRecord] = useState<TableRecord | null>(null);

  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);

  async function handleQuickAddRow(preset?: Record<string, unknown>) {
    if (!selectedTableId) return;
    setError(null);
    try {
      const payload = buildInitialRowPayload(fields, preset);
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
      if (!opts?.silentToast) toneToast.success(t("tables.cellSavedToast"));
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

  async function commitInlineCellValue(
    record: TableRecord,
    field: TableField,
    nextValue: unknown,
  ): Promise<boolean> {
    if (!selectedTableId) return false;
    const cellId = `${record.id}:${field.field_key}`;
    setSavingCellKey(cellId);
    try {
      const updated = await runSerializedRecordPatch(record, { [field.field_key]: nextValue });
      setRecords((prev) =>
        prev.map((r) =>
          r.id === record.id
            ? {
                ...r,
                ...updated,
                data: { ...r.data, ...(updated.data ?? { [field.field_key]: nextValue }) },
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

  async function handleRescheduleRecord(
    record: TableRecord,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    if (!selectedTableId) return false;
    try {
      const updated = await runSerializedRecordPatch(record, patch);
      setRecords((prev) =>
        prev.map((r) =>
          r.id === record.id
            ? { ...r, ...updated, data: { ...r.data, ...(updated.data ?? patch) } }
            : r,
        ),
      );
      return true;
    } catch (err) {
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

  function handleExportSelectedCsv() {
    const selectedRecords = displayRecords.filter((r) => selectedRowIds.has(r.id));
    if (selectedRecords.length === 0) return;
    const csv = buildCsvFromRecords(visibleFields, selectedRecords);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    triggerUrlDownload(url, `${tableDetail?.slug || "table"}-selected.csv`);
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  return {
    savingCellKey,
    savingDetail,
    deletingDetail,
    duplicatingDetail,
    pendingDeleteRecord,
    setPendingDeleteRecord,
    bulkDeleteOpen,
    setBulkDeleteOpen,
    bulkDeleting,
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
