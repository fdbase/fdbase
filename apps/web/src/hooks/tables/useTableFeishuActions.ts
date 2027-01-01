import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { humanizeApiError } from '../../api/client';
import {
  aiFillRecord,
  batchAiFillRecords,
  triggerTableButton,
  updateTableRecord,
} from '../../api/endpoints';
import type { TableFieldView, TableId, TableRecordView } from '../../api/types';

export interface UseTableFeishuActionsOptions {
  selectedTableId: TableId | null;
  records: TableRecordView[];
  setRecords: Dispatch<SetStateAction<TableRecordView[]>>;
  mergeUpdatedRecord: (updated: TableRecordView) => void;
  setCanvasError: (message: string | null) => void;
  showCanvasInfo: (message: string) => void;
}

export function useTableFeishuActions({
  selectedTableId,
  records,
  setRecords,
  mergeUpdatedRecord,
  setCanvasError,
  showCanvasInfo,
}: UseTableFeishuActionsOptions) {
  const handleTriggerButton = useCallback(
    async (record: TableRecordView, field: TableFieldView) => {
      if (!selectedTableId) return;
      setCanvasError(null);
      try {
        const res = await triggerTableButton(selectedTableId, record.id, field.key, {});
        if (res.record) mergeUpdatedRecord(res.record);
        if (res.resolved_url) {
          const url = res.resolved_url.trim();
          if (/^https?:\/\//i.test(url) || (url.startsWith('/') && !url.startsWith('//'))) {
            window.open(url, '_blank', 'noopener,noreferrer');
          }
        }
        showCanvasInfo(res.message || `已执行「${field.name}」`);
      } catch (err) {
        setCanvasError(humanizeApiError(err));
      }
    },
    [mergeUpdatedRecord, selectedTableId, setCanvasError, showCanvasInfo],
  );

  const handleAiFillCell = useCallback(
    async (record: TableRecordView, field: TableFieldView) => {
      if (!selectedTableId) return;
      setCanvasError(null);
      try {
        const res = await aiFillRecord(selectedTableId, record.id, field.key);
        mergeUpdatedRecord(res.record);
        showCanvasInfo(`AI 已填充「${field.name}」`);
      } catch (err) {
        setCanvasError(humanizeApiError(err));
      }
    },
    [mergeUpdatedRecord, selectedTableId, setCanvasError, showCanvasInfo],
  );

  const handleBatchAiFill = useCallback(
    async (field: TableFieldView) => {
      if (!selectedTableId || records.length === 0) return;
      setCanvasError(null);
      const ids = records.slice(0, 50).map((r) => r.id);
      try {
        const res = await batchAiFillRecords(selectedTableId, field.key, { record_ids: ids });
        if (res.updated.length > 0) {
          const byId = new Map(res.updated.map((r) => [r.id, r]));
          setRecords((prev) => prev.map((r) => byId.get(r.id) ?? r));
        }
        showCanvasInfo(
          `AI 批量填充「${field.name}」完成：成功 ${res.updated.length} 条${res.failed.length > 0 ? `，失败 ${res.failed.length} 条` : ''}`,
        );
      } catch (err) {
        setCanvasError(humanizeApiError(err));
      }
    },
    [records, selectedTableId, setCanvasError, setRecords, showCanvasInfo],
  );

  const handleClearParentRecord = useCallback(
    async (record: TableRecordView) => {
      if (!selectedTableId || !record.parent_record_id) return;
      setCanvasError(null);
      try {
        const updated = await updateTableRecord(selectedTableId, record.id, {
          data: {},
          clear_parent: true,
          expected_version: typeof record.version === 'number' ? record.version : undefined,
        });
        mergeUpdatedRecord(updated);
        showCanvasInfo('已移出父子层级');
      } catch (err) {
        setCanvasError(humanizeApiError(err));
      }
    },
    [mergeUpdatedRecord, selectedTableId, setCanvasError, showCanvasInfo],
  );

  return {
    handleTriggerButton,
    handleAiFillCell,
    handleBatchAiFill,
    handleClearParentRecord,
  };
}
