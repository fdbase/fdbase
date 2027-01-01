/**
 * TableCanvasOverlays — Overlay hosts extracted from `TablesView.tsx`:
 * - `TableRowPageOverlay`: mounts `RowAsPageModal` inside the relative workspace container
 *   without introducing extra wrapper Views, preserving CJK IME composition guards.
 * - `TableDialogsOverlay`: mounts `TableModals` wired directly to `TableCanvasState` &
 *   `TableDerivedState` without top-level `props.*` snapshots or destructuring.
 */
import type { JSX } from "nsh";
import { activeSpaceId } from "../../lib/store";
import type { TableCellValue, TableField, TableRecord } from "../../lib/types";
import type { RelationLinkItem } from "../workspace/workspaceData";
import { RowAsPageModal } from "./RowAsPageModal";
import type { TableCanvasState } from "./tableCanvasState";
import type { TableDerivedState } from "./tableDerivedState";
import type { RowPageOpenMode } from "./tableGridHelpers";
import { TableModals } from "./TableModals";

export interface TableRowPageOverlayActions {
  onModeChange: (mode: RowPageOpenMode) => void;
  onPropertyOrderChange: (nextOrder: string[]) => void;
  onEnsureRelatedRecords: (tableId: string) => void;
  onEnsureFieldOption: (field: TableField, optionLabel: string) => Promise<boolean>;
  onClose: () => void;
  onCellChange: (fieldKey: string, value: TableCellValue) => void;
  onSave: () => Promise<void> | void;
  onDelete: () => void;
  onCopyMarkdown: () => Promise<void> | void;
  onOpenRelation: (link: RelationLinkItem) => void;
  onTriggerButton: (record: TableRecord, field: TableField) => Promise<void> | void;
  onAiFillCell: (record: TableRecord, field: TableField) => Promise<void> | void;
}

export interface TableRowPageOverlayProps {
  state: TableCanvasState;
  derived: TableDerivedState;
  actions: TableRowPageOverlayActions;
}

export function TableRowPageOverlay(props: TableRowPageOverlayProps): JSX.Element {
  return (
    <RowAsPageModal
      open={Boolean(props.state.drawerRecord())}
      mode={props.state.rowPageMode()}
      spaceId={activeSpaceId()}
      table={props.derived.activeTable()}
      record={props.state.drawerRecord()}
      draftCells={props.state.drawerDraftCells()}
      fieldMetaByKey={props.state.fieldMetaByKey()}
      siblingTables={props.derived.siblingTables()}
      relatedRecordsByTable={props.state.relatedRecordsByTable()}
      spaceMembers={props.state.spaceMembers()}
      computedCellMap={props.derived.derivedBatch().computedCellMap}
      propertyOrder={props.state.propertyOrder()}
      saving={props.state.drawerSaving()}
      liveSyncing={props.state.drawerLiveSyncing()}
      editorSession={props.state.rowEditorSession}
      onModeChange={(mode) => props.actions.onModeChange(mode)}
      onPropertyOrderChange={(nextOrder) => props.actions.onPropertyOrderChange(nextOrder)}
      onEnsureRelatedRecords={(tableId) => props.actions.onEnsureRelatedRecords(tableId)}
      onEnsureFieldOption={(field, label) => props.actions.onEnsureFieldOption(field, label)}
      onClose={() => props.actions.onClose()}
      onCellChange={(key, val) => props.actions.onCellChange(key, val)}
      onSave={() => void props.actions.onSave()}
      onDelete={() => props.actions.onDelete()}
      onCopyMarkdown={() => void props.actions.onCopyMarkdown()}
      onOpenRelation={(link) => props.actions.onOpenRelation(link)}
      onTriggerButton={(rec, field) => props.actions.onTriggerButton(rec, field)}
      onAiFillCell={(rec, field) => props.actions.onAiFillCell(rec, field)}
      onComposingChange={(comp) => props.state.drawerComposing.set(comp)}
    />
  );
}

export interface TableDialogsOverlayActions {
  onConfirmDeleteField: () => Promise<void> | void;
  onConfirmCreateTable: () => Promise<void> | void;
  onEditExistingField: (field: TableField) => void;
  onDeleteExistingField: (field: TableField) => Promise<void> | void;
  onConfirmSaveField: () => Promise<void> | void;
  onConfirmCreateRec: () => Promise<void> | void;
  onConfirmRenameTable: () => Promise<void> | void;
  onConfirmSaveView: () => void;
  onConfirmDeleteTable: () => Promise<void> | void;
  onConfirmImportRecords: (rows: Record<string, unknown>[]) => Promise<boolean>;
}

export interface TableDialogsOverlayProps {
  state: TableCanvasState;
  derived: TableDerivedState;
  actions: TableDialogsOverlayActions;
}

export function TableDialogsOverlay(props: TableDialogsOverlayProps): JSX.Element {
  return (
    <TableModals
      activeTable={props.derived.activeTable()}
      tables={props.state.tables()}
      records={props.derived.derivedBatch().enrichedRecords}
      fieldMetaByKey={props.state.fieldMetaByKey()}
      deleteFieldTarget={props.state.deleteFieldTarget()}
      deletingField={props.state.deletingField()}
      onCloseDeleteField={() => props.state.deleteFieldTarget.set(null)}
      onConfirmDeleteField={() => void props.actions.onConfirmDeleteField()}
      createTableOpen={props.state.createTableOpen()}
      createTableName={props.state.createTableName()}
      createTablePreset={props.state.createTablePreset()}
      createTableError={props.state.createTableError()}
      creatingTable={props.state.creatingTable()}
      onCloseCreateTable={() => props.state.createTableOpen.set(false)}
      onCreateTableNameChange={(v) => {
        props.state.createTableName.set(v);
        if (props.state.createTableError()) props.state.createTableError.set(null);
      }}
      onCreateTablePresetChange={(v) => props.state.createTablePreset.set(v)}
      onConfirmCreateTable={() => void props.actions.onConfirmCreateTable()}
      fieldDialogOpen={props.state.fieldDialogOpen()}
      editingFieldId={props.state.editingFieldId()}
      newFieldName={props.state.newFieldName()}
      newFieldType={props.state.newFieldType()}
      newFieldOptionItems={props.state.newFieldOptionItems()}
      newFieldRelationTarget={props.state.newFieldRelationTarget()}
      newFieldReminderEnabled={props.state.newFieldReminderEnabled()}
      newFieldAllowMultipleMembers={props.state.newFieldAllowMultipleMembers()}
      newFieldRollupRelationKey={props.state.newFieldRollupRelationKey()}
      newFieldRollupTargetKey={props.state.newFieldRollupTargetKey()}
      newFieldRollupOp={props.state.newFieldRollupOp()}
      newFieldFormulaExpr={props.state.newFieldFormulaExpr()}
      feishuDraft={props.state.feishuFieldDraft()}
      fieldError={props.state.fieldError()}
      savingField={props.state.savingField()}
      onCloseFieldDialog={() => {
        props.state.editingFieldId.set(null);
        props.state.fieldDialogOpen.set(false);
      }}
      onEditExistingField={(field) => props.actions.onEditExistingField(field)}
      onDeleteExistingField={(field) => void props.actions.onDeleteExistingField(field)}
      onFieldNameChange={(v) => {
        props.state.newFieldName.set(v);
        if (props.state.fieldError()) props.state.fieldError.set(null);
      }}
      onFieldTypeChange={(v) => props.state.newFieldType.set(v)}
      onFieldOptionItemsChange={(items) => props.state.newFieldOptionItems.set(items)}
      onFieldRelationTargetChange={(v) => props.state.newFieldRelationTarget.set(v)}
      onFieldReminderToggle={() => props.state.newFieldReminderEnabled.update((v) => !v)}
      onFieldAllowMultiMembersToggle={() =>
        props.state.newFieldAllowMultipleMembers.update((v) => !v)
      }
      onFieldRollupRelationKeyChange={(v) => props.state.newFieldRollupRelationKey.set(v)}
      onFieldRollupTargetKeyChange={(v) => props.state.newFieldRollupTargetKey.set(v)}
      onFieldRollupOpChange={(v) => props.state.newFieldRollupOp.set(v)}
      onFieldFormulaExprChange={(v) => props.state.newFieldFormulaExpr.set(v)}
      onPatchFeishuDraft={(patch) =>
        props.state.feishuFieldDraft.update((prev) => ({ ...prev, ...patch }))
      }
      onConfirmSaveField={() => void props.actions.onConfirmSaveField()}
      createRecOpen={props.state.createRecOpen()}
      createRecTitle={props.state.createRecTitle()}
      createRecStatus={props.state.createRecStatus()}
      createRecError={props.state.createRecError()}
      creatingRec={props.state.creatingRec()}
      onCloseCreateRec={() => props.state.createRecOpen.set(false)}
      onCreateRecTitleChange={(v) => {
        props.state.createRecTitle.set(v);
        if (props.state.createRecError()) props.state.createRecError.set(null);
      }}
      onCreateRecStatusChange={(v) => props.state.createRecStatus.set(v)}
      onConfirmCreateRec={() => void props.actions.onConfirmCreateRec()}
      renameTableOpen={props.state.renameTableOpen()}
      renameTableName={props.state.renameTableName()}
      renameTableError={props.state.renameTableError()}
      renamingTable={props.state.renamingTable()}
      onCloseRenameTable={() => props.state.renameTableOpen.set(false)}
      onRenameTableNameChange={(v) => {
        props.state.renameTableName.set(v);
        if (props.state.renameTableError()) props.state.renameTableError.set(null);
      }}
      onConfirmRenameTable={() => void props.actions.onConfirmRenameTable()}
      saveViewDialogOpen={props.state.saveViewDialogOpen()}
      saveViewName={props.state.saveViewName()}
      saveViewError={props.state.saveViewError()}
      onCloseSaveView={() => props.state.saveViewDialogOpen.set(false)}
      onSaveViewNameChange={(v) => {
        props.state.saveViewName.set(v);
        if (props.state.saveViewError()) props.state.saveViewError.set(null);
      }}
      onConfirmSaveView={() => props.actions.onConfirmSaveView()}
      deleteTableTarget={props.state.deleteTableTarget()}
      deletingTable={props.state.deletingTable()}
      onCloseDeleteTable={() => props.state.deleteTableTarget.set(null)}
      onConfirmDeleteTable={() => void props.actions.onConfirmDeleteTable()}
      importDialogOpen={props.state.importDialogOpen()}
      importingRecords={props.state.importingRecords()}
      onCloseImportDialog={() => props.state.importDialogOpen.set(false)}
      onConfirmImportRecords={(rows) => props.actions.onConfirmImportRecords(rows)}
    />
  );
}
