/**
 * TableModals.tsx — All Tables dialogs cleanly separated from `TablesView.tsx`:
 * - Create Table, Rename Table, Delete Table, Delete Field
 * - Field Manager / Palette / Formula dialog (`TableFieldModal`)
 * - Create Record, Save Named View
 * - CSV / JSON Bulk Import dialog wired to `POST /api/v1/tables/{id}/records/import`
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { TableField, TableRecord, TableSchema } from "../../lib/types";
import { ToneButton, ToneDialog, ToneInput } from "../../ui";
import {
  getTableStarterPresets,
  type TableStarterPreset,
} from "../workspace/workspaceData";
import {
  type ExtendedFieldKind,
  type ExtendedFieldMeta,
  parseImportPayload,
  type RollupAggregateOp,
  type SelectOptionItem,
} from "./tableContract";
import type { FeishuFieldDraftState } from "./TableFieldExtraConfig";
import { TableFieldModal } from "./TableFieldModal";
import { tablesGridCopy } from "./tableGridHelpers";

export interface TableModalsProps {
  activeTable: TableSchema | null;
  tables: readonly TableSchema[];
  records: readonly TableRecord[];
  fieldMetaByKey: Readonly<Record<string, ExtendedFieldMeta>>;
  deleteFieldTarget: TableField | null;
  deletingField: boolean;
  onCloseDeleteField: () => void;
  onConfirmDeleteField: () => void;
  createTableOpen: boolean;
  createTableName: string;
  createTablePreset: TableStarterPreset["key"];
  createTableError: string | null;
  creatingTable: boolean;
  onCloseCreateTable: () => void;
  onCreateTableNameChange: (v: string) => void;
  onCreateTablePresetChange: (v: TableStarterPreset["key"]) => void;
  onConfirmCreateTable: () => void;
  fieldDialogOpen: boolean;
  editingFieldId: string | null;
  newFieldName: string;
  newFieldType: ExtendedFieldKind;
  newFieldOptionItems: readonly SelectOptionItem[];
  newFieldRelationTarget: string;
  newFieldReminderEnabled: boolean;
  newFieldAllowMultipleMembers: boolean;
  newFieldRollupRelationKey: string;
  newFieldRollupTargetKey: string;
  newFieldRollupOp: RollupAggregateOp;
  newFieldFormulaExpr: string;
  feishuDraft: FeishuFieldDraftState;
  fieldError: string | null;
  savingField: boolean;
  onCloseFieldDialog: () => void;
  onEditExistingField: (field: TableField) => void;
  onDeleteExistingField: (field: TableField) => void;
  onFieldNameChange: (v: string) => void;
  onFieldTypeChange: (v: ExtendedFieldKind) => void;
  onFieldOptionItemsChange: (items: SelectOptionItem[]) => void;
  onFieldRelationTargetChange: (v: string) => void;
  onFieldReminderToggle: () => void;
  onFieldAllowMultiMembersToggle: () => void;
  onFieldRollupRelationKeyChange: (v: string) => void;
  onFieldRollupTargetKeyChange: (v: string) => void;
  onFieldRollupOpChange: (v: RollupAggregateOp) => void;
  onFieldFormulaExprChange: (v: string) => void;
  onPatchFeishuDraft: (patch: Partial<FeishuFieldDraftState>) => void;
  onConfirmSaveField: () => void;
  createRecOpen: boolean;
  createRecTitle: string;
  createRecStatus: string;
  createRecError: string | null;
  creatingRec: boolean;
  onCloseCreateRec: () => void;
  onCreateRecTitleChange: (v: string) => void;
  onCreateRecStatusChange: (v: string) => void;
  onConfirmCreateRec: () => void;
  renameTableOpen: boolean;
  renameTableName: string;
  renameTableError: string | null;
  renamingTable: boolean;
  onCloseRenameTable: () => void;
  onRenameTableNameChange: (v: string) => void;
  onConfirmRenameTable: () => void;
  saveViewDialogOpen: boolean;
  saveViewName: string;
  saveViewError: string | null;
  onCloseSaveView: () => void;
  onSaveViewNameChange: (v: string) => void;
  onConfirmSaveView: () => void;
  deleteTableTarget: TableSchema | null;
  deletingTable: boolean;
  onCloseDeleteTable: () => void;
  onConfirmDeleteTable: () => void;
  importDialogOpen: boolean;
  importingRecords: boolean;
  onCloseImportDialog: () => void;
  onConfirmImportRecords: (rows: Record<string, unknown>[]) => Promise<boolean>;
}

export function TableModals(props: TableModalsProps): JSX.Element {
  const zh = () => resolvedLocale() === "zh-CN";
  const importText = signal<string>("");

  const siblingTables = computed(() =>
    props.tables.filter((tb) => tb.id !== props.activeTable?.id),
  );

  const parsedImport = computed(() => {
    if (!props.activeTable) return { records: [], matchedHeaders: [], unmatchedHeaders: [] };
    return parseImportPayload(importText(), props.activeTable.fields, props.fieldMetaByKey, 500);
  });

  return (
    <>
      <ToneDialog
        open={Boolean(props.deleteFieldTarget)}
        role="alertdialog"
        title={tablesGridCopy().deleteColumnTitle}
        description={
          props.deleteFieldTarget
            ? `${props.deleteFieldTarget.name}: ${tablesGridCopy().deleteColumnDesc}`
            : tablesGridCopy().deleteColumnDesc
        }
        testID="tables-delete-field-dialog"
        onClose={props.onCloseDeleteField}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onCloseDeleteField} />
            <ToneButton
              label={tablesGridCopy().confirmDeleteColumn}
              variant="danger"
              busy={props.deletingField}
              testID="tables-confirm-delete-field"
              onPress={props.onConfirmDeleteField}
            />
          </View>
        }
      />

      <ToneDialog
        open={props.createTableOpen}
        title={t("tables.newTable")}
        testID="tables-create-table-dialog"
        onClose={props.onCloseCreateTable}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onCloseCreateTable} />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={props.creatingTable}
              testID="tables-confirm-create-table"
              onPress={props.onConfirmCreateTable}
            />
          </View>
        }
      >
        <ToneInput
          label={t("tables.tableNameLabel")}
          value={props.createTableName}
          placeholder={t("tables.tableNamePlaceholder")}
          error={props.createTableError}
          autoFocus={true}
          testID="tables-create-table-input"
          onChange={props.onCreateTableNameChange}
          onSubmit={props.onConfirmCreateTable}
        />
        <View class="gap-1.5">
          <Text class="text-base font-medium text-ink-secondary">{t("tables.template")}</Text>
          <View class="flex-row gap-2">
            <Each of={getTableStarterPresets() as unknown as TableStarterPreset[]} key={(p) => p.key}>
              {(preset) => (
                <ToneButton
                  label={preset().label}
                  variant="secondary"
                  size="sm"
                  selected={props.createTablePreset === preset().key}
                  onPress={() => props.onCreateTablePresetChange(preset().key)}
                />
              )}
            </Each>
          </View>
        </View>
      </ToneDialog>

      <TableFieldModal
        open={props.fieldDialogOpen}
        activeTable={props.activeTable}
        siblingTables={siblingTables()}
        records={props.records}
        fieldMetaByKey={props.fieldMetaByKey}
        editingFieldId={props.editingFieldId}
        newFieldName={props.newFieldName}
        newFieldType={props.newFieldType}
        newFieldOptionItems={props.newFieldOptionItems}
        newFieldRelationTarget={props.newFieldRelationTarget}
        newFieldReminderEnabled={props.newFieldReminderEnabled}
        newFieldAllowMultipleMembers={props.newFieldAllowMultipleMembers}
        newFieldRollupRelationKey={props.newFieldRollupRelationKey}
        newFieldRollupTargetKey={props.newFieldRollupTargetKey}
        newFieldRollupOp={props.newFieldRollupOp}
        newFieldFormulaExpr={props.newFieldFormulaExpr}
        feishuDraft={props.feishuDraft}
        fieldError={props.fieldError}
        savingField={props.savingField}
        onClose={props.onCloseFieldDialog}
        onEditExistingField={props.onEditExistingField}
        onDeleteExistingField={props.onDeleteExistingField}
        onFieldNameChange={props.onFieldNameChange}
        onFieldTypeChange={props.onFieldTypeChange}
        onFieldOptionItemsChange={props.onFieldOptionItemsChange}
        onFieldRelationTargetChange={props.onFieldRelationTargetChange}
        onFieldReminderToggle={props.onFieldReminderToggle}
        onFieldAllowMultiMembersToggle={props.onFieldAllowMultiMembersToggle}
        onFieldRollupRelationKeyChange={props.onFieldRollupRelationKeyChange}
        onFieldRollupTargetKeyChange={props.onFieldRollupTargetKeyChange}
        onFieldRollupOpChange={props.onFieldRollupOpChange}
        onFieldFormulaExprChange={props.onFieldFormulaExprChange}
        onPatchFeishuDraft={props.onPatchFeishuDraft}
        onConfirmSaveField={props.onConfirmSaveField}
      />

      <ToneDialog
        open={props.createRecOpen}
        title={t("tables.newRecord")}
        testID="tables-create-record-dialog"
        onClose={props.onCloseCreateRec}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onCloseCreateRec} />
            <ToneButton
              label={t("common.add")}
              variant="primary"
              busy={props.creatingRec}
              testID="tables-confirm-create-record"
              onPress={props.onConfirmCreateRec}
            />
          </View>
        }
      >
        <ToneInput
          label={t("tables.recordTitleLabel")}
          value={props.createRecTitle}
          placeholder={t("tables.recordTitlePlaceholder")}
          error={props.createRecError}
          autoFocus={true}
          testID="tables-create-title-input"
          onChange={props.onCreateRecTitleChange}
          onSubmit={props.onConfirmCreateRec}
        />
        <ToneInput
          label={t("tables.groupOptional")}
          value={props.createRecStatus}
          placeholder={t("tables.groupPlaceholder")}
          testID="tables-create-status-input"
          onChange={props.onCreateRecStatusChange}
        />
      </ToneDialog>

      <ToneDialog
        open={props.renameTableOpen}
        title={t("tables.renameTable")}
        testID="tables-rename-table-dialog"
        onClose={props.onCloseRenameTable}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onCloseRenameTable} />
            <ToneButton
              label={t("common.save")}
              variant="primary"
              busy={props.renamingTable}
              testID="tables-confirm-rename-table"
              onPress={props.onConfirmRenameTable}
            />
          </View>
        }
      >
        <ToneInput
          label={t("tables.tableNameLabel")}
          value={props.renameTableName}
          placeholder={t("tables.tableNamePlaceholder")}
          error={props.renameTableError}
          autoFocus={true}
          testID="tables-rename-table-input"
          onChange={props.onRenameTableNameChange}
          onSubmit={props.onConfirmRenameTable}
        />
      </ToneDialog>

      <ToneDialog
        open={props.saveViewDialogOpen}
        title={t("tables.savedViews.dialogTitle")}
        testID="tables-save-view-dialog"
        onClose={props.onCloseSaveView}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onCloseSaveView} />
            <ToneButton
              label={t("common.save")}
              variant="primary"
              testID="tables-confirm-save-view"
              onPress={props.onConfirmSaveView}
            />
          </View>
        }
      >
        <ToneInput
          label={t("tables.savedViews.nameLabel")}
          value={props.saveViewName}
          placeholder={t("tables.savedViews.namePlaceholder")}
          error={props.saveViewError}
          autoFocus={true}
          testID="tables-save-view-name-input"
          onChange={props.onSaveViewNameChange}
          onSubmit={props.onConfirmSaveView}
        />
      </ToneDialog>

      <ToneDialog
        open={Boolean(props.deleteTableTarget)}
        role="alertdialog"
        title={t("tables.deleteTableTitle")}
        description={t("tables.deleteTableDesc", { name: props.deleteTableTarget?.name ?? "" })}
        testID="tables-delete-table-dialog"
        onClose={props.onCloseDeleteTable}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onCloseDeleteTable} />
            <ToneButton
              label={t("tables.confirmDeleteTable")}
              variant="danger"
              busy={props.deletingTable}
              testID="tables-confirm-delete-table"
              onPress={props.onConfirmDeleteTable}
            />
          </View>
        }
      />

      <ToneDialog
        open={props.importDialogOpen}
        title={zh() ? "导入 CSV / JSON 记录" : "Import CSV / JSON Records"}
        testID="tables-import-dialog"
        onClose={props.onCloseImportDialog}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onCloseImportDialog} />
            <ToneButton
              label={zh() ? `导入 (${parsedImport().records.length} 条)` : `Import (${parsedImport().records.length})`}
              variant="primary"
              busy={props.importingRecords}
              disabled={parsedImport().records.length === 0 || Boolean(parsedImport().error)}
              testID="tables-confirm-import-btn"
              onPress={() => {
                void props.onConfirmImportRecords(parsedImport().records).then((ok) => {
                  if (ok) {
                    importText.set("");
                    props.onCloseImportDialog();
                  }
                });
              }}
            />
          </View>
        }
      >
        <Text class="text-sm text-ink-secondary">
          {zh()
            ? "粘贴 RFC 4180 CSV（首行为字段名或 key）或 JSON 对象数组，单批最多 500 条。"
            : "Paste RFC 4180 CSV (header row with field name or key) or a JSON array of objects (up to 500 rows)."}
        </Text>
        <Input
          testID="tables-import-textarea"
          value={importText()}
          multiline={true}
          placeholder={`title,status,points\n"完成 CSV 导入","进行中",5`}
          class="h-[160px] p-2.5 rounded-[8px] bg-tint-field border border-input font-mono text-sm text-foreground placeholder:text-ink-tertiary"
          onChange={({ value }) => importText.set(value)}
        />
        <If when={Boolean(parsedImport().error)}>
          <Text class="text-sm text-destructive" testID="tables-import-error">
            {parsedImport().error ?? ""}
          </Text>
        </If>
        <If when={!parsedImport().error && parsedImport().records.length > 0}>
          <View class="px-2.5 py-2 rounded-[8px] bg-surface border border-border gap-1" testID="tables-import-preview">
            <Text class="text-sm font-medium text-foreground tabular-nums">
              {zh()
                ? `已解析 ${parsedImport().records.length} 条记录，匹配字段：${parsedImport().matchedHeaders.join("、")}`
                : `Parsed ${parsedImport().records.length} rows · Matched: ${parsedImport().matchedHeaders.join(", ")}`}
            </Text>
            <If when={parsedImport().unmatchedHeaders.length > 0}>
              <Text class="text-sm text-warning">
                {zh()
                  ? `已忽略未匹配列：${parsedImport().unmatchedHeaders.join("、")}`
                  : `Ignored columns: ${parsedImport().unmatchedHeaders.join(", ")}`}
              </Text>
            </If>
          </View>
        </If>
      </ToneDialog>
    </>
  );
}
