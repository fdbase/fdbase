import { AlertTriangle, CheckCircle2, Database, FileCode2, KeyRound, Upload } from "lucide-react";
import { useRef, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDialog } from "@/components/ui/dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneLabel } from "@/components/ui/label";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import {
  apiWorkflowsStudio,
  type DifyImportResponse,
  type N8nImportResponse,
} from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import type { WorkflowItem } from "@/types";

import {
  normalizeDifyPreview,
  normalizeN8nPreview,
  type ImportSourceMode,
  type NormalizedImportPreview,
} from "./import-normalizer";

export type { ImportSourceMode } from "./import-normalizer";

const MAX_IMPORT_BYTES = 2 * 1024 * 1024;

export interface WorkflowImportWizardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceSlug: string;
  onImported: (workflow: WorkflowItem) => void;
  defaultSource?: ImportSourceMode;
}

export function WorkflowImportWizard({
  open,
  onOpenChange,
  spaceSlug,
  onImported,
  defaultSource = "dify",
}: WorkflowImportWizardProps) {
  const { toneLocale, t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [sourceMode, setSourceMode] = useState<ImportSourceMode>(defaultSource);
  const [rawContent, setRawContent] = useState("");
  const [fileName, setFileName] = useState("");
  const [customName, setCustomName] = useState("");
  const [preview, setPreview] = useState<NormalizedImportPreview | null>(null);
  const [busyMode, setBusyMode] = useState<"idle" | "preview" | "import">("idle");
  const [errorMsg, setErrorMsg] = useState("");

  const resetState = () => {
    setRawContent("");
    setFileName("");
    setCustomName("");
    setPreview(null);
    setErrorMsg("");
    setBusyMode("idle");
  };

  const handleSwitchSource = (next: ImportSourceMode) => {
    if (next === sourceMode || busyMode !== "idle") return;
    setSourceMode(next);
    setPreview(null);
    setErrorMsg("");
  };

  const handleClose = () => {
    if (busyMode !== "idle") return;
    onOpenChange(false);
  };

  const handleFileSelected = async (file: File | null | undefined) => {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      setErrorMsg(t("workflows.import.fileTooLarge"));
      return;
    }
    try {
      const content = await file.text();
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".json")) {
        setSourceMode("n8n");
      } else if (lower.endsWith(".yml") || lower.endsWith(".yaml")) {
        setSourceMode("dify");
      }
      setRawContent(content);
      setFileName(file.name);
      setPreview(null);
      setErrorMsg("");
    } catch (err) {
      setErrorMsg(formatHumanError(err, t).message);
    }
  };

  const handlePreview = async () => {
    if (!rawContent.trim() || !spaceSlug) return;
    if (new Blob([rawContent]).size > MAX_IMPORT_BYTES) {
      setErrorMsg(t("workflows.import.contentTooLarge"));
      return;
    }
    setBusyMode("preview");
    setErrorMsg("");
    try {
      let normalized: NormalizedImportPreview;
      if (sourceMode === "n8n") {
        const res: N8nImportResponse = await apiWorkflowsStudio.importN8nWorkflow(spaceSlug, {
          json: rawContent,
          name: customName.trim() || undefined,
          dry_run: true,
        });
        normalized = normalizeN8nPreview(res.result);
      } else {
        const res: DifyImportResponse = await apiWorkflowsStudio.importDifyWorkflow(spaceSlug, {
          yaml: rawContent,
          name: customName.trim() || undefined,
          dry_run: true,
        });
        normalized = normalizeDifyPreview(res.result);
      }
      setPreview(normalized);
      if (!customName.trim() && normalized.workflowName) {
        setCustomName(normalized.workflowName);
      }
    } catch (err) {
      setPreview(null);
      setErrorMsg(formatHumanError(err, t).message);
    } finally {
      setBusyMode("idle");
    }
  };

  const handleConfirmImport = async () => {
    if (!rawContent.trim() || !spaceSlug) return;
    setBusyMode("import");
    setErrorMsg("");
    try {
      const res: DifyImportResponse | N8nImportResponse =
        sourceMode === "n8n"
          ? await apiWorkflowsStudio.importN8nWorkflow(spaceSlug, {
              json: rawContent,
              name: customName.trim() || undefined,
              dry_run: false,
            })
          : await apiWorkflowsStudio.importDifyWorkflow(spaceSlug, {
              yaml: rawContent,
              name: customName.trim() || undefined,
              dry_run: false,
            });
      if (!res.workflow) {
        setErrorMsg(t("workflows.import.missingWorkflowPayload"));
        return;
      }
      toneToast.success(t("workflows.import.importedToast", { name: res.workflow.name }));
      const created = res.workflow as unknown as WorkflowItem;
      resetState();
      onOpenChange(false);
      onImported(created);
    } catch (err) {
      setErrorMsg(formatHumanError(err, t).message);
    } finally {
      setBusyMode("idle");
    }
  };

  const busy = busyMode !== "idle";
  const isN8n = sourceMode === "n8n";
  const coverageTone =
    preview && preview.coveragePercent >= 80
      ? "success"
      : preview && preview.coveragePercent >= 50
        ? "warning"
        : "neutral";

  return (
    <ToneDialog
      open={open}
      onClose={handleClose}
      maxWidth="xl"
      locale={toneLocale}
      title={t("workflows.import.dialogTitle")}
      description={t("workflows.import.dialogDescription")}
    >
      <div className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToneSegmentedControl<ImportSourceMode>
            size="sm"
            locale={toneLocale}
            aria-label={t("workflows.import.sourceModeLabel")}
            value={sourceMode}
            onChange={handleSwitchSource}
            options={[
              { value: "dify", label: t("workflows.import.tabDify") },
              { value: "n8n", label: t("workflows.import.tabN8n") },
            ]}
          />
          <div className="flex items-center gap-2">
            {fileName && (
              <ToneBadge tone="neutral" className="max-w-48 truncate text-xs">
                {fileName}
              </ToneBadge>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept={isN8n ? ".json,application/json" : ".yml,.yaml,text/yaml,application/x-yaml"}
              className="hidden"
              aria-label={
                isN8n ? t("workflows.import.chooseFileN8n") : t("workflows.import.chooseFile")
              }
              onChange={(e) => {
                void handleFileSelected(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
            <ToneButton
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="mr-1.5 h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
              {isN8n ? t("workflows.import.chooseFileN8n") : t("workflows.import.chooseFile")}
            </ToneButton>
          </div>
        </div>

        <div className="space-y-2.5">
          <ToneLabel htmlFor="workflow-import-input">
            {isN8n ? t("workflows.import.sourceLabelN8n") : t("workflows.import.sourceLabel")}
          </ToneLabel>

          <ToneTextarea
            id="workflow-import-input"
            rows={7}
            value={rawContent}
            onChange={(e) => {
              setRawContent(e.target.value);
              setPreview(null);
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && rawContent.trim() && !busy) {
                e.preventDefault();
                void handlePreview();
              }
            }}
            placeholder={
              isN8n ? t("workflows.import.n8nPlaceholder") : t("workflows.import.yamlPlaceholder")
            }
            className="font-mono text-xs"
          />

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_auto] sm:items-end">
            <div className="space-y-1">
              <ToneLabel htmlFor="workflow-import-name">
                {t("workflows.import.workflowNameLabel")}
              </ToneLabel>
              <ToneInput
                id="workflow-import-name"
                size="sm"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === "Enter" && rawContent.trim() && !busy) {
                    e.preventDefault();
                    void handlePreview();
                  }
                }}
                placeholder={
                  isN8n
                    ? t("workflows.import.workflowNamePlaceholderN8n")
                    : t("workflows.import.workflowNamePlaceholder")
                }
              />
            </div>
            <ToneButton
              type="button"
              variant="secondary"
              size="sm"
              loading={busyMode === "preview"}
              disabled={busy || !rawContent.trim()}
              onClick={() => void handlePreview()}
              className="min-h-[36px]"
            >
              <FileCode2 className="mr-1.5 h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} />
              {t("workflows.import.previewButton")}
            </ToneButton>
          </div>
        </div>

        {errorMsg && (
          <ToneAlert tone="danger" title={t("workflows.import.errorTitle")}>
            <span className="text-xs">{errorMsg}</span>
          </ToneAlert>
        )}

        {preview && (
          <div className="space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <CheckCircle2
                  className="h-4 w-4 shrink-0 text-[var(--tone-accent)]"
                  strokeWidth={TONE_ICON_STROKE}
                />
                <span className="truncate text-sm font-semibold text-[var(--tone-ink)]">
                  {preview.workflowName}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <ToneBadge tone={coverageTone} className="text-xs">
                  {t("workflows.import.coverageBadge", {
                    mapped: preview.mappedNodes,
                    total: preview.totalNodes,
                    percent: preview.coveragePercent,
                  })}
                </ToneBadge>
                <ToneBadge tone="neutral" className="text-xs">
                  {preview.triggerType}
                </ToneBadge>
              </div>
            </div>

            {preview.hasLangchainNodes && (
              <ToneAlert tone="warning" title={t("workflows.import.langchainNoticeTitle")}>
                <span className="text-xs">{t("workflows.import.langchainNoticeBody")}</span>
              </ToneAlert>
            )}

            {preview.missingKnowledgeBases.length > 0 && (
              <div className="space-y-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] p-2.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                  <Database
                    className="h-3.5 w-3.5 text-[var(--tone-warning-ink)]"
                    strokeWidth={TONE_ICON_STROKE}
                  />
                  <span>
                    {t("workflows.import.missingKbTitle", {
                      count: preview.missingKnowledgeBases.length,
                    })}
                  </span>
                </div>
                <ul className="space-y-1 text-xs text-[var(--tone-ink-muted)]">
                  {preview.missingKnowledgeBases.map((kb) => (
                    <li
                      key={kb.node_id}
                      className="flex flex-wrap items-center justify-between gap-1"
                    >
                      <span className="font-medium text-[var(--tone-ink)]">{kb.node_name}</span>
                      <span>{t("workflows.import.missingKbHint")}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {preview.missingCredentials.length > 0 && (
              <div className="space-y-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] p-2.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                  <KeyRound
                    className="h-3.5 w-3.5 text-[var(--tone-warning-ink)]"
                    strokeWidth={TONE_ICON_STROKE}
                  />
                  <span>
                    {t("workflows.import.missingCredTitle", {
                      count: preview.missingCredentials.length,
                    })}
                  </span>
                </div>
                <ul className="space-y-1 text-xs text-[var(--tone-ink-muted)]">
                  {preview.missingCredentials.map((cred) => (
                    <li
                      key={cred.key}
                      className="flex flex-wrap items-center justify-between gap-1"
                    >
                      <span className="font-medium text-[var(--tone-ink)]">{cred.label}</span>
                      <ToneBadge tone="neutral" className="text-xs">
                        {cred.kind}
                      </ToneBadge>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {preview.unsupportedNodes.length > 0 && (
              <div className="space-y-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] p-2.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                  <AlertTriangle
                    className="h-3.5 w-3.5 text-[var(--tone-warning-ink)]"
                    strokeWidth={TONE_ICON_STROKE}
                  />
                  <span>
                    {t("workflows.import.unsupportedNodesTitle", {
                      count: preview.unsupportedNodes.length,
                    })}
                  </span>
                </div>
                <ul className="space-y-1 text-xs text-[var(--tone-ink-muted)]">
                  {preview.unsupportedNodes.map((u) => (
                    <li key={u.key} className="flex flex-wrap items-center justify-between gap-1">
                      <span className="font-medium text-[var(--tone-ink)]">{u.name}</span>
                      <ToneBadge tone="warning" className="text-xs">
                        {u.nodeType}
                      </ToneBadge>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {preview.warnings.length > 0 && (
              <ToneL2Disclosure
                label={
                  preview.dslVersion
                    ? t("workflows.import.diagnosticDetails", { version: preview.dslVersion })
                    : t("workflows.import.diagnosticDetailsN8n")
                }
                count={preview.warnings.length}
                locale={toneLocale}
              >
                <ul className="list-disc space-y-1 pl-4 text-xs text-[var(--tone-ink-muted)]">
                  {preview.warnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </ToneL2Disclosure>
            )}
          </div>
        )}

        <ToneSeparator decorative />

        <div className="flex flex-wrap items-center justify-end gap-2">
          <ToneButton type="button" variant="ghost" size="sm" disabled={busy} onClick={handleClose}>
            {t("common.cancel")}
          </ToneButton>
          <ToneButton
            type="button"
            variant="primary"
            size="sm"
            loading={busyMode === "import"}
            disabled={busy || !rawContent.trim()}
            onClick={() => void handleConfirmImport()}
          >
            {t("workflows.import.confirmButton")}
          </ToneButton>
        </div>
      </div>
    </ToneDialog>
  );
}
