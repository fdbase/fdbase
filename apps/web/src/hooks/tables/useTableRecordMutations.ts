import {
  useCallback,
  useRef,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from 'react';
import { humanizeApiError } from '../../api/client';
import {
  createTableRecord,
  deleteTableRecord,
  updateTableRecord,
} from '../../api/endpoints';
import type {
  SpaceId,
  StrongFieldType,
  TableDetail,
  TableFieldView,
  TableId,
  TableRecordView,
} from '../../api/types';
import {
  READ_ONLY_STRONG_TYPES,
  buildRecordWritePayload,
  coerceCellValue,
  getFieldChoices,
  isComputedField,
  resolveStrongFieldType,
} from './tableContract';
import type {
  EditingCellState,
  TableQueryState,
  TablesExportPhase,
  TablesModalState,
  TablesPopoverState,
} from './tablesStateTypes';
import { useTableFeishuActions } from './useTableFeishuActions';
import { useTableImportExport } from './useTableImportExport';

export interface UseTableRecordMutationsOptions {
  selectedTableId: TableId | null;
  effectiveSpaceIdRef: { current: SpaceId };
  tableDetail: TableDetail | null;
  orderedFields: TableFieldView[];
  records: TableRecordView[];
  editingCell: EditingCellState | null;
  modal: TablesModalState;
  exportPhase: TablesExportPhase;
  setRecords: Dispatch<SetStateAction<TableRecordView[]>>;
  setTotalRecords: Dispatch<SetStateAction<number>>;
  setEditingCell: Dispatch<SetStateAction<EditingCellState | null>>;
  setQueryState: Dispatch<SetStateAction<TableQueryState>>;
  setPopover: Dispatch<SetStateAction<TablesPopoverState>>;
  setModal: Dispatch<SetStateAction<TablesModalState>>;
  setExportPhase: Dispatch<SetStateAction<TablesExportPhase>>;
  setCanvasError: (message: string | null) => void;
  showCanvasInfo: (message: string) => void;
  loadTablesList: (spaceId: SpaceId, signal?: AbortSignal) => Promise<void>;
  refreshTableAndRoster: () => Promise<void>;
}

const NON_INLINE_STRONG_TYPES = new Set<StrongFieldType>([
  'boolean', 'select', 'multi_select', 'stage', 'rating', 'attachment',
  'location', 'date_range', 'relation', 'bi_relation', 'member',
  ...READ_ONLY_STRONG_TYPES,
]);

export function useTableRecordMutations(props: UseTableRecordMutationsOptions) {
  const {
    selectedTableId, effectiveSpaceIdRef, orderedFields, records, editingCell, modal,
    setRecords, setTotalRecords, setEditingCell, setPopover, setModal,
    setCanvasError, showCanvasInfo, loadTablesList, refreshTableAndRoster,
  } = props;

  const createRecordComposingRef = useRef(false);
  const importExport = useTableImportExport(props);

  const mergeUpdatedRecord = useCallback(
    (updated: TableRecordView) => {
      setRecords((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      setModal((prev) =>
        prev.kind === 'detail_sheet' && prev.record.id === updated.id
          ? {
              ...prev,
              record: updated,
              draft: { ...updated.data },
              bodyMarkdown: updated.body_markdown ?? prev.bodyMarkdown,
            }
          : prev,
      );
    },
    [setModal, setRecords],
  );

  const feishuActions = useTableFeishuActions({
    selectedTableId,
    records,
    setRecords,
    mergeUpdatedRecord,
    setCanvasError,
    showCanvasInfo,
  });

  const patchCellValue = useCallback(
    async (
      record: TableRecordView,
      field: TableFieldView,
      value: unknown,
      restoreInlineRaw?: string,
    ): Promise<boolean> => {
      if (!selectedTableId || isComputedField(field)) return false;

      const previousSnapshot = record;
      const optimisticRecord: TableRecordView = {
        ...record,
        data: { ...record.data, [field.key]: value },
      };

      setCanvasError(null);
      mergeUpdatedRecord(optimisticRecord);

      try {
        const updated = await updateTableRecord(selectedTableId, record.id, {
          data: { [field.key]: value },
          expected_version: typeof record.version === 'number' ? record.version : undefined,
        });
        mergeUpdatedRecord(updated);
        return true;
      } catch (err) {
        mergeUpdatedRecord(previousSnapshot);
        if (restoreInlineRaw !== undefined) {
          setEditingCell({ recordId: record.id, fieldKey: field.key, value: restoreInlineRaw });
        }
        setCanvasError(humanizeApiError(err));
        return false;
      }
    },
    [mergeUpdatedRecord, selectedTableId, setCanvasError, setEditingCell],
  );

  const startInlineEdit = useCallback(
    (record: TableRecordView, field: TableFieldView) => {
      if (NON_INLINE_STRONG_TYPES.has(resolveStrongFieldType(field))) return;
      const raw = record.data[field.key];
      setEditingCell({
        recordId: record.id,
        fieldKey: field.key,
        value: raw === undefined || raw === null || typeof raw === 'object' ? '' : String(raw),
      });
    },
    [setEditingCell],
  );

  const updateEditingValue = useCallback(
    (value: string) => setEditingCell((prev) => (prev ? { ...prev, value } : prev)),
    [setEditingCell],
  );

  const cancelInlineEdit = useCallback(() => setEditingCell(null), [setEditingCell]);

  const commitInlineEdit = useCallback(
    async (record: TableRecordView, field: TableFieldView) => {
      const currentValue = editingCell?.value ?? '';
      const coerced = coerceCellValue(field, currentValue);
      if (!coerced.ok) {
        setCanvasError(coerced.error);
        return;
      }
      setEditingCell(null);
      if (coerced.skip) return;
      const prevVal = record.data[field.key] ?? null;
      if (coerced.value === prevVal) return;
      await patchCellValue(record, field, coerced.value, currentValue);
    },
    [editingCell?.value, patchCellValue, setCanvasError, setEditingCell],
  );

  const openCreateRecordDialog = useCallback(
    (prefill?: Record<string, unknown>, parentRecordId?: string | null) => {
      setPopover({ kind: 'none' });
      const initial: Record<string, unknown> = {};
      for (const f of orderedFields) {
        if (isComputedField(f)) continue;
        if (prefill && prefill[f.key] !== undefined) initial[f.key] = prefill[f.key];
        else if (f.field_type === 'boolean') initial[f.key] = false;
        else if (f.field_type === 'multi_select') initial[f.key] = [];
        else initial[f.key] = '';
      }
      setModal({
        kind: 'create_record',
        draft: initial,
        parentRecordId: parentRecordId ?? null,
        phase: 'idle',
        error: null,
      });
    },
    [orderedFields, setModal, setPopover],
  );

  const handleQuickAddRecord = useCallback(
    async (initialData?: Record<string, unknown>, parentRecordId?: string | null) => {
      if (!selectedTableId) return;
      setCanvasError(null);
      const payload: Record<string, unknown> = initialData ? { ...initialData } : {};
      for (const f of orderedFields) {
        if (isComputedField(f) || !f.required || payload[f.key] !== undefined) continue;
        if (f.field_type === 'text') payload[f.key] = '未命名记录';
        else if (f.field_type === 'number') payload[f.key] = 0;
        else if (f.field_type === 'boolean') payload[f.key] = false;
        else if (f.field_type === 'select') {
          const firstChoice = getFieldChoices(f)[0];
          if (firstChoice) payload[f.key] = firstChoice;
        }
      }
      try {
        const created = await createTableRecord(selectedTableId, {
          data: payload,
          ...(parentRecordId ? { parent_record_id: parentRecordId } : {}),
        });
        setRecords((prev) => [...prev, created]);
        setTotalRecords((prev) => prev + 1);
        const firstEditable = orderedFields.find((f) => {
          const s = resolveStrongFieldType(f);
          return s === 'text' || s === 'number';
        });
        if (firstEditable && !initialData && !parentRecordId) startInlineEdit(created, firstEditable);
        if (effectiveSpaceIdRef.current) void loadTablesList(effectiveSpaceIdRef.current);
      } catch (err) {
        setCanvasError(humanizeApiError(err));
      }
    },
    [
      effectiveSpaceIdRef, loadTablesList, orderedFields, selectedTableId,
      setCanvasError, setRecords, setTotalRecords, startInlineEdit,
    ],
  );

  const updateCreateRecordDraft = useCallback(
    (fieldKey: string, nextVal: unknown) => {
      setModal((prev) =>
        prev.kind === 'create_record'
          ? { ...prev, draft: { ...prev.draft, [fieldKey]: nextVal } }
          : prev,
      );
    },
    [setModal],
  );

  const handleCreateRecordSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!selectedTableId || modal.kind !== 'create_record' || modal.phase === 'submitting') return;
      const built = buildRecordWritePayload(orderedFields, modal.draft, { omitNull: true });
      if (!built.ok) {
        setModal((prev) => (prev.kind === 'create_record' ? { ...prev, error: built.error } : prev));
        return;
      }
      const parentRecordId = modal.parentRecordId;
      setModal((prev) =>
        prev.kind === 'create_record' ? { ...prev, phase: 'submitting', error: null } : prev,
      );
      try {
        await createTableRecord(selectedTableId, {
          data: built.data,
          ...(parentRecordId ? { parent_record_id: parentRecordId } : {}),
        });
        setModal({ kind: 'none' });
        await refreshTableAndRoster();
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'create_record'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [modal, orderedFields, refreshTableAndRoster, selectedTableId, setModal],
  );

  const openRecordDetailSheet = useCallback(
    (record: TableRecordView) => {
      setModal({
        kind: 'detail_sheet',
        record,
        draft: { ...record.data },
        bodyMarkdown: record.body_markdown ?? '',
        phase: 'idle',
        error: null,
      });
    },
    [setModal],
  );

  const updateDetailDraft = useCallback(
    (fieldKey: string, nextVal: unknown) => {
      setModal((prev) =>
        prev.kind === 'detail_sheet'
          ? { ...prev, draft: { ...prev.draft, [fieldKey]: nextVal } }
          : prev,
      );
    },
    [setModal],
  );

  const updateDetailBodyMarkdown = useCallback(
    (nextMd: string) => {
      setModal((prev) =>
        prev.kind === 'detail_sheet' ? { ...prev, bodyMarkdown: nextMd } : prev,
      );
    },
    [setModal],
  );

  const handleSaveDetailSheet = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!selectedTableId || modal.kind !== 'detail_sheet' || modal.phase !== 'idle') return;
      const { record, draft, bodyMarkdown } = modal;
      const built = buildRecordWritePayload(orderedFields, draft);
      if (!built.ok) {
        setModal((prev) => (prev.kind === 'detail_sheet' ? { ...prev, error: built.error } : prev));
        return;
      }
      setModal((prev) =>
        prev.kind === 'detail_sheet' ? { ...prev, phase: 'saving', error: null } : prev,
      );
      try {
        const updated = await updateTableRecord(selectedTableId, record.id, {
          data: built.data,
          body_markdown: bodyMarkdown,
          expected_version: typeof record.version === 'number' ? record.version : undefined,
        });
        mergeUpdatedRecord(updated);
        setModal((prev) => (prev.kind === 'detail_sheet' ? { ...prev, phase: 'idle' } : prev));
        showCanvasInfo('记录已保存');
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'detail_sheet'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [mergeUpdatedRecord, modal, orderedFields, selectedTableId, setModal, showCanvasInfo],
  );

  const handleDeleteDetailRecord = useCallback(async () => {
    if (!selectedTableId || modal.kind !== 'detail_sheet' || modal.phase !== 'idle') return;
    const recordId = modal.record.id;
    setModal((prev) =>
      prev.kind === 'detail_sheet' ? { ...prev, phase: 'deleting', error: null } : prev,
    );
    try {
      await deleteTableRecord(selectedTableId, recordId);
      setModal({ kind: 'none' });
      showCanvasInfo('记录已删除');
      await refreshTableAndRoster();
    } catch (err) {
      setModal((prev) =>
        prev.kind === 'detail_sheet'
          ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
          : prev,
      );
    }
  }, [modal, refreshTableAndRoster, selectedTableId, setModal, showCanvasInfo]);

  return {
    patchCellValue,
    ...feishuActions,
    startInlineEdit,
    updateEditingValue,
    cancelInlineEdit,
    commitInlineEdit,
    openCreateRecordDialog,
    handleQuickAddRecord,
    updateCreateRecordDraft,
    handleCreateRecordSubmit,
    createRecordComposingRef,
    openRecordDetailSheet,
    updateDetailDraft,
    updateDetailBodyMarkdown,
    handleSaveDetailSheet,
    handleDeleteDetailRecord,
    ...importExport,
  };
}
