/**
 * tableFieldActions — Field create/edit/insert/delete, dialog draft reset, and
 * dynamic select-option creation (`PATCH /fields/{id}`) extracted from `TableCanvas`.
 */
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
import type { TableField, TableSchema } from "../../lib/types";
import { animateLayout } from "../../ui";
import { slugifyFieldKey } from "../workspace/workspaceData";
import {
  buildCanonicalSelectOptionsJson,
  buildFieldOptionsJson,
  deterministicOptionTone,
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  extractExtendedFieldMetaFromOptions,
  extractSelectOptions,
  resolveExtendedFieldKind,
  type RollupAggregateOp,
  type SelectOptionItem,
  toServerCompatibleFieldType,
} from "./tableContract";
import {
  applyFeishuDraftToMeta,
  createDefaultFeishuFieldDraft,
  draftFromFieldMeta,
  type FeishuFieldDraftState,
} from "./TableFieldExtraConfig";
import type { SignalRW } from "./tableRowDrawerActions";

export interface TableFieldActionsDeps {
  activeTable: () => TableSchema | null;
  tables: SignalRW<TableSchema[]>;
  fieldMetaByKey: () => Record<string, ExtendedFieldMeta>;
  hiddenColumnKeys: () => string[];
  frozenColumnKeys: () => string[];
  fieldDialogOpen: SignalRW<boolean>;
  editingFieldId: SignalRW<string | null>;
  insertFieldPosition: SignalRW<number | null>;
  newFieldName: SignalRW<string>;
  newFieldType: SignalRW<ExtendedFieldKind>;
  newFieldOptionItems: SignalRW<SelectOptionItem[]>;
  newFieldRelationTarget: SignalRW<string>;
  newFieldReminderEnabled: SignalRW<boolean>;
  newFieldAllowMultipleMembers: SignalRW<boolean>;
  newFieldRollupRelationKey: SignalRW<string>;
  newFieldRollupTargetKey: SignalRW<string>;
  newFieldRollupOp: SignalRW<RollupAggregateOp>;
  newFieldFormulaExpr: SignalRW<string>;
  feishuFieldDraft: SignalRW<FeishuFieldDraftState>;
  fieldError: SignalRW<string | null>;
  savingField: SignalRW<boolean>;
  deleteFieldTarget: SignalRW<TableField | null>;
  deletingField: SignalRW<boolean>;
  persistFieldMeta: (
    spaceId: string,
    tableId: string,
    nextMap: Record<string, ExtendedFieldMeta>,
  ) => void;
  persistHiddenColumns: (next: string[]) => void;
  persistFrozenColumns: (next: string[]) => void;
  ensureRelatedRecords: (targetTableId: string) => void;
}

export function createTableFieldActions(deps: TableFieldActionsDeps) {
  const handleEnsureFieldOption = async (
    field: TableField,
    optionLabel: string,
  ): Promise<boolean> => {
    const tbl = deps.activeTable();
    const label = optionLabel.trim();
    if (!tbl || !field.id || !label) return true;

    const existingItems = extractSelectOptions(field.options_json);
    const mergedLabels = new Set(existingItems.map((i) => i.label));
    for (const opt of field.options ?? []) {
      if (!mergedLabels.has(opt)) {
        existingItems.push({ label: opt, color: deterministicOptionTone(opt).canonicalColor });
        mergedLabels.add(opt);
      }
    }
    if (mergedLabels.has(label)) return true;

    const nextItems: SelectOptionItem[] = [
      ...existingItems,
      { label, color: deterministicOptionTone(label).canonicalColor },
    ];
    const nextOptionsJson = buildCanonicalSelectOptionsJson(nextItems, field.options_json);

    try {
      const updatedField = await apiClient.updateTableField(tbl.id, field.id, {
        options_json: nextOptionsJson,
      });
      deps.tables.update((list) =>
        list.map((tb) =>
          tb.id === tbl.id
            ? { ...tb, fields: tb.fields.map((f) => (f.id === updatedField.id ? updatedField : f)) }
            : tb,
        ),
      );
      const extracted = extractExtendedFieldMetaFromOptions(updatedField.options_json);
      if (extracted) {
        deps.persistFieldMeta(activeSpaceId(), tbl.id, {
          ...deps.fieldMetaByKey(),
          [updatedField.key]: { ...(deps.fieldMetaByKey()[updatedField.key] ?? {}), ...extracted },
        });
      }
      return true;
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.saveFieldFailed"),
        severity: "danger",
      });
      return false;
    }
  };

  const resetFieldDialogDraft = () => {
    deps.editingFieldId.set(null);
    deps.insertFieldPosition.set(null);
    deps.newFieldName.set("");
    deps.newFieldType.set("text");
    deps.newFieldOptionItems.set([]);
    deps.newFieldRelationTarget.set("");
    deps.newFieldReminderEnabled.set(false);
    deps.newFieldAllowMultipleMembers.set(false);
    deps.newFieldRollupRelationKey.set("");
    deps.newFieldRollupTargetKey.set("");
    deps.newFieldRollupOp.set("count");
    deps.newFieldFormulaExpr.set("");
    deps.feishuFieldDraft.set(createDefaultFeishuFieldDraft());
    deps.fieldError.set(null);
  };

  const handleOpenEditField = (field: TableField) => {
    const meta = deps.fieldMetaByKey()[field.key];
    const kind = resolveExtendedFieldKind(field, meta);
    const extractedOpts = extractSelectOptions(field.options_json);
    const optionItems: SelectOptionItem[] =
      extractedOpts.length > 0
        ? extractedOpts
        : (meta?.optionItems ??
          (meta?.options ?? field.options ?? []).map((label) => ({
            label,
            color: deterministicOptionTone(label).canonicalColor,
          })));

    deps.editingFieldId.set(field.id ?? null);
    deps.insertFieldPosition.set(null);
    deps.newFieldName.set(field.name);
    deps.newFieldType.set(kind);
    deps.newFieldOptionItems.set(optionItems);
    deps.newFieldRelationTarget.set(meta?.relationTarget ?? field.relation_target ?? "");
    deps.newFieldReminderEnabled.set(Boolean(meta?.reminderEnabled));
    deps.newFieldAllowMultipleMembers.set(Boolean(meta?.allowMultipleMembers));
    deps.newFieldRollupRelationKey.set(meta?.rollup?.relationFieldKey ?? "");
    deps.newFieldRollupTargetKey.set(meta?.rollup?.targetFieldKey ?? "");
    deps.newFieldRollupOp.set(meta?.rollup?.op ?? "count");
    deps.newFieldFormulaExpr.set(meta?.formula?.expression ?? "");
    deps.feishuFieldDraft.set(draftFromFieldMeta(meta));
    deps.fieldError.set(null);
    deps.fieldDialogOpen.set(true);
  };

  const handleInsertColumnRelative = (anchorField: TableField, side: "left" | "right") => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const idx = tbl.fields.findIndex((f) => f.key === anchorField.key);
    const targetIdx = idx >= 0 ? (side === "left" ? idx : idx + 1) : tbl.fields.length;
    resetFieldDialogDraft();
    deps.insertFieldPosition.set(targetIdx);
    deps.fieldDialogOpen.set(true);
  };

  const handleSaveField = async () => {
    const tbl = deps.activeTable();
    if (!tbl) return;
    const name = deps.newFieldName().trim();
    if (!name) {
      deps.fieldError.set(t("tables.enterFieldName"));
      return;
    }
    deps.savingField.set(true);
    deps.fieldError.set(null);
    const kind = deps.newFieldType();
    const cleanedOptionItems = deps
      .newFieldOptionItems()
      .map((it) => ({ label: it.label.trim(), color: it.color }))
      .filter((it) => Boolean(it.label));
    const relTarget = deps.newFieldRelationTarget().trim();
    const baseMeta: ExtendedFieldMeta = {
      semanticType: kind,
      ...(cleanedOptionItems.length > 0
        ? {
            optionItems: cleanedOptionItems,
            options: cleanedOptionItems.map((i) => i.label),
          }
        : {}),
      ...((kind === "relation" || kind === "bi_relation") && relTarget
        ? { relationTarget: relTarget }
        : {}),
      ...(kind === "date_range" ? { reminderEnabled: deps.newFieldReminderEnabled() } : {}),
      ...(kind === "member" ? { allowMultipleMembers: deps.newFieldAllowMultipleMembers() } : {}),
      ...(kind === "rollup" && deps.newFieldRollupRelationKey()
        ? {
            rollup: {
              relationFieldKey: deps.newFieldRollupRelationKey(),
              targetFieldKey: deps.newFieldRollupTargetKey().trim() || undefined,
              op: deps.newFieldRollupOp(),
            },
          }
        : {}),
      ...(kind === "formula" && deps.newFieldFormulaExpr().trim()
        ? { formula: { expression: deps.newFieldFormulaExpr().trim() } }
        : {}),
    };
    const nextMeta = applyFeishuDraftToMeta(kind, deps.feishuFieldDraft(), baseMeta);

    const editId = deps.editingFieldId();
    const existingField = editId ? tbl.fields.find((f) => f.id === editId) : undefined;
    const fieldOptionsJson = buildFieldOptionsJson(kind, nextMeta, existingField?.options_json);
    const serverType = toServerCompatibleFieldType(kind);
    const insertIdx = deps.insertFieldPosition();

    try {
      if (editId) {
        const updated = await apiClient.updateTableField(tbl.id, editId, {
          name,
          field_type: serverType,
          options_json: fieldOptionsJson,
        });
        deps.tables.update((list) =>
          list.map((tb) =>
            tb.id === tbl.id
              ? { ...tb, fields: tb.fields.map((f) => (f.id === editId ? updated : f)) }
              : tb,
          ),
        );
        const extracted = extractExtendedFieldMetaFromOptions(updated.options_json);
        deps.persistFieldMeta(activeSpaceId(), tbl.id, {
          ...deps.fieldMetaByKey(),
          [updated.key]: { ...nextMeta, ...(extracted ?? {}) },
        });
      } else {
        const created = await apiClient.createTableField(tbl.id, {
          key: slugifyFieldKey(name),
          name,
          field_type: serverType,
          options_json: fieldOptionsJson,
          ...(insertIdx !== null ? { position: insertIdx } : {}),
        });
        animateLayout(160);
        deps.tables.update((list) =>
          list.map((tb) => {
            if (tb.id !== tbl.id) return tb;
            const nextFields = [...tb.fields];
            if (insertIdx !== null && insertIdx >= 0 && insertIdx <= nextFields.length) {
              nextFields.splice(insertIdx, 0, created);
            } else {
              nextFields.push(created);
            }
            return { ...tb, fields: nextFields };
          }),
        );
        const extracted = extractExtendedFieldMetaFromOptions(created.options_json);
        deps.persistFieldMeta(activeSpaceId(), tbl.id, {
          ...deps.fieldMetaByKey(),
          [created.key]: { ...nextMeta, ...(extracted ?? {}) },
        });
      }
      if ((kind === "relation" || kind === "bi_relation") && relTarget) {
        deps.ensureRelatedRecords(relTarget);
      }
      resetFieldDialogDraft();
      deps.fieldDialogOpen.set(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("tables.saveFieldFailed");
      deps.fieldError.set(msg);
      pushToast({ title: msg, severity: "danger" });
    } finally {
      deps.savingField.set(false);
    }
  };

  const handleDeleteField = async (field: TableField) => {
    const tbl = deps.activeTable();
    if (!tbl || !field.id) return;
    try {
      await apiClient.deleteTableField(tbl.id, field.id);
      animateLayout(160);
      deps.tables.update((list) =>
        list.map((tb) =>
          tb.id === tbl.id ? { ...tb, fields: tb.fields.filter((f) => f.key !== field.key) } : tb,
        ),
      );
      deps.persistHiddenColumns(deps.hiddenColumnKeys().filter((k) => k !== field.key));
      deps.persistFrozenColumns(deps.frozenColumnKeys().filter((k) => k !== field.key));
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("tables.deleteFieldFailed"),
        severity: "danger",
      });
    }
  };

  const handleConfirmDeleteField = async () => {
    const target = deps.deleteFieldTarget();
    if (!target) return;
    deps.deletingField.set(true);
    try {
      await handleDeleteField(target);
      deps.deleteFieldTarget.set(null);
    } finally {
      deps.deletingField.set(false);
    }
  };

  return {
    handleEnsureFieldOption,
    resetFieldDialogDraft,
    handleOpenEditField,
    handleInsertColumnRelative,
    handleSaveField,
    handleDeleteField,
    handleConfirmDeleteField,
  };
}
