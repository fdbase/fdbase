/** Modal dialogs extracted from WorkspaceView: Rename Node, Create Table, and Upload Path. */
import { type JSX, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { ToneButton, ToneDialog, ToneInput } from "../../ui";
import { getTableStarterPresets, type TableStarterPreset } from "./workspaceData";

export interface WorkspaceNodeDialogsProps {
  renameOpen: boolean; renameValue: string; renameError: string | null; renamingNode: boolean;
  onRenameChange: (value: string) => void; onRenameClose: () => void; onRenameConfirm: () => void;
  createTableOpen: boolean; createTableName: string; createTablePreset: TableStarterPreset["key"];
  createTableError: string | null; creatingTable: boolean;
  onCreateTableNameChange: (value: string) => void; onCreateTablePresetChange: (preset: TableStarterPreset["key"]) => void;
  onCreateTableClose: () => void; onCreateTableConfirm: () => void;
  uploadDialogOpen: boolean; uploadFilePath: string; uploadFileError: string | null; uploadingFile: boolean;
  onUploadFilePathChange: (value: string) => void; onUploadDialogClose: () => void; onUploadDialogConfirm: () => void;
}

export function WorkspaceNodeDialogs(props: WorkspaceNodeDialogsProps): JSX.Element {
  return (
    <>
      <ToneDialog open={props.renameOpen} title={t("workspace.renameTitle")} testID="workspace-rename-dialog" onClose={props.onRenameClose}
        footer={<View class="flex-row items-center gap-2"><ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onRenameClose} /><ToneButton label={t("common.save")} variant="primary" busy={props.renamingNode} testID="workspace-confirm-rename" onPress={props.onRenameConfirm} /></View>}>
        <ToneInput label={t("pages.nameLabel")} value={props.renameValue} placeholder={t("workspace.renamePlaceholder")} error={props.renameError} autoFocus={true} testID="workspace-rename-input" onChange={props.onRenameChange} onSubmit={props.onRenameConfirm} />
      </ToneDialog>

      <ToneDialog open={props.createTableOpen} title={t("workspace.newTable")} testID="workspace-create-table-dialog" onClose={props.onCreateTableClose}
        footer={<View class="flex-row items-center gap-2"><ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onCreateTableClose} /><ToneButton label={t("common.create")} variant="primary" busy={props.creatingTable} testID="workspace-confirm-create-table" onPress={props.onCreateTableConfirm} /></View>}>
        <ToneInput label={t("tables.tableNameLabel")} value={props.createTableName} placeholder={t("tables.tableNamePlaceholder")} error={props.createTableError} autoFocus={true} testID="workspace-create-table-input" onChange={props.onCreateTableNameChange} onSubmit={props.onCreateTableConfirm} />
        <View class="gap-1.5">
          <Text class="text-sm font-medium text-ink-secondary">{t("tables.template")}</Text>
          <View class="flex-row gap-2">
            <Each of={getTableStarterPresets() as unknown as TableStarterPreset[]} key={(p) => p.key}>
              {(preset) => <ToneButton label={preset().label} variant="secondary" size="sm" selected={props.createTablePreset === preset().key} onPress={() => props.onCreateTablePresetChange(preset().key)} />}
            </Each>
          </View>
        </View>
      </ToneDialog>

      <ToneDialog open={props.uploadDialogOpen} title={t("workspace.uploadFile")} testID="workspace-upload-dialog" onClose={props.onUploadDialogClose}
        footer={<View class="flex-row items-center gap-2"><ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onUploadDialogClose} /><ToneButton label={t("files.upload")} variant="primary" busy={props.uploadingFile} testID="workspace-confirm-upload" onPress={props.onUploadDialogConfirm} /></View>}>
        <ToneInput label={t("files.filePathLabel")} value={props.uploadFilePath} placeholder={t("files.filePathPlaceholder")} error={props.uploadFileError} autoFocus={true} testID="workspace-upload-path-input" onChange={props.onUploadFilePathChange} onSubmit={props.onUploadDialogConfirm} />
      </ToneDialog>
    </>
  );
}
