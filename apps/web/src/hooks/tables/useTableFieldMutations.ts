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
  StrongFieldType,
  TableFieldView,
  TableId,
} from '../../api/types';
import {
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  getFieldChoices,
  mergeFieldOptionsJson,
  resolveStrongFieldType,
  toBaseFieldType,
  type FieldOptionsDraftPatch,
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

function extractOptionsPatchFromField(field: TableFieldView): FieldOptionsDraftPatch {
  const opts = field.options_json ?? {};
  const str = (k: string) => (typeof opts[k] === 'string' ? (opts[k] as string) : undefined);
  const num = (k: string) => (typeof opts[k] === 'number' ? (opts[k] as number) : undefined);
  const bool = (k: string) => (typeof opts[k] === 'boolean' ? (opts[k] as boolean) : undefined);
  const sourceFields = Array.isArray(opts.source_fields)
    ? opts.source_fields.filter((x): x is string => typeof x === 'string')
    : undefined;

  return {
    choices: getFieldChoices(field).join(', '),
    currency_code: str('currency_code'),
    precision: num('precision'),
    min: num('min'),
    max: num('max'),
    show_percent: bool('show_percent'),
    icon: str('icon'),
    format: str('format'),
    target_table_id: str('target_table_id'),
    reverse_field_key: str('reverse_field_key'),
    display_field: str('display_field'),
    multiple: bool('multiple'),
    relation_field: str('relation_field'),
    target_field: str('target_field'),
    agg: str('agg'),
    expression: str('expression'),
    prefix: str('prefix'),
    suffix: str('suffix'),
    digits: num('digits'),
    include_date: bool('include_date'),
    label: str('label'),
    color: str('color'),
    action_type: str('action_type'),
    workflow_id: str('workflow_id'),
    webhook_url: str('webhook_url'),
    url_template: str('url_template'),
    target_field_key: str('target_field_key'),
    prompt: str('prompt'),
    source_fields: sourceFields,
    auto_run: bool('auto_run'),
    output_format: str('output_format'),
  };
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
      strongType: 'text',
      optionsPatch: {
        choices: '',
        currency_code: 'CNY',
        precision: 2,
        min: 0,
        max: 100,
        show_percent: true,
        icon: 'star',
        format: 'code128',
        digits: 4,
        include_date: false,
        action_type: 'open_url',
        output_format: 'text',
        agg: 'count',
      },
      required: false,
      phase: 'idle',
      error: null,
    });
  }, [setModal, setPopover]);

  const openEditFieldDialog = useCallback(
    (field: TableFieldView) => {
      setPopover({ kind: 'none' });
      const strongType = resolveStrongFieldType(field);
      setModal({
        kind: 'field',
        mode: { kind: 'edit', field },
        name: field.name,
        strongType,
        optionsPatch: extractOptionsPatchFromField(field),
        required: field.required,
        phase: 'idle',
        error: null,
      });
    },
    [setModal, setPopover],
  );

  const updateFieldDialog = useCallback(
    (
      patch: Partial<{
        name: string;
        strongType: StrongFieldType;
        optionsPatch: FieldOptionsDraftPatch;
        required: boolean;
      }>,
    ) => {
      setModal((prev) => {
        if (prev.kind !== 'field') return prev;
        return {
          ...prev,
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.strongType !== undefined ? { strongType: patch.strongType } : {}),
          ...(patch.required !== undefined ? { required: patch.required } : {}),
          ...(patch.optionsPatch !== undefined
            ? { optionsPatch: { ...prev.optionsPatch, ...patch.optionsPatch } }
            : {}),
        };
      });
    },
    [setModal],
  );

  const handleSaveFieldSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      if (
        !selectedTableId ||
        modal.kind !== 'field' ||
        !modal.name.trim() ||
        modal.phase === 'submitting'
      ) {
        return;
      }
      const { mode, name, strongType, optionsPatch, required } = modal;
      setModal((prev) =>
        prev.kind === 'field' ? { ...prev, phase: 'submitting', error: null } : prev,
      );
      try {
        const existingOptions = mode.kind === 'edit' ? mode.field.options_json : undefined;
        const baseFieldType = toBaseFieldType(strongType);
        const mergedOptions = mergeFieldOptionsJson(
          existingOptions,
          strongType,
          optionsPatch,
        );
        if (mode.kind === 'create') {
          await createTableField(selectedTableId, {
            name: name.trim(),
            field_type: baseFieldType,
            required,
            options_json: mergedOptions,
            width_px: 180,
          });
        } else {
          await updateTableField(selectedTableId, mode.field.id, {
            name: name.trim(),
            field_type: baseFieldType,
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
