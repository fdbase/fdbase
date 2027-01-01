import {
  useCallback,
  useRef,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from 'react';
import {
  ApiRequestError,
  exportTableObsidianMarkdown,
  humanizeApiError,
} from '../../api/client';
import { exportTableCsv, importTableRecords } from '../../api/endpoints';
import type {
  TableDetail,
  TableFieldView,
  TableId,
  TableObsidianExportResponse,
  TableRecordView,
} from '../../api/types';
import {
  buildRecordMarkdownProjection,
  parseImportText,
} from './tableContract';
import type {
  TableQueryState,
  TablesExportPhase,
  TablesModalState,
  TablesPopoverState,
} from './tablesStateTypes';

export interface UseTableImportExportOptions {
  selectedTableId: TableId | null;
  tableDetail: TableDetail | null;
  orderedFields: TableFieldView[];
  records: TableRecordView[];
  modal: TablesModalState;
  exportPhase: TablesExportPhase;
  setQueryState: Dispatch<SetStateAction<TableQueryState>>;
  setPopover: Dispatch<SetStateAction<TablesPopoverState>>;
  setModal: Dispatch<SetStateAction<TablesModalState>>;
  setExportPhase: Dispatch<SetStateAction<TablesExportPhase>>;
  setCanvasError: (message: string | null) => void;
  showCanvasInfo: (message: string) => void;
  refreshTableAndRoster: () => Promise<void>;
}

export function useTableImportExport({
  selectedTableId,
  tableDetail,
  orderedFields,
  records,
  modal,
  exportPhase,
  setQueryState,
  setPopover,
  setModal,
  setExportPhase,
  setCanvasError,
  showCanvasInfo,
  refreshTableAndRoster,
}: UseTableImportExportOptions) {
  const importComposingRef = useRef(false);

  const openImportDialog = useCallback(() => {
    setPopover({ kind: 'none' });
    setModal({ kind: 'import', text: '', phase: 'idle', error: null });
  }, [setModal, setPopover]);

  const updateImportText = useCallback(
    (text: string) => setModal((prev) => (prev.kind === 'import' ? { ...prev, text } : prev)),
    [setModal],
  );

  const handleImportSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!selectedTableId || modal.kind !== 'import' || modal.phase === 'submitting') return;
      const rawText = modal.text;
      setModal((prev) =>
        prev.kind === 'import' ? { ...prev, phase: 'submitting', error: null } : prev,
      );
      try {
        const parsedRows = parseImportText(rawText, orderedFields);
        const res = await importTableRecords(selectedTableId, { records: parsedRows });
        setModal({ kind: 'none' });
        setQueryState((prev) => ({ ...prev, pageOffset: 0 }));
        showCanvasInfo(`已成功导入 ${res.inserted} 条记录`);
        await refreshTableAndRoster();
      } catch (err) {
        const message =
          err instanceof Error && !('status' in err) ? err.message : humanizeApiError(err);
        setModal((prev) =>
          prev.kind === 'import' ? { ...prev, phase: 'idle', error: message } : prev,
        );
      }
    },
    [modal, orderedFields, refreshTableAndRoster, selectedTableId, setModal, setQueryState, showCanvasInfo],
  );

  const handleExportCsv = useCallback(async () => {
    if (!selectedTableId || !tableDetail || exportPhase !== 'idle') return;
    setPopover({ kind: 'none' });
    setExportPhase('exporting_csv');
    setCanvasError(null);
    try {
      await exportTableCsv(
        selectedTableId,
        `${tableDetail.table.slug || tableDetail.table.name}.csv`,
      );
      showCanvasInfo('CSV 导出已开始');
    } catch (err) {
      setCanvasError(humanizeApiError(err));
    } finally {
      setExportPhase('idle');
    }
  }, [exportPhase, selectedTableId, setCanvasError, setExportPhase, setPopover, showCanvasInfo, tableDetail]);

  const exportObsidianMarkdown = useCallback(async (): Promise<TableObsidianExportResponse | null> => {
    if (!selectedTableId || !tableDetail || exportPhase !== 'idle') return null;
    setPopover({ kind: 'none' });
    setExportPhase('exporting_obsidian');
    setCanvasError(null);
    try {
      let result: TableObsidianExportResponse;
      try {
        result = await exportTableObsidianMarkdown(selectedTableId);
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 404) {
          result = {
            table_id: tableDetail.table.id,
            table_slug: tableDetail.table.slug,
            table_name: tableDetail.table.name,
            files: records.map((rec) =>
              buildRecordMarkdownProjection(tableDetail.table, orderedFields, rec),
            ),
          };
        } else {
          throw err;
        }
      }
      const bundleContent =
        result.files.length === 1
          ? result.files[0].markdown
          : result.files.map((f) => `<!-- file: ${f.filename} -->\n${f.markdown}`).join('\n\n');
      const blob = new Blob([bundleContent], { type: 'text/markdown;charset=utf-8' });
      const objectUrl = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = objectUrl;
        link.download = `${tableDetail.table.slug || tableDetail.table.name || 'table'}-obsidian.md`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } finally {
        window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
      }
      showCanvasInfo('Obsidian Markdown 导出已开始');
      return result;
    } catch (err) {
      setCanvasError(humanizeApiError(err));
      return null;
    } finally {
      setExportPhase('idle');
    }
  }, [exportPhase, orderedFields, records, selectedTableId, setCanvasError, setExportPhase, setPopover, showCanvasInfo, tableDetail]);

  return {
    openImportDialog,
    updateImportText,
    handleImportSubmit,
    importComposingRef,
    handleExportCsv,
    exportObsidianMarkdown,
  };
}
