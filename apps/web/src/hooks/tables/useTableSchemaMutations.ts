import {
  useCallback,
  useRef,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from 'react';
import { humanizeApiError } from '../../api/client';
import { createTable, deleteTable, updateTable } from '../../api/endpoints';
import type {
  FieldId,
  SpaceId,
  TableDetail,
  TableId,
  TableSummary,
} from '../../api/types';
import { STARTER_PRESETS, type StarterPreset } from './tableContract';
import type {
  TableQueryState,
  TablesModalState,
  TablesPopoverState,
} from './tablesStateTypes';
import { useTableFieldMutations } from './useTableFieldMutations';

export interface UseTableSchemaMutationsOptions {
  effectiveSpaceId: SpaceId;
  selectedTableId: TableId | null;
  modal: TablesModalState;
  columnWidths: Record<FieldId, number>;
  setActiveSpaceId: Dispatch<SetStateAction<SpaceId>>;
  setTableDetail: Dispatch<SetStateAction<TableDetail | null>>;
  setQueryState: Dispatch<SetStateAction<TableQueryState>>;
  setColumnWidths: Dispatch<SetStateAction<Record<FieldId, number>>>;
  setResizingFieldId: Dispatch<SetStateAction<FieldId | null>>;
  setPopover: Dispatch<SetStateAction<TablesPopoverState>>;
  setModal: Dispatch<SetStateAction<TablesModalState>>;
  setCanvasError: (message: string | null) => void;
  loadTablesList: (spaceId: SpaceId, signal?: AbortSignal) => Promise<void>;
  refreshTableAndRoster: () => Promise<void>;
  onSelectTable: (id: TableId | null) => void;
}

export function useTableSchemaMutations(props: UseTableSchemaMutationsOptions) {
  const {
    effectiveSpaceId,
    selectedTableId,
    modal,
    setActiveSpaceId,
    setTableDetail,
    setPopover,
    setModal,
    loadTablesList,
    onSelectTable,
  } = props;

  const createTableComposingRef = useRef(false);
  const renameTableComposingRef = useRef(false);

  const fieldMutations = useTableFieldMutations({
    selectedTableId: props.selectedTableId,
    modal: props.modal,
    columnWidths: props.columnWidths,
    setQueryState: props.setQueryState,
    setColumnWidths: props.setColumnWidths,
    setResizingFieldId: props.setResizingFieldId,
    setPopover: props.setPopover,
    setModal: props.setModal,
    setCanvasError: props.setCanvasError,
    refreshTableAndRoster: props.refreshTableAndRoster,
  });

  const openCreateTableDialog = useCallback(() => {
    setModal({
      kind: 'create_table',
      spaceId: effectiveSpaceId,
      name: '',
      desc: '',
      preset: 'blank',
      phase: 'idle',
      error: null,
    });
  }, [effectiveSpaceId, setModal]);

  const handleSelectPreset = useCallback(
    (preset: StarterPreset) => {
      setModal((prev) => {
        if (prev.kind !== 'create_table') return prev;
        const shouldReplaceName =
          !prev.name.trim() ||
          STARTER_PRESETS.some((p) => p.defaultName === prev.name.trim());
        return {
          ...prev,
          preset: preset.key,
          name: shouldReplaceName
            ? preset.key === 'blank'
              ? ''
              : preset.defaultName
            : prev.name,
        };
      });
    },
    [setModal],
  );

  const updateCreateTableField = useCallback(
    (field: 'spaceId' | 'name' | 'desc', value: string) => {
      setModal((prev) =>
        prev.kind === 'create_table' ? { ...prev, [field]: value } : prev,
      );
    },
    [setModal],
  );

  const handleCreateTableSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (modal.kind !== 'create_table') return;
      const targetSpace = modal.spaceId || effectiveSpaceId;
      if (!targetSpace || !modal.name.trim() || modal.phase === 'submitting') return;
      const { name, desc, preset: presetKey } = modal;
      setModal((prev) =>
        prev.kind === 'create_table'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const preset = STARTER_PRESETS.find((p) => p.key === presetKey);
        const created = await createTable({
          space_id: targetSpace,
          name: name.trim(),
          description: desc.trim() || null,
          fields: preset?.fields ?? null,
        });
        setModal({ kind: 'none' });
        if (targetSpace !== effectiveSpaceId) setActiveSpaceId(targetSpace);
        await loadTablesList(targetSpace);
        onSelectTable(created.table.id);
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'create_table'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [effectiveSpaceId, loadTablesList, modal, onSelectTable, setActiveSpaceId, setModal],
  );

  const openRenameTableDialog = useCallback(
    (tbl: TableSummary) => {
      setPopover({ kind: 'none' });
      setModal({
        kind: 'rename_table',
        target: tbl,
        name: tbl.name,
        desc: tbl.description,
        phase: 'idle',
        error: null,
      });
    },
    [setModal, setPopover],
  );

  const updateRenameTableField = useCallback(
    (field: 'name' | 'desc', value: string) => {
      setModal((prev) =>
        prev.kind === 'rename_table' ? { ...prev, [field]: value } : prev,
      );
    },
    [setModal],
  );

  const handleRenameTableSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (modal.kind !== 'rename_table' || !modal.name.trim() || modal.phase === 'submitting') {
        return;
      }
      const { target, name, desc } = modal;
      setModal((prev) =>
        prev.kind === 'rename_table'
          ? { ...prev, phase: 'submitting', error: null }
          : prev,
      );
      try {
        const updated = await updateTable(target.id, {
          name: name.trim(),
          description: desc.trim(),
        });
        setModal({ kind: 'none' });
        setTableDetail((prev) =>
          prev && prev.table.id === updated.id ? { ...prev, table: updated } : prev,
        );
        if (effectiveSpaceId) await loadTablesList(effectiveSpaceId);
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'rename_table'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [effectiveSpaceId, loadTablesList, modal, setModal, setTableDetail],
  );

  const openDeleteTableDialog = useCallback(
    (tbl: TableSummary) => {
      setPopover({ kind: 'none' });
      setModal({ kind: 'delete_table', target: tbl, phase: 'idle', error: null });
    },
    [setModal, setPopover],
  );

  const handleDeleteTableConfirm = useCallback(async () => {
    if (modal.kind !== 'delete_table' || modal.phase === 'submitting') return;
    const targetId = modal.target.id;
    setModal((prev) =>
      prev.kind === 'delete_table'
        ? { ...prev, phase: 'submitting', error: null }
        : prev,
    );
    try {
      await deleteTable(targetId);
      const wasSelected = selectedTableId === targetId;
      setModal({ kind: 'none' });
      if (wasSelected) onSelectTable(null);
      if (effectiveSpaceId) await loadTablesList(effectiveSpaceId);
    } catch (err) {
      setModal((prev) =>
        prev.kind === 'delete_table'
          ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
          : prev,
      );
    }
  }, [effectiveSpaceId, loadTablesList, modal, onSelectTable, selectedTableId, setModal]);

  return {
    openCreateTableDialog,
    handleSelectPreset,
    updateCreateTableField,
    handleCreateTableSubmit,
    createTableComposingRef,
    openRenameTableDialog,
    updateRenameTableField,
    handleRenameTableSubmit,
    renameTableComposingRef,
    openDeleteTableDialog,
    handleDeleteTableConfirm,
    ...fieldMutations,
  };
}
