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
  const isZh = toneLocale === "zh";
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
      setErrorMsg(
        isZh ? "YAML 文件超过 2 MiB 上限，请精简后再导入。" : "YAML file exceeds the 2 MiB limit.",
      );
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
      setErrorMsg(
        isZh
          ? "YAML 内容超过 2 MiB 上限，请精简后再导入。"
          : "YAML content exceeds the 2 MiB limit.",
      );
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
        setErrorMsg(
          isZh
            ? "导入已完成但未返回流程对象，请刷新列表查看。"
            : "Import succeeded without workflow payload.",
        );
        return;
      }
      toneToast.success(
        isZh
          ? `已导入「${res.workflow.name}」，正在打开画布`
          : `Imported "${res.workflow.name}", opening canvas`,
      );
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
      title={isZh ? "导入 Dify 工作流（YAML）" : "Import Dify Workflow (YAML)"}
      description={
        isZh
          ? "支持 Dify DSL v0.1–v0.7 导出文件：先预览节点映射覆盖率与待绑定资源，再一键生成 FDBase 画布流程。"
          : "Supports Dify DSL v0.1–v0.7 YAML exports: preview node coverage and pending bindings before opening in the v2 canvas."
      }
    >
      <div className="min-w-0 space-y-4">
        {/* Upload + Paste Source */}
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <ToneLabel htmlFor="dify-yaml-input">
              {isZh ? "上传或粘贴 .yml / .yaml 文件内容" : "Upload or paste .yml / .yaml content"}
            </ToneLabel>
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
                aria-label={isZh ? "选择 YAML 文件" : "Choose YAML file"}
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
                {isZh ? "选择 YAML 文件" : "Choose YAML File"}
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
            placeholder={
              isZh
                ? "粘贴 Dify 导出的 YAML（包含 app / workflow.graph.nodes）..."
                : "Paste Dify exported YAML (containing app / workflow.graph.nodes)..."
            }
            className="font-mono text-xs"
          />

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_auto] sm:items-end">
            <div className="space-y-1">
              <ToneLabel htmlFor="dify-import-name">
                {isZh ? "导入后的流程名称（可选）" : "Workflow Name (Optional)"}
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
                placeholder={
                  isZh ? "留空则使用 YAML 内的应用名称" : "Defaults to app.name from YAML"
                }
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
              {isZh ? "诊断预览" : "Preview & Diagnose"}
            </ToneButton>
          </div>
        </div>

        {errorMsg && (
          <ToneAlert tone="danger" title={isZh ? "解析失败" : "Import Error"}>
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
                  {isZh
                    ? `节点还原 ${preview.mapped_nodes}/${preview.total_nodes} (${preview.coverage_percent}%)`
                    : `Mapped ${preview.mapped_nodes}/${preview.total_nodes} (${preview.coverage_percent}%)`}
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
                    {isZh
                      ? `待重新绑定知识库（${preview.missing_knowledge_bases.length}）`
                      : `Knowledge Bases to Rebind (${preview.missing_knowledge_bases.length})`}
                  </span>
                </div>
                <ul className="space-y-1 text-xs text-[var(--tone-ink-muted)]">
                  {preview.missing_knowledge_bases.map((kb) => (
                    <li
                      key={kb.node_id}
                      className="flex flex-wrap items-center justify-between gap-1"
                    >
                      <span className="font-medium text-[var(--tone-ink)]">{kb.node_name}</span>
                      <span>
                        {isZh
                          ? "导入后在画布选择 FDBase 知识空间"
                          : "Select an FDBase Space in canvas"}
                      </span>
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
                    {isZh
                      ? `待绑定安全凭据（${preview.missing_credentials.length}）`
                      : `Credentials to Bind (${preview.missing_credentials.length})`}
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
                    {isZh
                      ? `已安全降级占位节点（${preview.unsupported_nodes.length}）`
                      : `Degraded Placeholder Nodes (${preview.unsupported_nodes.length})`}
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
                label={
                  isZh
                    ? `查看诊断明细（DSL ${preview.dsl_version}）`
                    : `View Diagnostic Details (DSL ${preview.dsl_version})`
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
            {isZh ? "取消" : "Cancel"}
          </ToneButton>
          <ToneButton
            type="button"
            variant="primary"
            size="sm"
            loading={busyMode === "import"}
            disabled={busy || !yamlText.trim()}
            onClick={() => void handleConfirmImport()}
          >
            {isZh ? "一键导入并进入画布" : "Import & Open Canvas"}
          </ToneButton>
        </div>
      </div>
    </ToneDialog>
  );
}
