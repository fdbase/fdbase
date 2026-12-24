import { HardDriveUpload } from "lucide-react";

import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { useI18n } from "@/lib/i18n";
import type { OfflineBundleImportResult } from "@/types";

import { formatBytes } from "./system-version-utils";

export interface SystemOfflineBundleSectionProps {
  selectedBundleFile: File | null;
  uploadQueue: ToneUploadFile[];
  uploadingBundle: boolean;
  bundleResult: OfflineBundleImportResult | null;
  bundleError: string | null;
  bundleStagedVersion: string;
  bundleSeq: number | undefined;
  bundleFileCount: number;
  currentVersionClean: string;
  onFilesSelected: (files: File[]) => void;
  onRemoveFile: () => void;
  onUpload: () => void;
  onDismissError: () => void;
}

export function SystemOfflineBundleSection({
  selectedBundleFile,
  uploadQueue,
  uploadingBundle,
  bundleResult,
  bundleError,
  bundleStagedVersion,
  bundleSeq,
  bundleFileCount,
  currentVersionClean,
  onFilesSelected,
  onRemoveFile,
  onUpload,
  onDismissError,
}: SystemOfflineBundleSectionProps) {
  const { toneLocale, t } = useI18n();

  return (
    <ToneSettingsSection
      title={t("update.offline.title")}
      hint={t("update.offline.hint")}
      bordered
      action={
        <ToneButton
          variant="secondary"
          size="sm"
          className="min-h-11 sm:min-h-0"
          disabled={!selectedBundleFile || uploadingBundle}
          loading={uploadingBundle}
          onClick={onUpload}
        >
          <HardDriveUpload
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          {uploadingBundle ? t("update.offline.uploading") : t("update.offline.uploadBtn")}
        </ToneButton>
      }
    >
      <div className="space-y-3">
        <ToneFileDropzone
          files={uploadQueue}
          accept=".fdbpkg"
          multiple={false}
          maxFiles={1}
          disabled={uploadingBundle}
          hint={t("update.offline.dropHint")}
          locale={toneLocale}
          onFilesSelected={onFilesSelected}
          onRemoveFile={onRemoveFile}
        />

        {bundleResult && (
          <ToneAlert tone="success" title={t("update.offline.successTitle")} locale={toneLocale}>
            <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)]">
              {t("update.offline.successDesc", {
                seq: bundleSeq ?? 0,
                version: bundleStagedVersion || currentVersionClean,
                files: bundleFileCount,
                size: formatBytes(bundleResult.total_bytes),
              })}
            </span>
          </ToneAlert>
        )}

        {bundleError && (
          <ToneAlert
            tone="destructive"
            title={t("update.offline.failedTitle")}
            dismissible
            onDismiss={onDismissError}
            locale={toneLocale}
          >
            {bundleError}
          </ToneAlert>
        )}
      </div>
    </ToneSettingsSection>
  );
}
