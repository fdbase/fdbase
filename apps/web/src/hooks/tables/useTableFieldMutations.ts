import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type SetStateAction,
} from 'react';
import { humanizeApiError } from '../../api/client';
import {
  createTableField,
  deleteTableField,
  updateTableField,
} from '../../api/endpoints';
import type {
  FieldId,
  FieldType,
  TableFieldView,
  TableId,
} from '../../api/types';
import {
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  getFieldChoices,
  mergeFieldOptionsJson,
} from './tableContract';
import type {
  TableQueryState,
  TablesModalState,
  TablesPopoverState,
} from './tablesStateTypes';

export interface UseTableFieldMutationsOptions {
  selectedTableId: TableId | null;
  modal: TablesModalState;
  columnWidths: Record<FieldId, number>;
  setQueryState: Dispatch<SetStateAction<TableQueryState>>;
  setColumnWidths: Dispatch<SetStateAction<Record<FieldId, number>>>;
  setResizingFieldId: Dispatch<SetStateAction<FieldId | null>>;
  setPopover: Dispatch<SetStateAction<TablesPopoverState>>;
  setModal: Dispatch<SetStateAction<TablesModalState>>;
  setCanvasError: (message: string | null) => void;
  refreshTableAndRoster: () => Promise<void>;
}

export function useTableFieldMutations({
  selectedTableId,
  modal,
  columnWidths,
  setQueryState,
  setColumnWidths,
  setResizingFieldId,
  setPopover,
  setModal,
  setCanvasError,
  refreshTableAndRoster,
}: UseTableFieldMutationsOptions) {
  const fieldComposingRef = useRef(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const openCreateFieldDialog = useCallback(() => {
    setPopover({ kind: 'none' });
    setModal({
      kind: 'field',
      mode: { kind: 'create' },
      name: '',
      fieldType: 'text',
      choices: '',
      required: false,
      phase: 'idle',
      error: null,
    });
  }, [setModal, setPopover]);

  const openEditFieldDialog = useCallback(
    (field: TableFieldView) => {
      setPopover({ kind: 'none' });
      setModal({
        kind: 'field',
        mode: { kind: 'edit', field },
        name: field.name,
        fieldType: field.field_type,
        choices: getFieldChoices(field).join(', '),
        required: field.required,
        phase: 'idle',
        error: null,
      });
    },
    [setModal, setPopover],
  );

  const updateFieldDialog = useCallback(
    (patch: Partial<{ name: string; fieldType: FieldType; choices: string; required: boolean }>) => {
      setModal((prev) => (prev.kind === 'field' ? { ...prev, ...patch } : prev));
    },
    [setModal],
  );

  const handleSaveFieldSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (!selectedTableId || modal.kind !== 'field' || !modal.name.trim() || modal.phase === 'submitting') {
        return;
      }
      const { mode, name, fieldType, choices, required } = modal;
      setModal((prev) =>
        prev.kind === 'field' ? { ...prev, phase: 'submitting', error: null } : prev,
      );
      try {
        const existingOptions = mode.kind === 'edit' ? mode.field.options_json : undefined;
        const mergedOptions = mergeFieldOptionsJson(existingOptions, fieldType, choices);
        if (mode.kind === 'create') {
          await createTableField(selectedTableId, {
            name: name.trim(),
            field_type: fieldType,
            required,
            options_json: mergedOptions,
            width_px: 180,
          });
        } else {
          await updateTableField(selectedTableId, mode.field.id, {
            name: name.trim(),
            field_type: fieldType,
            required,
            options_json: mergedOptions,
          });
        }
        setModal({ kind: 'none' });
        await refreshTableAndRoster();
      } catch (err) {
        setModal((prev) =>
          prev.kind === 'field'
            ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
            : prev,
        );
      }
    },
    [modal, refreshTableAndRoster, selectedTableId, setModal],
  );

  const openDeleteFieldDialog = useCallback(
    (field: TableFieldView) => {
      setPopover({ kind: 'none' });
      setModal({ kind: 'delete_field', target: field, phase: 'idle', error: null });
    },
    [setModal, setPopover],
  );

  const handleDeleteFieldConfirm = useCallback(async () => {
    if (!selectedTableId || modal.kind !== 'delete_field' || modal.phase === 'submitting') {
      return;
    }
    const target = modal.target;
    setModal((prev) =>
      prev.kind === 'delete_field' ? { ...prev, phase: 'submitting', error: null } : prev,
    );
    try {
      await deleteTableField(selectedTableId, target.id);
      setQueryState((prev) => ({
        ...prev,
        sortField: prev.sortField === target.key ? '' : prev.sortField,
        filterGroup: {
          ...prev.filterGroup,
          conditions: prev.filterGroup.conditions.filter((c) => c.fieldKey !== target.key),
        },
      }));
      setModal({ kind: 'none' });
      await refreshTableAndRoster();
    } catch (err) {
      setModal((prev) =>
        prev.kind === 'delete_field'
          ? { ...prev, phase: 'idle', error: humanizeApiError(err) }
          : prev,
      );
    }
  }, [modal, refreshTableAndRoster, selectedTableId, setModal, setQueryState]);

  const handleStartResize = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>, field: TableFieldView) => {
      e.preventDefault();
      e.stopPropagation();
      if (!selectedTableId) return;

      resizeCleanupRef.current?.();
      const startX = e.clientX;
      const startWidth = columnWidths[field.id] ?? field.width_px ?? 180;
      let latestWidth = startWidth;
      setResizingFieldId(field.id);

      const onMouseMove = (moveEvent: MouseEvent) => {
        const delta = moveEvent.clientX - startX;
        latestWidth = Math.max(
          MIN_COL_WIDTH,
          Math.min(MAX_COL_WIDTH, Math.round(startWidth + delta)),
        );
        setColumnWidths((prev) => ({ ...prev, [field.id]: latestWidth }));
      };

      const cleanup = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
        if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
        setResizingFieldId(null);
      };

      const onMouseUp = () => {
        cleanup();
        if (latestWidth !== startWidth) {
          void updateTableField(selectedTableId, field.id, { width_px: latestWidth }).catch(
            (err) => {
              setCanvasError(humanizeApiError(err));
              setColumnWidths((prev) => ({ ...prev, [field.id]: startWidth }));
            },
          );
        }
      };

      resizeCleanupRef.current = cleanup;
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [columnWidths, selectedTableId, setCanvasError, setColumnWidths, setResizingFieldId],
  );

  return {
    openCreateFieldDialog,
    openEditFieldDialog,
    updateFieldDialog,
    handleSaveFieldSubmit,
    fieldComposingRef,
    openDeleteFieldDialog,
    handleDeleteFieldConfirm,
    handleStartResize,
  };
}
