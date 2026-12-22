import { Download, Package } from "lucide-react";
import { useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneDescriptions } from "@/components/ui/descriptions";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { useI18n } from "@/lib/i18n";
import type { SpaceSummary, SqpkgImportResponse } from "@/types";

function formatFileBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface SqpkgTabProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  onImported: () => void;
  onWorkspaceChanged?: () => void;
}

export function SqpkgTab({
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  onImported,
  onWorkspaceChanged,
}: SqpkgTabProps) {
  const { toneLocale, t } = useI18n();
  const [lastImportFile, setLastImportFile] = useState<File | null>(null);
  const [exportingSqpkg, setExportingSqpkg] = useState(false);
  const [importingSqpkg, setImportingSqpkg] = useState(false);
  const [uploadFiles, setUploadFiles] = useState<ToneUploadFile[]>([]);
  const [sqpkgResult, setSqpkgResult] = useState<SqpkgImportResponse | null>(null);
  const [sqpkgError, setSqpkgError] = useState<string | null>(null);
  const [sqpkgErrorKind, setSqpkgErrorKind] = useState<"export" | "import" | null>(null);

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      spaces.map((s) => ({
        value: s.slug,
        label: `${s.name} (${s.slug})`,
      })),
    [spaces],
  );

  async function handleExportSqpkg() {
    if (!selectedSpaceSlug || exportingSqpkg) return;
    setExportingSqpkg(true);
    setSqpkgError(null);
    setSqpkgErrorKind(null);
    try {
      const { blob, filename } = await api.exportSqpkg(selectedSpaceSlug);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      toneToast.success(t("devStudio.sqpkg.exportSuccess", { filename }));
    } catch (err) {
      setSqpkgErrorKind("export");
      setSqpkgError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingSqpkg(false);
    }
  }

  async function handleImportSqpkg(file: File | null) {
    if (!file || !selectedSpaceSlug || importingSqpkg) return;
    const fileId = `${file.name}-${file.lastModified}-${file.size}`;
    setLastImportFile(file);
    setImportingSqpkg(true);
    setSqpkgError(null);
    setSqpkgErrorKind(null);
    setSqpkgResult(null);
    setUploadFiles([
      {
        id: fileId,
        name: file.name,
        size: formatFileBytes(file.size),
        progress: 45,
        status: "uploading",
      },
    ]);
    try {
      const res = await api.importSqpkg(selectedSpaceSlug, file);
      setSqpkgResult(res);
      setUploadFiles([
        {
          id: fileId,
          name: file.name,
          size: formatFileBytes(file.size),
          progress: 100,
          status: "done",
        },
      ]);
      toneToast.success(t("devStudio.sqpkg.importSuccess"));
      onImported();
      onWorkspaceChanged?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setSqpkgErrorKind("import");
      setSqpkgError(message);
      setUploadFiles([
        {
          id: fileId,
          name: file.name,
          size: formatFileBytes(file.size),
          progress: 0,
          status: "error",
          error: message,
        },
      ]);
    } finally {
      setImportingSqpkg(false);
    }
  }

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--tone-border)] pb-3">
        <h2 className="flex items-center gap-2 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
          <Package
            className="h-4 w-4 text-[var(--tone-ink-secondary)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          {t("devStudio.sqpkg.title")}
        </h2>
        {spaceOptions.length > 0 && (
          <div className="w-56">
            <ToneSelect
              size="sm"
              value={selectedSpaceSlug}
              onValueChange={onSelectSpace}
              options={spaceOptions}
              aria-label={t("devStudio.sqpkg.spaceLabel")}
            />
          </div>
        )}
      </div>

      <div className="grid gap-6 md:grid-cols-2 md:items-start">
        <div className="space-y-3 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] p-5">
          <div className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
            {t("devStudio.sqpkg.exportTitle")}
          </div>
          <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("devStudio.sqpkg.exportDesc")}
          </p>
          <ToneButton
            variant="primary"
            size="sm"
            loading={exportingSqpkg}
            disabled={!selectedSpaceSlug}
            onClick={() => void handleExportSqpkg()}
          >
            <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {exportingSqpkg ? t("devStudio.sqpkg.exporting") : t("devStudio.sqpkg.exportBtn")}
          </ToneButton>
        </div>

        <div className="space-y-3">
          <div className="space-y-1">
            <div className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
              {t("devStudio.sqpkg.importTitle")}
            </div>
            <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("devStudio.sqpkg.importDesc")}
            </p>
          </div>
          <ToneFileDropzone
            files={uploadFiles}
            accept=".zip,.sqpkg,.sqpkg.zip,.json,application/zip,application/json"
            multiple={false}
            maxFiles={1}
            disabled={!selectedSpaceSlug || importingSqpkg}
            hint=".sqpkg / .sqpkg.zip / .json"
            onFilesSelected={(selected) => {
              const first = selected[0] ?? null;
              if (first) void handleImportSqpkg(first);
            }}
            onRemoveFile={(id) => {
              setUploadFiles((prev) => prev.filter((item) => item.id !== id));
              setLastImportFile(null);
            }}
            onRetryFile={() => {
              if (lastImportFile) {
                void handleImportSqpkg(lastImportFile);
              }
            }}
            locale={toneLocale}
          />
        </div>
      </div>

      {sqpkgError && (
        <ToneAlert
          tone="destructive"
          title={
            sqpkgErrorKind === "export"
              ? toneLocale === "zh"
                ? "导出套件失败"
                : "Export Failed"
              : t("devStudio.sqpkg.importBlocked")
          }
          dismissible
          onDismiss={() => {
            setSqpkgError(null);
            setSqpkgErrorKind(null);
          }}
          action={
            sqpkgErrorKind === "export" || lastImportFile ? (
              <ToneButton
                variant="ghost"
                size="xs"
                onClick={() => {
                  if (sqpkgErrorKind === "export") {
                    void handleExportSqpkg();
                  } else if (lastImportFile) {
                    void handleImportSqpkg(lastImportFile);
                  }
                }}
              >
                {toneLocale === "zh" ? "重试" : "Retry"}
              </ToneButton>
            ) : undefined
          }
        >
          {sqpkgError}
        </ToneAlert>
      )}

      {sqpkgResult && (
        <ToneCallout tone="success" title={t("devStudio.sqpkg.importSuccess")} locale={toneLocale}>
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <ToneBadge tone="neutral">{t("devStudio.sqpkg.zeroBinaryPass")}</ToneBadge>
              <ToneBadge tone="neutral">{t("devStudio.sqpkg.skillScanPass")}</ToneBadge>
            </div>
            {(sqpkgResult.package_name || sqpkgResult.summary) && (
              <ToneDescriptions
                bordered={false}
                columns={2}
                items={[
                  ...(sqpkgResult.package_name
                    ? [
                        {
                          id: "pkg",
                          label: toneLocale === "zh" ? "套件包" : "Package",
                          value: `${sqpkgResult.package_name}${sqpkgResult.version ? `@${sqpkgResult.version}` : ""}`,
                          mono: true,
                        },
                      ]
                    : []),
                  ...(sqpkgResult.summary
                    ? [
                        {
                          id: "summary",
                          label: toneLocale === "zh" ? "摘要" : "Summary",
                          value: sqpkgResult.summary,
                        },
                      ]
                    : []),
                ]}
              />
            )}
          </div>
        </ToneCallout>
      )}
    </section>
  );
}
