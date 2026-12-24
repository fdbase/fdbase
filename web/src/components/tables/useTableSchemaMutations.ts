import { useState, type Dispatch, type SetStateAction } from "react";

import { api } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { useI18n } from "@/lib/i18n";
import {
  deriveIdentifierFromName,
  isValidTableSlug,
  type ColumnSummaryFn,
  type NormalizedTableViewConfig,
} from "@/lib/tables-ux";
import type { TableField, TableFieldType, TableSummary } from "@/types";

import { saveLocalColumnWidths } from "./table-diff-utils";

interface UseTableSchemaMutationsArgs {
  selectedSpaceSlug: string;
  selectedTableId: string;
  setTables: Dispatch<SetStateAction<TableSummary[]>>;
  setTableDetail: Dispatch<SetStateAction<TableSummary | null>>;
  fields: TableField[];
  setFields: Dispatch<SetStateAction<TableField[]>>;
  orderedFields: TableField[];
  setViewConfig: Dispatch<SetStateAction<NormalizedTableViewConfig>>;
  setError: Dispatch<SetStateAction<string | null>>;
  loadTablesForSpace: (slug: string, preferTableId?: string) => void;
  loadSelectedTableData: (tableId: string, opts?: { recordsOnly?: boolean }) => void;
  t: ReturnType<typeof useI18n>["t"];
  td: ReturnType<typeof useDataT>;
}

export function useTableSchemaMutations({
  selectedSpaceSlug,
  selectedTableId,
  setTables,
  setTableDetail,
  fields,
  setFields,
  orderedFields,
  setViewConfig,
  setError,
  loadTablesForSpace,
  loadSelectedTableData,
  t,
  td,
}: UseTableSchemaMutationsArgs) {
  const [renameTableOpen, setRenameTableOpen] = useState(false);
  const [renameTableDraft, setRenameTableDraft] = useState("");
  const [renamingTable, setRenamingTable] = useState(false);

  const [createTableOpen, setCreateTableOpen] = useState(false);
  const [newTableSlug, setNewTableSlug] = useState("");
  const [newTableName, setNewTableName] = useState("");
  const [newTableDesc, setNewTableDesc] = useState("");
  const [creatingTable, setCreatingTable] = useState(false);
  const [createTableErr, setCreateTableErr] = useState<string | null>(null);
  const [deleteTableOpen, setDeleteTableOpen] = useState(false);
  const [deletingTable, setDeletingTable] = useState(false);

  const [fieldModalOpen, setFieldModalOpen] = useState(false);
  const [editingField, setEditingField] = useState<TableField | null>(null);
  const [savingField, setSavingField] = useState(false);
  const [fieldModalErr, setFieldModalErr] = useState<string | null>(null);
  const [pendingDeleteField, setPendingDeleteField] = useState<TableField | null>(null);
  const [deletingField, setDeletingField] = useState(false);

  async function handleCreateTable() {
    const name = newTableName.trim();
    const rawSlug = newTableSlug.trim();
    if (!name) {
      setCreateTableErr(td("tables.ext.tableNameRequired"));
      return;
    }
    const slug = rawSlug || deriveIdentifierFromName(name, "slug");
    if (rawSlug && !isValidTableSlug(rawSlug)) {
      setCreateTableErr(td("tables.ext.tableSlugInvalid"));
      return;
    }
    setCreatingTable(true);
    setCreateTableErr(null);
    try {
      const created = await api.createTable(selectedSpaceSlug, {
        slug,
        name,
        description: newTableDesc.trim(),
      });
      setCreateTableOpen(false);
      setNewTableSlug("");
      setNewTableName("");
      setNewTableDesc("");
      toneToast.success(t("tables.tableCreatedToast", { name: created.name || name }));
      loadTablesForSpace(selectedSpaceSlug, created.id);
    } catch (err) {
      setCreateTableErr(formatHumanError(err, t, "tables.tableCreateFailed").message);
    } finally {
      setCreatingTable(false);
    }
  }

  async function handleRenameTable() {
    if (!selectedTableId || renamingTable) return;
    const trimmed = renameTableDraft.trim();
    if (!trimmed) return;
    setRenamingTable(true);
    try {
      const updated = await apiData.updateTable(selectedTableId, { name: trimmed });
      setTableDetail(updated);
      setTables((prev) =>
        prev.map((tb) => (tb.id === updated.id ? { ...tb, name: updated.name } : tb)),
      );
      setRenameTableOpen(false);
      toneToast.success(td("tables.ext.tableRenamedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setRenamingTable(false);
    }
  }

  async function handleDeleteTable() {
    if (!selectedTableId || deletingTable) return;
    setDeletingTable(true);
    setError(null);
    try {
      await apiData.deleteTable(selectedTableId);
      setDeleteTableOpen(false);
      toneToast.success(td("tables.ext.tableDeletedToast"));
      loadTablesForSpace(selectedSpaceSlug);
    } catch (err) {
      setError(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setDeletingTable(false);
    }
  }

  async function handleCreateField(payload: {
    field_key: string;
    name: string;
    type: TableFieldType;
    options: Record<string, unknown>;
    sensitive: boolean;
  }) {
    if (!selectedTableId) return;
    setSavingField(true);
    setFieldModalErr(null);
    try {
      await api.createTableField(selectedTableId, payload);
      setFieldModalOpen(false);
      toneToast.success(t("tables.fieldCreatedToast", { name: payload.name }));
      loadSelectedTableData(selectedTableId);
    } catch (err) {
      setFieldModalErr(formatHumanError(err, t, "tables.fieldCreateFailed").message);
      throw err;
    } finally {
      setSavingField(false);
    }
  }

  async function handleUpdateField(
    fieldId: string,
    payload: {
      name: string;
      type?: TableFieldType;
      options: Record<string, unknown>;
      merge_options?: boolean;
      sensitive: boolean;
    },
  ) {
    if (!selectedTableId) return;
    setSavingField(true);
    setFieldModalErr(null);
    try {
      await apiData.updateTableField(selectedTableId, fieldId, payload);
      setFieldModalOpen(false);
      setEditingField(null);
      toneToast.success(td("tables.ext.fieldUpdatedToast"));
      loadSelectedTableData(selectedTableId);
    } catch (err) {
      setFieldModalErr(formatHumanError(err, t, "tables.fieldCreateFailed").message);
    } finally {
      setSavingField(false);
    }
  }

  async function handleConfirmDeleteField(field: TableField, force: boolean) {
    if (!selectedTableId || deletingField) return;
    setDeletingField(true);
    setError(null);
    try {
      await apiData.deleteTableField(selectedTableId, field.id, force);
      setPendingDeleteField(null);
      toneToast.success(td("tables.ext.fieldDeletedToast"));
      loadSelectedTableData(selectedTableId);
    } catch (err) {
      setError(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setDeletingField(false);
    }
  }

  async function handleToggleFieldIndex(fieldId: string, enable: boolean) {
    if (!selectedTableId) return;
    setSavingField(true);
    try {
      const res = await apiData.toggleTableFieldIndex(selectedTableId, fieldId, enable);
      setFields((prev) => prev.map((f) => (f.id === fieldId ? { ...f, indexed: res.indexed } : f)));
      setEditingField((prev) =>
        prev && prev.id === fieldId ? { ...prev, indexed: res.indexed } : prev,
      );
      toneToast.success(td("tables.ext.fieldIndexedToast"));
    } catch (err) {
      setFieldModalErr(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setSavingField(false);
    }
  }

  function handleMoveField(fieldKey: string, delta: -1 | 1) {
    const keys = orderedFields.map((f) => f.field_key);
    const idx = keys.indexOf(fieldKey);
    const nextIdx = idx + delta;
    if (idx < 0 || nextIdx < 0 || nextIdx >= keys.length) return;
    const swapped = [...keys];
    [swapped[idx], swapped[nextIdx]] = [swapped[nextIdx]!, swapped[idx]!];
    setViewConfig((prev) => ({ ...prev, field_order: swapped }));
    if (selectedTableId) {
      const idByKey = new Map(fields.map((f) => [f.field_key, f.id]));
      const fieldIds = swapped.map((k) => idByKey.get(k)).filter((id): id is string => Boolean(id));
      if (fieldIds.length === fields.length) {
        void apiData.reorderTableFields(selectedTableId, fieldIds).catch(() => {});
      }
    }
  }

  function handleChangeColumnWidth(fieldKey: string, width: number) {
    setViewConfig((prev) => {
      const nextWidths = { ...prev.column_widths, [fieldKey]: width };
      saveLocalColumnWidths(selectedTableId, nextWidths);
      return { ...prev, column_widths: nextWidths };
    });
  }

  function handleChangeColumnSummary(fieldKey: string, fn: ColumnSummaryFn) {
    setViewConfig((prev) => ({
      ...prev,
      summaries: { ...prev.summaries, [fieldKey]: fn },
    }));
  }

  return {
    createTableOpen,
    setCreateTableOpen,
    newTableSlug,
    setNewTableSlug,
    newTableName,
    setNewTableName,
    newTableDesc,
    setNewTableDesc,
    creatingTable,
    createTableErr,
    setCreateTableErr,
    handleCreateTable,
    renameTableOpen,
    setRenameTableOpen,
    renameTableDraft,
    setRenameTableDraft,
    renamingTable,
    handleRenameTable,
    deleteTableOpen,
    setDeleteTableOpen,
    deletingTable,
    handleDeleteTable,
    fieldModalOpen,
    setFieldModalOpen,
    editingField,
    setEditingField,
    savingField,
    fieldModalErr,
    setFieldModalErr,
    pendingDeleteField,
    setPendingDeleteField,
    deletingField,
    handleCreateField,
    handleUpdateField,
    handleConfirmDeleteField,
    handleToggleFieldIndex,
    handleMoveField,
    handleChangeColumnWidth,
    handleChangeColumnSummary,
  };
}

export type TableSchemaMutationsSlice = ReturnType<typeof useTableSchemaMutations>;
