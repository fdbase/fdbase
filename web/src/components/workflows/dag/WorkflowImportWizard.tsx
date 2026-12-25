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
import { ToneSeparator } from "@/components/ui/separator";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import {
  apiWorkflowsStudio,
  type DifyImportResponse,
  type DifyImportResult,
} from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import type { WorkflowItem } from "@/types";

const MAX_DIFY_YAML_BYTES = 2 * 1024 * 1024;

export interface WorkflowImportWizardProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  spaceSlug: string;
  onImported: (workflow: WorkflowItem) => void;
}

export function WorkflowImportWizard({
  open,
  onOpenChange,
  spaceSlug,
  onImported,
}: WorkflowImportWizardProps) {
  const { toneLocale, t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [yamlText, setYamlText] = useState("");
  const [fileName, setFileName] = useState("");
  const [customName, setCustomName] = useState("");
  const [preview, setPreview] = useState<DifyImportResult | null>(null);
  const [busyMode, setBusyMode] = useState<"idle" | "preview" | "import">("idle");
  const [errorMsg, setErrorMsg] = useState("");

  const resetState = () => {
    setYamlText("");
    setFileName("");
    setCustomName("");
    setPreview(null);
    setErrorMsg("");
    setBusyMode("idle");
  };

  const handleClose = () => {
    if (busyMode !== "idle") return;
    onOpenChange(false);
  };

  const handleFileSelected = async (file: File | null | undefined) => {
    if (!file) return;
    if (file.size > MAX_DIFY_YAML_BYTES) {
      setErrorMsg(t("workflows.import.fileTooLarge"));
      return;
    }
    try {
      const content = await file.text();
      setYamlText(content);
      setFileName(file.name);
      setPreview(null);
      setErrorMsg("");
    } catch (err) {
      setErrorMsg(formatHumanError(err, t).message);
    }
  };

  const handlePreview = async () => {
    if (!yamlText.trim() || !spaceSlug) return;
    if (new Blob([yamlText]).size > MAX_DIFY_YAML_BYTES) {
      setErrorMsg(t("workflows.import.contentTooLarge"));
      return;
    }
    setBusyMode("preview");
    setErrorMsg("");
    try {
      const res: DifyImportResponse = await apiWorkflowsStudio.importDifyWorkflow(spaceSlug, {
        yaml: yamlText,
        name: customName.trim() || undefined,
        dry_run: true,
      });
      setPreview(res.result);
      if (!customName.trim() && res.result.workflow_name) {
        setCustomName(res.result.workflow_name);
      }
    } catch (err) {
      setPreview(null);
      setErrorMsg(formatHumanError(err, t).message);
    } finally {
      setBusyMode("idle");
    }
  };

  const handleConfirmImport = async () => {
    if (!yamlText.trim() || !spaceSlug) return;
    setBusyMode("import");
    setErrorMsg("");
    try {
      const res: DifyImportResponse = await apiWorkflowsStudio.importDifyWorkflow(spaceSlug, {
        yaml: yamlText,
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
  const coverageTone =
    preview && preview.coverage_percent >= 80
      ? "success"
      : preview && preview.coverage_percent >= 50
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
        {/* Upload + Paste Source */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ToneLabel htmlFor="dify-yaml-input">{t("workflows.import.sourceLabel")}</ToneLabel>
            <div className="flex items-center gap-2">
              {fileName && (
                <ToneBadge tone="neutral" className="max-w-48 truncate text-xs">
                  {fileName}
                </ToneBadge>
              )}
              <input
                ref={fileInputRef}
                type="file"
                accept=".yml,.yaml,text/yaml,application/x-yaml"
                className="hidden"
                aria-label={t("workflows.import.chooseFile")}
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
                {t("workflows.import.chooseFile")}
              </ToneButton>
            </div>
          </div>

          <ToneTextarea
            id="dify-yaml-input"
            rows={7}
            value={yamlText}
            onChange={(e) => {
              setYamlText(e.target.value);
              setPreview(null);
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && yamlText.trim() && !busy) {
                e.preventDefault();
                void handlePreview();
              }
            }}
            placeholder={t("workflows.import.yamlPlaceholder")}
            className="font-mono text-xs"
          />

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_auto] sm:items-end">
            <div className="space-y-1">
              <ToneLabel htmlFor="dify-import-name">
                {t("workflows.import.workflowNameLabel")}
              </ToneLabel>
              <ToneInput
                id="dify-import-name"
                size="sm"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === "Enter" && yamlText.trim() && !busy) {
                    e.preventDefault();
                    void handlePreview();
                  }
                }}
                placeholder={t("workflows.import.workflowNamePlaceholder")}
              />
            </div>
            <ToneButton
              type="button"
              variant="secondary"
              size="sm"
              loading={busyMode === "preview"}
              disabled={busy || !yamlText.trim()}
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

        {/* Dry-Run Diagnostics Report */}
        {preview && (
          <div className="space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <CheckCircle2
                  className="h-4 w-4 shrink-0 text-[var(--tone-accent)]"
                  strokeWidth={TONE_ICON_STROKE}
                />
                <span className="truncate text-sm font-semibold text-[var(--tone-ink)]">
                  {preview.workflow_name}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <ToneBadge tone={coverageTone} className="text-xs">
                  {t("workflows.import.coverageBadge", {
                    mapped: preview.mapped_nodes,
                    total: preview.total_nodes,
                    percent: preview.coverage_percent,
                  })}
                </ToneBadge>
                <ToneBadge tone="neutral" className="text-xs">
                  {preview.trigger_type}
                </ToneBadge>
              </div>
            </div>

            {preview.missing_knowledge_bases.length > 0 && (
              <div className="space-y-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] p-2.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                  <Database
                    className="h-3.5 w-3.5 text-[var(--tone-warning-ink)]"
                    strokeWidth={TONE_ICON_STROKE}
                  />
                  <span>
                    {t("workflows.import.missingKbTitle", {
                      count: preview.missing_knowledge_bases.length,
                    })}
                  </span>
                </div>
                <ul className="space-y-1 text-xs text-[var(--tone-ink-muted)]">
                  {preview.missing_knowledge_bases.map((kb) => (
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

            {preview.missing_credentials.length > 0 && (
              <div className="space-y-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] p-2.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                  <KeyRound
                    className="h-3.5 w-3.5 text-[var(--tone-warning-ink)]"
                    strokeWidth={TONE_ICON_STROKE}
                  />
                  <span>
                    {t("workflows.import.missingCredTitle", {
                      count: preview.missing_credentials.length,
                    })}
                  </span>
                </div>
                <ul className="space-y-1 text-xs text-[var(--tone-ink-muted)]">
                  {preview.missing_credentials.map((cred, idx) => (
                    <li
                      key={`${cred.node_id || cred.provider}-${idx}`}
                      className="flex flex-wrap items-center justify-between gap-1"
                    >
                      <span className="font-medium text-[var(--tone-ink)]">
                        {cred.node_name ? `${cred.node_name} · ${cred.provider}` : cred.provider}
                      </span>
                      <ToneBadge tone="neutral" className="text-xs">
                        {cred.kind}
                      </ToneBadge>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {preview.unsupported_nodes.length > 0 && (
              <div className="space-y-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] p-2.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--tone-ink)]">
                  <AlertTriangle
                    className="h-3.5 w-3.5 text-[var(--tone-warning-ink)]"
                    strokeWidth={TONE_ICON_STROKE}
                  />
                  <span>
                    {t("workflows.import.unsupportedNodesTitle", {
                      count: preview.unsupported_nodes.length,
                    })}
                  </span>
                </div>
                <ul className="space-y-1 text-xs text-[var(--tone-ink-muted)]">
                  {preview.unsupported_nodes.map((u) => (
                    <li
                      key={u.node_id}
                      className="flex flex-wrap items-center justify-between gap-1"
                    >
                      <span className="font-medium text-[var(--tone-ink)]">{u.node_name}</span>
                      <ToneBadge tone="warning" className="text-xs">
                        {u.dify_type}
                      </ToneBadge>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {preview.warnings.length > 0 && (
              <ToneL2Disclosure
                label={t("workflows.import.diagnosticDetails", { version: preview.dsl_version })}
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
            disabled={busy || !yamlText.trim()}
            onClick={() => void handleConfirmImport()}
          >
            {t("workflows.import.confirmButton")}
          </ToneButton>
        </div>
      </div>
    </ToneDialog>
  );
}
