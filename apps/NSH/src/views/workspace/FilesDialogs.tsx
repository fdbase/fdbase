/** Rename Space File & Fallback Path Upload modal dialogs + helpers extracted from FilesView. */
import { type JSX, View } from "nsh";
import { resolvedLocale, t } from "../../lib/i18n";
import { ToneButton, ToneDialog, ToneInput } from "../../ui";

export function buildSafeCodeBlockMarkdown(code: string, language: string): string {
  let maxTicks = 0;
  for (const run of code.match(/`+/g) ?? []) {
    if (run.length > maxTicks) maxTicks = run.length;
  }
  const fence = "`".repeat(Math.max(3, maxTicks + 1));
  return `${fence}${language.replace(/[^a-zA-Z0-9_+-]/g, "") || "text"}\n${code}\n${fence}`;
}

export function filesCopy() {
  return resolvedLocale() === "zh-CN"
    ? { copyCode: "复制代码", copiedCode: "已复制", linesCount: (n: number) => `${n} 行`, itemsCount: (n: number) => `${n} 个项目` }
    : { copyCode: "Copy code", copiedCode: "Copied", linesCount: (n: number) => `${n} lines`, itemsCount: (n: number) => `${n} items` };
}

export interface FilesDialogsProps {
  renameOpen: boolean; renameValue: string; renameError: string | null;
  onRenameChange: (value: string) => void; onRenameClose: () => void; onRenameConfirm: () => void;
  ingestOpen: boolean; ingestPath: string; ingestError: string | null; ingesting: boolean;
  onIngestPathChange: (value: string) => void; onIngestClose: () => void; onIngestConfirm: () => void;
}

export function FilesDialogs(props: FilesDialogsProps): JSX.Element {
  return (
    <>
      <ToneDialog open={props.renameOpen} title={t("files.renameFile")} testID="files-rename-dialog" onClose={props.onRenameClose}
        footer={<View class="flex-row items-center gap-2"><ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onRenameClose} /><ToneButton label={t("common.save")} variant="primary" testID="files-confirm-rename-btn" onPress={props.onRenameConfirm} /></View>}>
        <ToneInput label={t("files.fileNameLabel")} value={props.renameValue} error={props.renameError} autoFocus={true} onChange={props.onRenameChange} onSubmit={props.onRenameConfirm} />
      </ToneDialog>

      <ToneDialog open={props.ingestOpen} title={t("files.uploadFile")} testID="files-ingest-dialog" onClose={props.onIngestClose}
        footer={<View class="flex-row items-center gap-2"><ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onIngestClose} /><ToneButton label={t("files.upload")} variant="primary" busy={props.ingesting} testID="files-confirm-ingest-btn" onPress={props.onIngestConfirm} /></View>}>
        <ToneInput label={t("files.filePathLabel")} value={props.ingestPath} placeholder={t("files.filePathPlaceholder")} error={props.ingestError} autoFocus={true} testID="files-ingest-path-input" onChange={props.onIngestPathChange} onSubmit={props.onIngestConfirm} />
      </ToneDialog>
    </>
  );
}
