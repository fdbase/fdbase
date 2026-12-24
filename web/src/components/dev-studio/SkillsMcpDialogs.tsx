import { FileUp, Layers, ScanSearch, ShieldAlert } from "lucide-react";
import type { ChangeEvent, DragEvent, KeyboardEvent, RefObject } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneTextarea } from "@/components/ui/textarea";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type {
  MCPExposure,
  MCPServerItem,
  MCPTransport,
  SkillItem,
  SkillScanResponse,
} from "@/types";

import {
  BUILTIN_SKILL_TEMPLATES,
  type BuiltinSkillTemplate,
  MALICIOUS_SKILL_SAMPLE,
} from "./skills-mcp-helpers";

export interface SkillsMcpDialogsProps {
  // Skill dialog
  skillDialogOpen: boolean;
  onCloseSkillDialog: () => void;
  editingSkill: SkillItem | null;
  savingSkill: boolean;
  skillError: string | null;
  onClearSkillError: () => void;
  skillSlug: string;
  onSkillSlugChange: (val: string) => void;
  skillName: string;
  onSkillNameChange: (val: string) => void;
  skillDescription: string;
  onSkillDescriptionChange: (val: string) => void;
  skillVersion: string;
  onSkillVersionChange: (val: string) => void;
  skillSpaceId: string;
  onSkillSpaceIdChange: (val: string) => void;
  skillScopeOptions: ReadonlyArray<ToneSelectOption>;
  skillContent: string;
  onSkillContentChange: (val: string) => void;
  scanningSkill: boolean;
  scanResult: SkillScanResponse | null;
  onClearScanResult: () => void;
  dragOverMd: boolean;
  onDragOverMdChange: (val: boolean) => void;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onFileInputChange: (e: ChangeEvent<HTMLInputElement>) => void;
  onMarkdownDrop: (e: DragEvent<HTMLDivElement>) => void;
  onApplyTemplate: (tpl: BuiltinSkillTemplate) => void;
  onRunSkillScan: () => void;
  onSaveSkill: () => void;
  onSkillKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;

  // MCP dialog
  mcpDialogOpen: boolean;
  onCloseMcpDialog: () => void;
  editingMcp: MCPServerItem | null;
  savingMcp: boolean;
  mcpError: string | null;
  onClearMcpError: () => void;
  mcpSlug: string;
  onMcpSlugChange: (val: string) => void;
  mcpName: string;
  onMcpNameChange: (val: string) => void;
  mcpTransport: MCPTransport;
  onMcpTransportChange: (val: MCPTransport) => void;
  mcpTransportOptions: ReadonlyArray<ToneSelectOption>;
  mcpEndpoint: string;
  onMcpEndpointChange: (val: string) => void;
  mcpExposure: MCPExposure;
  onMcpExposureChange: (val: MCPExposure) => void;
  mcpExposureOptions: ReadonlyArray<ToneSelectOption>;
  mcpAuthToken: string;
  onMcpAuthTokenChange: (val: string) => void;
  onSaveMcp: () => void;
  onMcpKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;

  // Delete confirm dialogs
  deleteSkillTarget: SkillItem | null;
  deletingSkill: boolean;
  onCancelDeleteSkill: () => void;
  onConfirmDeleteSkill: () => void;
  deleteMcpTarget: MCPServerItem | null;
  deletingMcp: boolean;
  onCancelDeleteMcp: () => void;
  onConfirmDeleteMcp: () => void;
}

export function SkillsMcpDialogs({
  skillDialogOpen,
  onCloseSkillDialog,
  editingSkill,
  savingSkill,
  skillError,
  onClearSkillError,
  skillSlug,
  onSkillSlugChange,
  skillName,
  onSkillNameChange,
  skillDescription,
  onSkillDescriptionChange,
  skillVersion,
  onSkillVersionChange,
  skillSpaceId,
  onSkillSpaceIdChange,
  skillScopeOptions,
  skillContent,
  onSkillContentChange,
  scanningSkill,
  scanResult,
  onClearScanResult,
  dragOverMd,
  onDragOverMdChange,
  fileInputRef,
  onFileInputChange,
  onMarkdownDrop,
  onApplyTemplate,
  onRunSkillScan,
  onSaveSkill,
  onSkillKeyDown,
  mcpDialogOpen,
  onCloseMcpDialog,
  editingMcp,
  savingMcp,
  mcpError,
  onClearMcpError,
  mcpSlug,
  onMcpSlugChange,
  mcpName,
  onMcpNameChange,
  mcpTransport,
  onMcpTransportChange,
  mcpTransportOptions,
  mcpEndpoint,
  onMcpEndpointChange,
  mcpExposure,
  onMcpExposureChange,
  mcpExposureOptions,
  mcpAuthToken,
  onMcpAuthTokenChange,
  onSaveMcp,
  onMcpKeyDown,
  deleteSkillTarget,
  deletingSkill,
  onCancelDeleteSkill,
  onConfirmDeleteSkill,
  deleteMcpTarget,
  deletingMcp,
  onCancelDeleteMcp,
  onConfirmDeleteMcp,
}: SkillsMcpDialogsProps) {
  const { toneLocale, locale, t } = useI18n();
  const tOps = useOpsT();

  return (
    <>
      {/* Create / Edit Skill Dialog */}
      <ToneDialog
        open={skillDialogOpen}
        onClose={() => {
          if (!savingSkill) onCloseSkillDialog();
        }}
        closeDisabled={savingSkill}
        title={
          editingSkill ? tOps("ops.devStudio.skills.editTitle") : t("devStudio.skills.dialog.title")
        }
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              loading={scanningSkill}
              disabled={savingSkill || !skillContent.trim()}
              onClick={onRunSkillScan}
            >
              <ScanSearch
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {scanningSkill
                ? tOps("ops.devStudio.skills.scanning")
                : tOps("ops.devStudio.skills.scanBtn")}
            </ToneButton>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={savingSkill}
              onClick={onCloseSkillDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton variant="primary" size="sm" loading={savingSkill} onClick={onSaveSkill}>
              {editingSkill ? t("common.save") : t("devStudio.skills.dialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {skillError && (
            <ToneAlert tone="destructive" title={t("devStudio.skills.dialog.blockedTitle")}>
              <div className="flex items-start gap-2">
                <ShieldAlert
                  className="mt-0.5 h-4 w-4 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span>{skillError}</span>
              </div>
            </ToneAlert>
          )}

          {/* Built-in Enterprise Templates + Local .md Import */}
          {!editingSkill && (
            <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                  <Layers
                    className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {tOps("ops.devStudio.skills.templatesLabel")}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".md,.markdown,text/markdown,text/plain"
                    aria-hidden="true"
                    tabIndex={-1}
                    className="hidden"
                    onChange={onFileInputChange}
                  />
                  <ToneButton
                    variant="secondary"
                    size="xs"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <FileUp
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {tOps("ops.devStudio.skills.importFileBtn")}
                  </ToneButton>
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                      onSkillContentChange(MALICIOUS_SKILL_SAMPLE);
                      onClearSkillError();
                      onClearScanResult();
                    }}
                  >
                    {t("devStudio.skills.dialog.loadMalicious")}
                  </ToneButton>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {BUILTIN_SKILL_TEMPLATES.map((tpl) => (
                  <ToneButton
                    key={tpl.slug}
                    variant={skillSlug === tpl.slug ? "primary" : "secondary"}
                    size="xs"
                    onClick={() => onApplyTemplate(tpl)}
                  >
                    {locale === "zh-CN" ? tpl.labelZh : tpl.labelEn}
                  </ToneButton>
                ))}
              </div>
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-3">
            <ToneField controlId="skill-slug" label={t("devStudio.skills.dialog.slug")} required>
              <ToneInput
                id="skill-slug"
                value={skillSlug}
                disabled={Boolean(editingSkill)}
                onChange={(e) => onSkillSlugChange(e.target.value)}
                onKeyDown={onSkillKeyDown}
                placeholder={t("devStudio.skills.dialog.slugPlaceholder")}
                className="font-mono"
              />
            </ToneField>
            <ToneField controlId="skill-name" label={t("devStudio.skills.dialog.name")}>
              <ToneInput
                id="skill-name"
                value={skillName}
                onChange={(e) => onSkillNameChange(e.target.value)}
                onKeyDown={onSkillKeyDown}
                placeholder={t("devStudio.skills.dialog.namePlaceholder")}
              />
            </ToneField>
            <ToneField controlId="skill-version" label={t("devStudio.skills.dialog.version")}>
              <ToneInput
                id="skill-version"
                value={skillVersion}
                onChange={(e) => onSkillVersionChange(e.target.value)}
                onKeyDown={onSkillKeyDown}
                className="font-mono"
              />
            </ToneField>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="skill-scope" label={tOps("ops.devStudio.skills.scopeLabel")}>
              <ToneSelect
                id="skill-scope"
                value={skillSpaceId}
                disabled={Boolean(editingSkill)}
                onValueChange={onSkillSpaceIdChange}
                options={skillScopeOptions}
                aria-label={tOps("ops.devStudio.skills.scopeLabel")}
              />
            </ToneField>
            <ToneField controlId="skill-desc" label={tOps("ops.devStudio.skills.descLabel")}>
              <ToneInput
                id="skill-desc"
                value={skillDescription}
                onChange={(e) => onSkillDescriptionChange(e.target.value)}
                onKeyDown={onSkillKeyDown}
                placeholder={tOps("ops.devStudio.skills.descPlaceholder")}
              />
            </ToneField>
          </div>

          <div
            onDragOver={(e) => {
              e.preventDefault();
              onDragOverMdChange(true);
            }}
            onDragLeave={() => onDragOverMdChange(false)}
            onDrop={onMarkdownDrop}
            className={
              dragOverMd
                ? "rounded-[var(--tone-radius-md)] ring-2 ring-[var(--tone-primary)]"
                : undefined
            }
          >
            <ToneField
              controlId="skill-md"
              label={t("devStudio.skills.dialog.content")}
              required
              hint={
                editingSkill ? (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <FileUp
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {tOps("ops.devStudio.skills.importFileBtn")}
                  </ToneButton>
                ) : undefined
              }
            >
              <ToneTextarea
                id="skill-md"
                rows={10}
                value={skillContent}
                onChange={(e) => {
                  onSkillContentChange(e.target.value);
                  if (scanResult) onClearScanResult();
                }}
                className="font-mono!"
              />
            </ToneField>
          </div>

          {editingSkill && (
            <input
              ref={fileInputRef}
              type="file"
              accept=".md,.markdown,text/markdown,text/plain"
              aria-hidden="true"
              tabIndex={-1}
              className="hidden"
              onChange={onFileInputChange}
            />
          )}

          {/* Dry-run Scan Preview Result */}
          {scanResult && (
            <ToneCallout
              tone={scanResult.safe ? "success" : "destructive"}
              title={
                scanResult.safe
                  ? tOps("ops.devStudio.skills.scanPassed")
                  : tOps("ops.devStudio.skills.scanBlocked", {
                      count: scanResult.findings?.length ?? 0,
                    })
              }
              locale={toneLocale}
            >
              <div className="space-y-1.5 text-[length:var(--tone-text-xs)]">
                {scanResult.frontmatter &&
                  (scanResult.frontmatter.name || scanResult.frontmatter.version) && (
                    <div className="text-[var(--tone-ink-secondary)]">
                      {tOps("ops.devStudio.skills.scanPreviewMeta", {
                        name: scanResult.frontmatter.name || skillSlug || "—",
                        version: scanResult.frontmatter.version || skillVersion || "1.0.0",
                      })}
                    </div>
                  )}
                {scanResult.frontmatter?.triggers && scanResult.frontmatter.triggers.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="text-[var(--tone-ink-muted)]">
                      {tOps("ops.devStudio.skills.triggersLabel")}:
                    </span>
                    {scanResult.frontmatter.triggers.map((tr) => (
                      <ToneBadge key={tr} tone="neutral" className="font-mono">
                        {tr}
                      </ToneBadge>
                    ))}
                  </div>
                )}
                {!scanResult.safe && scanResult.findings && scanResult.findings.length > 0 && (
                  <ul className="list-disc space-y-0.5 pl-4 text-[var(--tone-danger-ink)]">
                    {scanResult.findings.map((f, idx) => (
                      <li key={`${f.category}-${idx}`}>
                        <span className="font-mono">
                          [{f.severity}/{f.category}]
                        </span>{" "}
                        {f.line ? `L${f.line}: ` : ""}
                        {f.description}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </ToneCallout>
          )}
        </div>
      </ToneDialog>

      {/* Create / Edit MCP Server Dialog */}
      <ToneDialog
        open={mcpDialogOpen}
        onClose={() => {
          if (!savingMcp) onCloseMcpDialog();
        }}
        closeDisabled={savingMcp}
        title={editingMcp ? tOps("ops.devStudio.mcp.editTitle") : t("devStudio.mcp.dialog.title")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={savingMcp}
              onClick={onCloseMcpDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton variant="primary" size="sm" loading={savingMcp} onClick={onSaveMcp}>
              {editingMcp ? t("common.save") : t("devStudio.mcp.dialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {mcpError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "保存 MCP 服务器失败" : "Unable to save MCP server"}
              dismissible
              onDismiss={onClearMcpError}
            >
              {mcpError}
            </ToneAlert>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="mcp-slug" label={t("devStudio.mcp.dialog.slug")} required>
              <ToneInput
                id="mcp-slug"
                value={mcpSlug}
                disabled={Boolean(editingMcp)}
                onChange={(e) => onMcpSlugChange(e.target.value)}
                onKeyDown={onMcpKeyDown}
                placeholder={t("devStudio.mcp.dialog.slugPlaceholder")}
                className="font-mono"
              />
            </ToneField>
            <ToneField controlId="mcp-name" label={t("devStudio.mcp.dialog.name")}>
              <ToneInput
                id="mcp-name"
                value={mcpName}
                onChange={(e) => onMcpNameChange(e.target.value)}
                onKeyDown={onMcpKeyDown}
              />
            </ToneField>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="mcp-transport" label={t("devStudio.mcp.dialog.transport")}>
              <ToneSelect
                id="mcp-transport"
                value={mcpTransport}
                onValueChange={(v) => onMcpTransportChange(v as MCPTransport)}
                options={mcpTransportOptions}
                aria-label={t("devStudio.mcp.dialog.transport")}
              />
            </ToneField>
            <ToneField controlId="mcp-endpoint" label={t("devStudio.mcp.dialog.endpoint")} required>
              <ToneInput
                id="mcp-endpoint"
                value={mcpEndpoint}
                onChange={(e) => onMcpEndpointChange(e.target.value)}
                onKeyDown={onMcpKeyDown}
                placeholder={t("devStudio.mcp.dialog.endpointPlaceholder")}
                className="font-mono"
              />
            </ToneField>
          </div>
          <ToneCollapsible
            defaultOpen={Boolean(editingMcp && editingMcp.exposure !== "deferred")}
            trigger={
              <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                {t("devStudio.mcp.advancedOptions")}
              </span>
            }
          >
            <div className="grid gap-4 pt-1 sm:grid-cols-2">
              <ToneField controlId="mcp-exposure" label={t("devStudio.mcp.dialog.exposure")}>
                <ToneSelect
                  id="mcp-exposure"
                  value={mcpExposure}
                  onValueChange={(v) => onMcpExposureChange(v as MCPExposure)}
                  options={mcpExposureOptions}
                  aria-label={t("devStudio.mcp.dialog.exposure")}
                />
              </ToneField>
              <ToneField
                controlId="mcp-token"
                label={t("devStudio.mcp.dialog.authToken")}
                optionalLabel={t("common.optional")}
              >
                <ToneInput
                  id="mcp-token"
                  type="password"
                  togglePassword
                  value={mcpAuthToken}
                  onChange={(e) => onMcpAuthTokenChange(e.target.value)}
                  onKeyDown={onMcpKeyDown}
                  className="font-mono"
                />
              </ToneField>
            </div>
          </ToneCollapsible>
        </div>
      </ToneDialog>

      <ToneConfirmDialog
        open={deleteSkillTarget !== null}
        onClose={() => {
          if (!deletingSkill) onCancelDeleteSkill();
        }}
        onConfirm={onConfirmDeleteSkill}
        title={tOps("ops.devStudio.skills.deleteTitle")}
        message={
          deleteSkillTarget
            ? tOps("ops.devStudio.skills.deleteConfirm", { slug: deleteSkillTarget.slug })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingSkill}
        locale={toneLocale}
      />

      <ToneConfirmDialog
        open={deleteMcpTarget !== null}
        onClose={() => {
          if (!deletingMcp) onCancelDeleteMcp();
        }}
        onConfirm={onConfirmDeleteMcp}
        title={tOps("ops.devStudio.mcp.deleteTitle")}
        message={
          deleteMcpTarget
            ? tOps("ops.devStudio.mcp.deleteConfirm", { slug: deleteMcpTarget.slug })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingMcp}
        locale={toneLocale}
      />
    </>
  );
}
