/**
 * Create-Folder and Rename (Folder / Page) dialogs extracted from `PageEditorCanvas`.
 * State lives in the parent; this component only renders and forwards intents.
 */
import { type JSX, View } from "nsh";
import { t } from "../../lib/i18n";
import { ToneButton, ToneDialog, ToneInput } from "../../ui";

export interface PagesNodeDialogsProps {
  createOpen: boolean;
  createName: string;
  createError: string | null;
  creating: boolean;
  /** Title of the currently selected parent folder (shown as dialog description). */
  parentFolderTitle: string | null;
  onCreateNameChange: (value: string) => void;
  onCreateConfirm: () => void;
  onCreateClose: () => void;

  renameOpen: boolean;
  renameIsFolder: boolean;
  renameName: string;
  renameError: string | null;
  renaming: boolean;
  onRenameNameChange: (value: string) => void;
  onRenameConfirm: () => void;
  onRenameClose: () => void;
}

export function PagesNodeDialogs(props: PagesNodeDialogsProps): JSX.Element {
  return (
    <>
      {/* Create Folder Dialog (New Page is instant one-click) */}
      <ToneDialog
        open={props.createOpen}
        title={t("pages.newFolder")}
        description={
          props.parentFolderTitle !== null
            ? t("pages.underFolder", { name: props.parentFolderTitle })
            : undefined
        }
        testID="pages-create-dialog"
        onClose={() => props.onCreateClose()}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => props.onCreateClose()}
            />
            <ToneButton
              label={t("common.create")}
              variant="primary"
              busy={props.creating}
              testID="pages-confirm-create"
              onPress={() => props.onCreateConfirm()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("pages.nameLabel")}
          value={props.createName}
          placeholder={t("pages.folderNamePlaceholder")}
          error={props.createError}
          autoFocus={true}
          testID="pages-create-name-input"
          onChange={(v) => props.onCreateNameChange(v)}
          onSubmit={() => props.onCreateConfirm()}
        />
      </ToneDialog>

      {/* Rename Folder / Page Dialog */}
      <ToneDialog
        open={props.renameOpen}
        title={props.renameIsFolder ? t("pages.renameFolder") : t("pages.renameDoc")}
        testID="pages-rename-dialog"
        onClose={() => props.onRenameClose()}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={t("common.cancel")}
              variant="ghost"
              onPress={() => props.onRenameClose()}
            />
            <ToneButton
              label={t("common.save")}
              variant="primary"
              busy={props.renaming}
              testID="pages-confirm-rename"
              onPress={() => props.onRenameConfirm()}
            />
          </View>
        }
      >
        <ToneInput
          label={t("pages.nameLabel")}
          value={props.renameName}
          error={props.renameError}
          autoFocus={true}
          testID="pages-rename-input"
          onChange={(v) => props.onRenameNameChange(v)}
          onSubmit={() => props.onRenameConfirm()}
        />
      </ToneDialog>
    </>
  );
}
