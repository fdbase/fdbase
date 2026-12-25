import { FileCheck2 } from "lucide-react";

import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import type { KBTreeEntry } from "@/lib/api-kb";
import { useI18n } from "@/lib/i18n";
import { shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import type { UploadProgressState } from "./spaces-view-helpers";

export interface SpacesActionDialogsProps {
  uploadDialogOpen: boolean;
  uploadTargetDir: string;
  uploadQueue: ToneUploadFile[];
  uploadProgress: UploadProgressState | null;
  lastUploadedWashablePath?: string | null;
  onCloseUploadDialog: () => void;
  onSelectUploadFiles: (files: FileList | File[]) => void;
  onRemoveUploadFile: (id: string) => void;
  onRetryUploadFile: (id: string) => void;
  onWashUploadedFile?: (relPath: string) => void;

  moveSourcePaths: string[] | null;
  moveTargetInput: string;
  moving: boolean;
  onCloseMoveDialog: () => void;
  onChangeMoveTarget: (val: string) => void;
  onSubmitMoveDialog: () => void;

  creatingMode: "folder" | "file" | null;
  createTargetDir: string;
  newName: string;
  createError: string | null;
  creatingItem: boolean;
  onCloseCreateDialog: () => void;
  onChangeNewName: (val: string) => void;
  onSubmitCreate: () => void;

  pendingDelete: KBTreeEntry | null;
  deleting: boolean;
  onCloseDeleteDialog: () => void;
  onConfirmDelete: () => void;

  pendingNavAction: (() => void) | null;
  onClosePendingNav: () => void;
  onConfirmPendingNav: () => void;
}

export function SpacesActionDialogs({
  uploadDialogOpen,
  uploadTargetDir,
  uploadQueue,
  uploadProgress,
  lastUploadedWashablePath,
  onCloseUploadDialog,
  onSelectUploadFiles,
  onRemoveUploadFile,
  onRetryUploadFile,
  onWashUploadedFile,
  moveSourcePaths,
  moveTargetInput,
  moving,
  onCloseMoveDialog,
  onChangeMoveTarget,
  onSubmitMoveDialog,
  creatingMode,
  createTargetDir,
  newName,
  createError,
  creatingItem,
  onCloseCreateDialog,
  onChangeNewName,
  onSubmitCreate,
  pendingDelete,
  deleting,
  onCloseDeleteDialog,
  onConfirmDelete,
  pendingNavAction,
  onClosePendingNav,
  onConfirmPendingNav,
}: SpacesActionDialogsProps) {
  const { toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";

  return (
    <>
      {/* Drag & Drop File Upload Dialog */}
      <ToneDialog
        open={uploadDialogOpen}
        onClose={() => {
          if (!uploadProgress) onCloseUploadDialog();
        }}
        closeDisabled={Boolean(uploadProgress)}
        title={
          uploadTargetDir ? `${t("vault.uploadFile")} · ${uploadTargetDir}/` : t("vault.uploadFile")
        }
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            {!uploadProgress && lastUploadedWashablePath && onWashUploadedFile && (
              <ToneButton
                variant="primary"
                size="sm"
                onClick={() => {
                  onCloseUploadDialog();
                  onWashUploadedFile(lastUploadedWashablePath);
                }}
              >
                <FileCheck2
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("kbLiving.wash.uploadGuide")}
              </ToneButton>
            )}
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={Boolean(uploadProgress)}
              onClick={onCloseUploadDialog}
            >
              {t("common.close")}
            </ToneButton>
          </>
        }
      >
        <ToneFileDropzone
          files={uploadQueue}
          disabled={Boolean(uploadProgress)}
          onFilesSelected={onSelectUploadFiles}
          onRemoveFile={onRemoveUploadFile}
          onRetryFile={onRetryUploadFile}
          locale={toneLocale}
        />
      </ToneDialog>

      {/* Rename / Move (Single or Batch) Dialog */}
      <ToneDialog
        open={moveSourcePaths !== null}
        onClose={() => {
          if (!moving) onCloseMoveDialog();
        }}
        closeDisabled={moving}
        title={
          moveSourcePaths && moveSourcePaths.length > 1
            ? isZh
              ? `批量移动 ${moveSourcePaths.length} 项`
              : `Move ${moveSourcePaths.length} Items`
            : t("vault.ext.renameMoveTitle")
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton variant="secondary" size="sm" disabled={moving} onClick={onCloseMoveDialog}>
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={moving}
              disabled={
                moveSourcePaths?.length === 1 &&
                (!moveTargetInput.trim() || moveTargetInput.trim() === moveSourcePaths[0])
              }
              onClick={onSubmitMoveDialog}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-1.5">
          <ToneLabel htmlFor="move-file-target" required={moveSourcePaths?.length === 1}>
            {moveSourcePaths && moveSourcePaths.length > 1
              ? isZh
                ? "目标目录路径（留空表示根目录）"
                : "Target folder path (empty for root)"
              : t("vault.ext.targetPath")}
          </ToneLabel>
          <ToneInput
            id="move-file-target"
            value={moveTargetInput}
            onChange={(e) => onChangeMoveTarget(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                e.preventDefault();
                onSubmitMoveDialog();
              }
            }}
            placeholder={
              moveSourcePaths && moveSourcePaths.length > 1
                ? isZh
                  ? "例如 docs/2026"
                  : "e.g. docs/2026"
                : undefined
            }
            className="font-mono"
          />
        </div>
      </ToneDialog>

      {/* Create Folder / Document Dialog */}
      <ToneDialog
        open={creatingMode !== null}
        onClose={() => {
          if (!creatingItem) onCloseCreateDialog();
        }}
        title={
          createTargetDir
            ? `${creatingMode === "folder" ? t("vault.newFolder") : t("vault.newDoc")} · ${createTargetDir}/`
            : creatingMode === "folder"
              ? t("vault.newFolder")
              : t("vault.newDoc")
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingItem}
              onClick={onCloseCreateDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingItem}
              disabled={!newName.trim()}
              onClick={onSubmitCreate}
            >
              {creatingMode === "folder" ? t("vault.createFolder") : t("vault.createDoc")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-1.5">
          <ToneLabel htmlFor="new-entry-name" required>
            {creatingMode === "folder" ? t("vault.folderName") : t("vault.docName")}
          </ToneLabel>
          <ToneInput
            id="new-entry-name"
            value={newName}
            error={createError}
            onChange={(e) => onChangeNewName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                e.preventDefault();
                onSubmitCreate();
              }
            }}
            placeholder={
              creatingMode === "folder" ? t("vault.folderPlaceholder") : t("vault.docPlaceholder")
            }
          />
        </div>
      </ToneDialog>

      {/* Delete Entry Confirmation */}
      <ToneConfirmDialog
        open={pendingDelete !== null}
        onClose={() => {
          if (!deleting) onCloseDeleteDialog();
        }}
        onConfirm={onConfirmDelete}
        title={
          pendingDelete && (pendingDelete.is_dir || pendingDelete.kind === "folder")
            ? t("vault.deleteFolderTitle")
            : t("vault.deleteFileTitle")
        }
        message={pendingDelete ? t("vault.deleteConfirm", { name: pendingDelete.name }) : undefined}
        confirmLabel={t("vault.confirmDelete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deleting}
        locale={toneLocale}
      />

      {/* Unsaved File Draft Confirmation */}
      <ToneConfirmDialog
        open={pendingNavAction !== null}
        onClose={onClosePendingNav}
        onConfirm={onConfirmPendingNav}
        title={t("vault.ext.unsavedFileTitle")}
        message={t("vault.ext.unsavedFileMessage")}
        confirmLabel={t("meetings.ext.discardAndSwitch")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />
    </>
  );
}
