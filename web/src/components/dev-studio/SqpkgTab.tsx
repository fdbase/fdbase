import { Download, Layers, Package } from "lucide-react";
import { useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneDescriptions } from "@/components/ui/descriptions";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { useDataT } from "@/lib/api-data";
import { apiWorkflowsStudio, type SQPKGInspectResult } from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { SpaceSummary, SqpkgImportResponse } from "@/types";

interface OfficialStarterPack {
  kitSlug: string;
  titleEn: string;
  titleZh: string;
  descEn: string;
  descZh: string;
  highlights: ReadonlyArray<string>;
}

const OFFICIAL_STARTER_PACKS: ReadonlyArray<OfficialStarterPack> = [
  {
    kitSlug: "trade-quote-starter",
    titleEn: "Trade Quote & Export Docs Starter Pack",
    titleZh: "外贸全链路报价与单证套件",
    descEn:
      "Declarative export quotation tables, Incoterms 2020 margin guardrails, HS tariff lookup, Proforma Invoice skill, and HITL discount approval.",
    descZh:
      "纯声明式外贸行业样板套件，涵盖询盘建档、Incoterms 2020 报价毛利测算、HS 编码台账、形式发票 (PI) 技能与低毛利 HITL 审批。",
    highlights: ["Incoterms 2020", "HS Code", "SKILL.md", "HITL Gate"],
  },
  {
    kitSlug: "sales-crm-starter",
    titleEn: "SMB Sales Leads & Pipeline CRM Starter Pack",
    titleZh: "SMB 销售线索与商机漏斗套件",
    descEn:
      "Lead intake tables, Kanban deal pipeline, AI BANT deal qualification skill, and HITL special-discount approval.",
    descZh:
      "纯声明式 SMB 销售线索与商机漏斗套件，内置线索多维表、看板漏斗、AI 商机评分技能与特价折扣 HITL 审批。",
    highlights: ["Kanban CRM", "AI BANT", "SKILL.md", "HITL Gate"],
  },
];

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
  const tData = useDataT();
  const [installingKit, setInstallingKit] = useState<string | null>(null);
  const [lastImportFile, setLastImportFile] = useState<File | null>(null);
  const [exportingSqpkg, setExportingSqpkg] = useState(false);
  const [importingSqpkg, setImportingSqpkg] = useState(false);
  const [inspectingSqpkg, setInspectingSqpkg] = useState(false);
  const [inspectPreview, setInspectPreview] = useState<SQPKGInspectResult | null>(null);
  const [uploadFiles, setUploadFiles] = useState<ToneUploadFile[]>([]);

  async function handleInspectSqpkg(file: File | null) {
    if (!file || !selectedSpaceSlug) return;
    setLastImportFile(file);
    setInspectingSqpkg(true);
    setInspectPreview(null);
    setSqpkgError(null);
    setSqpkgResult(null);
    const fileId = `${file.name}-${file.lastModified}-${file.size}`;
    setUploadFiles([
      {
        id: fileId,
        name: file.name,
        size: formatFileBytes(file.size),
        progress: 60,
        status: "uploading",
      },
    ]);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const CHUNK_SIZE = 0x8000;
      const chunks: string[] = [];
      for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
        chunks.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE)));
      }
      const b64 = btoa(chunks.join(""));
      const preview = await apiWorkflowsStudio.inspectSQPKG(selectedSpaceSlug, b64);
      setInspectPreview(preview);
      setUploadFiles([
        {
          id: fileId,
          name: file.name,
          size: formatFileBytes(file.size),
          progress: 100,
          status: "done",
        },
      ]);
    } catch (err) {
      const msg = formatHumanError(err, t).message;
      setSqpkgErrorKind("import");
      setSqpkgError(msg);
      setUploadFiles([
        {
          id: fileId,
          name: file.name,
          size: formatFileBytes(file.size),
          progress: 0,
          status: "error",
          error: msg,
        },
      ]);
    } finally {
      setInspectingSqpkg(false);
    }
  }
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

  async function handleInstallStarterPack(pack: OfficialStarterPack) {
    if (!selectedSpaceSlug || installingKit) return;
    setInstallingKit(pack.kitSlug);
    setSqpkgError(null);
    setSqpkgErrorKind(null);
    try {
      await api.installSampleKit(selectedSpaceSlug, pack.kitSlug);
      toneToast.success(
        tData("ext.center.packInstalledToast", {
          name: toneLocale === "zh" ? pack.titleZh : pack.titleEn,
          space: selectedSpaceSlug,
        }),
      );
      onImported();
      onWorkspaceChanged?.();
    } catch (err) {
      const msg = formatHumanError(err, t).message;
      setSqpkgErrorKind("import");
      setSqpkgError(msg);
      toneToast.error(msg);
    } finally {
      setInstallingKit(null);
    }
  }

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
      setSqpkgError(formatHumanError(err, t).message);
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
      const message = formatHumanError(err, t).message;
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
    <section className="min-w-0 max-w-full space-y-5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--tone-border)] pb-3">
        <h2 className="flex items-center gap-2 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
          <Package
            className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          {t("devStudio.sqpkg.title")}
        </h2>
        {spaceOptions.length > 0 && (
          <div className="w-full sm:w-56">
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

      {/* Official Industry Starter Packs */}
      <div className="space-y-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-1.5 text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
            <Layers
              className="h-3.5 w-3.5 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {tData("ext.center.officialPacksTitle")}
          </div>
          <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {tData("ext.center.officialPacksDesc")}
          </p>
        </div>

        <div className="grid min-w-0 gap-3 md:grid-cols-2">
          {OFFICIAL_STARTER_PACKS.map((pack) => {
            const title = toneLocale === "zh" ? pack.titleZh : pack.titleEn;
            const desc = toneLocale === "zh" ? pack.descZh : pack.descEn;
            const isInstalling = installingKit === pack.kitSlug;
            return (
              <ToneCard key={pack.kitSlug} className="min-w-0">
                <ToneCardContent className="flex h-full min-w-0 flex-col justify-between gap-3 p-4">
                  <div className="min-w-0 space-y-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <span className="min-w-0 break-words text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                        {title}
                      </span>
                      <ToneBadge tone="neutral" className="shrink-0 font-mono">
                        {pack.kitSlug}
                      </ToneBadge>
                    </div>
                    <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {desc}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {pack.highlights.map((h) => (
                        <ToneBadge key={h} tone="neutral">
                          {h}
                        </ToneBadge>
                      ))}
                    </div>
                  </div>
                  <div className="flex justify-end border-t border-[var(--tone-border-subtle)] pt-2.5">
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      loading={isInstalling}
                      disabled={!selectedSpaceSlug || Boolean(installingKit)}
                      onClick={() => void handleInstallStarterPack(pack)}
                    >
                      {isInstalling
                        ? tData("ext.center.installingPack")
                        : tData("ext.center.installPackBtn")}
                    </ToneButton>
                  </div>
                </ToneCardContent>
              </ToneCard>
            );
          })}
        </div>
      </div>

      <div className="grid min-w-0 gap-6 md:grid-cols-2 md:items-start">
        <div className="min-w-0 space-y-3 rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)] p-4 sm:p-5">
          <div className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
            {t("devStudio.sqpkg.exportTitle")}
          </div>
          <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("devStudio.sqpkg.exportDesc")}
          </p>
          <ToneButton
            variant={inspectPreview ? "secondary" : "primary"}
            size="sm"
            loading={exportingSqpkg}
            disabled={!selectedSpaceSlug}
            onClick={() => void handleExportSqpkg()}
          >
            <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {exportingSqpkg ? t("devStudio.sqpkg.exporting") : t("devStudio.sqpkg.exportBtn")}
          </ToneButton>
        </div>

        <div className="min-w-0 space-y-3">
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
            accept=".zip,.sqpkg,.sqpkg.zip,application/zip"
            multiple={false}
            maxFiles={1}
            disabled={!selectedSpaceSlug || importingSqpkg || inspectingSqpkg}
            hint=".sqpkg / .sqpkg.zip / .zip"
            onFilesSelected={(selected) => {
              const first = selected[0] ?? null;
              if (first) void handleInspectSqpkg(first);
            }}
            onRemoveFile={(id) => {
              setUploadFiles((prev) => prev.filter((item) => item.id !== id));
              setLastImportFile(null);
              setInspectPreview(null);
            }}
            onRetryFile={() => {
              if (lastImportFile) {
                void handleInspectSqpkg(lastImportFile);
              }
            }}
            locale={toneLocale}
          />
          {inspectPreview && lastImportFile && (
            <div className="min-w-0 space-y-2.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <ToneBadge tone="success">
                    {toneLocale === "zh" ? "安全审计通过 (Dry-Run)" : "Security Audit Passed"}
                  </ToneBadge>
                  <span className="break-all font-mono font-semibold text-[var(--tone-ink)]">
                    {inspectPreview.manifest.name}@{inspectPreview.manifest.version}
                  </span>
                </div>
                <span className="font-mono text-xs text-[var(--tone-ink-muted)] tone-tabular">
                  {inspectPreview.audit.file_count} files ·{" "}
                  {formatFileBytes(inspectPreview.audit.total_bytes)}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <ToneBadge tone="neutral" className="tone-tabular">
                  Tables: {inspectPreview.tables.length}
                  {inspectPreview.existing_tables.length > 0
                    ? ` (${inspectPreview.existing_tables.length} existing)`
                    : ""}
                </ToneBadge>
                <ToneBadge tone="neutral" className="tone-tabular">
                  Skills: {inspectPreview.skills.length}
                  {inspectPreview.existing_skills.length > 0
                    ? ` (${inspectPreview.existing_skills.length} existing)`
                    : ""}
                </ToneBadge>
                <ToneBadge tone="neutral" className="tone-tabular">
                  Apps: {inspectPreview.apps.length}
                  {inspectPreview.existing_apps.length > 0
                    ? ` (${inspectPreview.existing_apps.length} existing)`
                    : ""}
                </ToneBadge>
                <ToneBadge tone="neutral" className="tone-tabular">
                  Workflows: {inspectPreview.workflows.length}
                </ToneBadge>
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <ToneButton
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setInspectPreview(null);
                    setLastImportFile(null);
                    setUploadFiles([]);
                  }}
                >
                  {t("common.cancel")}
                </ToneButton>
                <ToneButton
                  size="xs"
                  variant="primary"
                  loading={importingSqpkg}
                  onClick={() => {
                    setInspectPreview(null);
                    void handleImportSqpkg(lastImportFile);
                  }}
                >
                  {toneLocale === "zh" ? "确认导入至空间" : "Confirm Import"}
                </ToneButton>
              </div>
            </div>
          )}
        </div>
      </div>

      {sqpkgError && (
        <ToneAlert
          tone="destructive"
          title={
            sqpkgErrorKind === "export"
              ? t("devStudio.sqpkg.exportFailedTitle")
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
                {t("common.retry")}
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
                          label: t("devStudio.sqpkg.pkgLabel"),
                          value: `${sqpkgResult.package_name}${sqpkgResult.version ? `@${sqpkgResult.version}` : ""}`,
                          mono: true,
                        },
                      ]
                    : []),
                  ...(sqpkgResult.summary
                    ? [
                        {
                          id: "summary",
                          label: t("devStudio.sqpkg.summaryLabel"),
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
