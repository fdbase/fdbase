import { Check } from "lucide-react";
import { Suspense, lazy, type ReactNode } from "react";

import type { HubInspectorTarget } from "@/components/hub/HubInspectorPane";
import type { ToneContextItem } from "@/components/tone/context-tray";
import { ToneAlert } from "@/components/ui/alert";
import { ToneApprovalCard } from "@/components/ui/approval-card";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneTextarea } from "@/components/ui/textarea";
import type { DesktopLocalRunEvent, DesktopPermissionDecision } from "@/lib/desktop-bridge";
import { deriveSafeSlug } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import type {
  AgentApprovalMode,
  AgentProfile,
  AgentProfileKind,
  ChatImportFormat,
  SkillItem,
} from "@/types";

import { BUILTIN_AGENT_TOOLS, type ActiveChat, type ChatListItem } from "./hub-types";

const LazyHubInspectorPane = lazy(() =>
  import("@/components/hub/HubInspectorPane").then((m) => ({ default: m.HubInspectorPane })),
);
const LazyToneContextTray = lazy(() =>
  import("@/components/tone/context-tray").then((m) => ({ default: m.ToneContextTray })),
);

export interface HubDialogsProps {
  activeChat: ActiveChat | null;
  selectedSpaceSlug: string;
  isDesktopWide: boolean;
  inspectorTarget: HubInspectorTarget | null;
  onCloseInspector: () => void;
  onNavigateUri?: FdbNavigateHandler;

  mobileInboxOpen: boolean;
  onCloseMobileInbox: () => void;
  tabletInboxContent: ReactNode;

  deletingItem: ChatListItem | null;
  deletingConv: boolean;
  onCancelDeleteConv: () => void;
  onConfirmDeleteConv: () => void;

  importOpen: boolean;
  importingChat: boolean;
  importError: string | null;
  importFormat: ChatImportFormat;
  importFormatOptions: ReadonlyArray<ToneSelectOption>;
  importTitle: string;
  importRawText: string;
  importUploadFiles: ToneUploadFile[];
  onCloseImport: () => void;
  onClearImportError: () => void;
  onImportFormatChange: (fmt: ChatImportFormat) => void;
  onImportTitleChange: (title: string) => void;
  onImportRawTextChange: (text: string) => void;
  onSelectImportFiles: (files: File[]) => void;
  onRemoveImportFile: (id: string) => void;
  onSubmitImport: () => void;

  deletingProfile: AgentProfile | null;
  deletingProf: boolean;
  onCancelDeleteProfile: () => void;
  onConfirmDeleteProfile: () => void;

  profileOpen: boolean;
  editingProfileId: string | null;
  creatingProfile: boolean;
  profileError: string | null;
  profName: string;
  profPersona: string;
  profSlug: string;
  profKind: AgentProfileKind;
  profEngine: string;
  profModelAlias: string;
  profApprovalMode: AgentApprovalMode;
  profMaxTurns: string;
  profSkillSlugs: string[];
  profAllowedTools: string[];
  profileKindOptions: ReadonlyArray<ToneSelectOption>;
  profileModelAliasOptions: ReadonlyArray<ToneSelectOption>;
  profEngineOptions: ReadonlyArray<ToneSelectOption>;
  approvalModeOptions: ReadonlyArray<ToneSelectOption>;
  enabledSkills: ReadonlyArray<SkillItem>;
  onCloseProfile: () => void;
  onClearProfileError: () => void;
  onProfNameChange: (val: string) => void;
  onProfPersonaChange: (val: string) => void;
  onProfSlugChange: (val: string) => void;
  onProfKindChange: (val: AgentProfileKind) => void;
  onProfEngineChange: (val: string) => void;
  onProfModelAliasChange: (val: string) => void;
  onProfApprovalModeChange: (val: AgentApprovalMode) => void;
  onProfMaxTurnsChange: (val: string) => void;
  onToggleProfSkillSlug: (slug: string) => void;
  onToggleProfAllowedTool: (tool: string) => void;
  onSaveProfile: () => void;

  pendingLocalPermission: DesktopLocalRunEvent | null;
  respondingPermission: boolean;
  onRespondLocalPermission: (decision: DesktopPermissionDecision) => void;

  contextTrayOpen: boolean;
  onCloseContextTray: () => void;
  contextTrayItems: ReadonlyArray<ToneContextItem>;
  maxTokens: number;
  compacting: boolean;
  onToggleContextItem: (id: string, enabled: boolean) => void;
  onRemoveContextItem: (id: string) => void;
  onCompactContext: () => void;
  onPruneContext: () => void;
}

export function HubDialogs({
  activeChat,
  selectedSpaceSlug,
  isDesktopWide,
  inspectorTarget,
  onCloseInspector,
  onNavigateUri,
  mobileInboxOpen,
  onCloseMobileInbox,
  tabletInboxContent,
  deletingItem,
  deletingConv,
  onCancelDeleteConv,
  onConfirmDeleteConv,
  importOpen,
  importingChat,
  importError,
  importFormat,
  importFormatOptions,
  importTitle,
  importRawText,
  importUploadFiles,
  onCloseImport,
  onClearImportError,
  onImportFormatChange,
  onImportTitleChange,
  onImportRawTextChange,
  onSelectImportFiles,
  onRemoveImportFile,
  onSubmitImport,
  deletingProfile,
  deletingProf,
  onCancelDeleteProfile,
  onConfirmDeleteProfile,
  profileOpen,
  editingProfileId,
  creatingProfile,
  profileError,
  profName,
  profPersona,
  profSlug,
  profKind,
  profEngine,
  profModelAlias,
  profApprovalMode,
  profMaxTurns,
  profSkillSlugs,
  profAllowedTools,
  profileKindOptions,
  profileModelAliasOptions,
  profEngineOptions,
  approvalModeOptions,
  enabledSkills,
  onCloseProfile,
  onClearProfileError,
  onProfNameChange,
  onProfPersonaChange,
  onProfSlugChange,
  onProfKindChange,
  onProfEngineChange,
  onProfModelAliasChange,
  onProfApprovalModeChange,
  onProfMaxTurnsChange,
  onToggleProfSkillSlug,
  onToggleProfAllowedTool,
  onSaveProfile,
  pendingLocalPermission,
  respondingPermission,
  onRespondLocalPermission,
  contextTrayOpen,
  onCloseContextTray,
  contextTrayItems,
  maxTokens,
  compacting,
  onToggleContextItem,
  onRemoveContextItem,
  onCompactContext,
  onPruneContext,
}: HubDialogsProps) {
  const { toneLocale, t } = useI18n();

  return (
    <>
      {/* Mobile/Tablet Inspector Sheet (< lg) */}
      <ToneSheet
        open={Boolean(inspectorTarget && !isDesktopWide)}
        onClose={onCloseInspector}
        side="right"
        title={
          inspectorTarget
            ? inspectorTarget.kind === "artifact"
              ? inspectorTarget.payload.title
              : inspectorTarget.kind === "diff"
                ? inspectorTarget.payload.filename
                : inspectorTarget.kind === "export"
                  ? inspectorTarget.title
                  : inspectorTarget.source.title
            : toneLocale === "zh"
              ? "速览"
              : "Inspector"
        }
        locale={toneLocale}
        className="w-full max-w-full sm:max-w-lg"
      >
        {inspectorTarget && !isDesktopWide && (
          <div className="-mx-5 -my-4 flex h-full min-h-[60dvh] flex-col">
            <Suspense
              fallback={
                <div className="flex min-h-[200px] items-center justify-center">
                  <ToneSpinner size="sm" />
                </div>
              }
            >
              <LazyHubInspectorPane
                target={inspectorTarget}
                locale={toneLocale}
                hideHeader
                onClose={onCloseInspector}
                onNavigateUri={onNavigateUri}
                onOpenCollab={(uri, title) =>
                  shellPluginRegistry.openResourceDrawer({
                    spaceSlug: activeChat?.spaceSlug || selectedSpaceSlug,
                    uri,
                    title,
                    onNavigateUri,
                  })
                }
              />
            </Suspense>
          </div>
        )}
      </ToneSheet>

      {/* Tablet Conversation Inbox Drawer (md..lg) */}
      <ToneSheet
        open={mobileInboxOpen}
        onClose={onCloseMobileInbox}
        side="left"
        title={t("hub.recentTasks")}
        locale={toneLocale}
        className="max-w-xs"
      >
        <div className="-mx-5 -my-4 flex h-full min-h-[60vh] flex-col">{tabletInboxContent}</div>
      </ToneSheet>

      {/* Delete Conversation Confirm */}
      <ToneConfirmDialog
        open={Boolean(deletingItem)}
        onClose={onCancelDeleteConv}
        onConfirm={onConfirmDeleteConv}
        loading={deletingConv}
        destructive
        title={t("hub.deleteConversation")}
        message={
          deletingItem
            ? `${t("hub.deleteConfirm", { title: deletingItem.title })} ${t("hub.deleteConfirmDetail")}`
            : ""
        }
        confirmLabel={t("hub.deleteConversation")}
        cancelLabel={t("common.cancel")}
        locale={toneLocale}
      />

      {/* Import Historical Chat Dialog */}
      <ToneDialog
        open={importOpen}
        onClose={onCloseImport}
        closeDisabled={importingChat}
        title={t("hub.importDialog.title")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={importingChat}
              onClick={onCloseImport}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={importingChat}
              onClick={onSubmitImport}
            >
              {t("hub.importDialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {importError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "导入对话失败" : "Import failed"}
              dismissible
              onDismiss={onClearImportError}
            >
              {importError}
            </ToneAlert>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField htmlFor="import-format" label={t("hub.importDialog.format")}>
              <ToneSelect
                id="import-format"
                value={importFormat}
                onValueChange={(v) => onImportFormatChange(v as ChatImportFormat)}
                options={importFormatOptions}
                aria-label={t("hub.importDialog.format")}
              />
            </ToneField>

            <ToneField htmlFor="import-title" label={t("hub.importDialog.convTitle")} required>
              <ToneInput
                id="import-title"
                value={importTitle}
                onChange={(e) => {
                  onImportTitleChange(e.target.value);
                  if (importError) onClearImportError();
                }}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (
                    e.key === "Enter" &&
                    importTitle.trim() &&
                    importRawText.trim() &&
                    !importingChat
                  ) {
                    e.preventDefault();
                    onSubmitImport();
                  }
                }}
                placeholder={t("hub.importDialog.convTitlePlaceholder")}
              />
            </ToneField>
          </div>

          <ToneFileDropzone
            files={importUploadFiles}
            multiple={false}
            accept=".txt,.json,text/plain,application/json"
            disabled={importingChat}
            locale={toneLocale}
            hint="TXT · JSON"
            onFilesSelected={onSelectImportFiles}
            onRemoveFile={onRemoveImportFile}
          />

          <ToneField htmlFor="import-raw" label={t("hub.importDialog.rawText")} required>
            <ToneTextarea
              id="import-raw"
              rows={7}
              value={importRawText}
              onChange={(e) => {
                onImportRawTextChange(e.target.value);
                if (importError) onClearImportError();
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  onSubmitImport();
                }
              }}
              placeholder={t("hub.importDialog.rawTextPlaceholder")}
              className="font-mono"
            />
          </ToneField>
        </div>
      </ToneDialog>

      {/* Delete Agent Profile Confirm */}
      <ToneConfirmDialog
        open={Boolean(deletingProfile)}
        onClose={onCancelDeleteProfile}
        onConfirm={onConfirmDeleteProfile}
        loading={deletingProf}
        destructive
        title={t("hub.room.deleteProfile")}
        message={
          deletingProfile
            ? `${t("hub.room.deleteProfileConfirm", { name: deletingProfile.name })} ${t("hub.room.deleteProfileDetail")}`
            : ""
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        locale={toneLocale}
      />

      {/* New / Edit AI Employee Profile Dialog (preserves L0/L2 ToneL2Disclosure) */}
      <ToneDialog
        open={profileOpen}
        onClose={onCloseProfile}
        closeDisabled={creatingProfile}
        title={editingProfileId ? t("hub.room.editProfile") : t("hub.profileDialog.title")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingProfile}
              onClick={onCloseProfile}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingProfile}
              onClick={onSaveProfile}
            >
              {editingProfileId ? t("common.save") : t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {profileError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "保存 AI 员工失败" : "Could not save AI employee"}
              dismissible
              onDismiss={onClearProfileError}
            >
              {profileError}
            </ToneAlert>
          )}

          <ToneField htmlFor="prof-name" label={t("hub.profileDialog.name")} required>
            <ToneInput
              id="prof-name"
              value={profName}
              autoFocus
              onChange={(e) => {
                onProfNameChange(e.target.value);
                if (profileError) onClearProfileError();
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && !creatingProfile) {
                  e.preventDefault();
                  onSaveProfile();
                }
              }}
              placeholder={t("hub.profileDialog.namePlaceholder")}
            />
          </ToneField>

          <ToneField
            htmlFor="prof-persona"
            label={t("hub.profileDialog.persona")}
            optionalLabel={t("common.optional")}
          >
            <ToneTextarea
              id="prof-persona"
              rows={3}
              value={profPersona}
              onChange={(e) => onProfPersonaChange(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !creatingProfile) {
                  e.preventDefault();
                  onSaveProfile();
                }
              }}
              placeholder={t("hub.profileDialog.personaPlaceholder")}
            />
          </ToneField>

          <ToneL2Disclosure
            label={t("l2.advancedConfig")}
            count={
              (profSlug.trim() && !editingProfileId ? 1 : 0) +
              (profKind !== "internal" ? 1 : 0) +
              (profEngine && profEngine !== "__default__" ? 1 : 0) +
              (profModelAlias && profModelAlias !== "default" ? 1 : 0) +
              profSkillSlugs.length +
              profAllowedTools.length
            }
            locale={toneLocale}
          >
            <div className="space-y-4 pt-1">
              <ToneField
                htmlFor="prof-slug"
                label={t("hub.profileDialog.slug")}
                optionalLabel={t("common.optional")}
              >
                <ToneInput
                  id="prof-slug"
                  value={profSlug}
                  disabled={Boolean(editingProfileId)}
                  onChange={(e) => {
                    onProfSlugChange(e.target.value);
                    if (profileError) onClearProfileError();
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter" && !creatingProfile) {
                      e.preventDefault();
                      onSaveProfile();
                    }
                  }}
                  placeholder={
                    profName.trim()
                      ? deriveSafeSlug(profName, "agent")
                      : t("hub.profileDialog.slugPlaceholder")
                  }
                  className="font-mono"
                />
              </ToneField>

              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField htmlFor="prof-kind" label={t("hub.profileDialog.kind")}>
                  <ToneSelect
                    id="prof-kind"
                    value={profKind}
                    onValueChange={(v) => onProfKindChange(v as AgentProfileKind)}
                    options={profileKindOptions}
                    aria-label={t("hub.profileDialog.kind")}
                  />
                </ToneField>

                <ToneField htmlFor="prof-alias" label={t("hub.profileDialog.modelAlias")}>
                  <ToneSelect
                    id="prof-alias"
                    value={profModelAlias || "default"}
                    onValueChange={onProfModelAliasChange}
                    options={profileModelAliasOptions}
                    aria-label={t("hub.profileDialog.modelAlias")}
                  />
                </ToneField>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <ToneField htmlFor="prof-engine" label={t("hub.profileDialog.engine")}>
                  <ToneSelect
                    id="prof-engine"
                    value={profEngine || "__default__"}
                    onValueChange={onProfEngineChange}
                    options={profEngineOptions}
                    aria-label={t("hub.profileDialog.engine")}
                  />
                </ToneField>

                <ToneField htmlFor="prof-approval" label={t("hub.profileDialog.approvalMode")}>
                  <ToneSelect
                    id="prof-approval"
                    value={profApprovalMode}
                    onValueChange={(v) => onProfApprovalModeChange(v as AgentApprovalMode)}
                    options={approvalModeOptions}
                    aria-label={t("hub.profileDialog.approvalMode")}
                  />
                </ToneField>

                <ToneField htmlFor="prof-turns" label={t("hub.profileDialog.maxTurns")}>
                  <ToneInput
                    id="prof-turns"
                    type="number"
                    min={1}
                    max={12}
                    value={profMaxTurns}
                    onChange={(e) => onProfMaxTurnsChange(e.target.value)}
                    className="tone-tabular"
                  />
                </ToneField>
              </div>

              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                  {t("hub.profileDialog.skills")}
                </div>
                {enabledSkills.length === 0 ? (
                  <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {t("hub.profileDialog.skillsEmpty")}
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {enabledSkills.map((sk) => {
                      const selected = profSkillSlugs.includes(sk.slug);
                      return (
                        <ToneButton
                          key={sk.id}
                          type="button"
                          variant={selected ? "secondary" : "ghost"}
                          size="xs"
                          aria-pressed={selected}
                          onClick={() => onToggleProfSkillSlug(sk.slug)}
                          className={toneCn(
                            selected && "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)]",
                          )}
                        >
                          {selected && (
                            <Check
                              className="h-3 w-3 text-[var(--tone-accent-ink)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                              aria-hidden="true"
                            />
                          )}
                          <span>{sk.name || sk.slug}</span>
                        </ToneButton>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                  {t("hub.profileDialog.tools")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {BUILTIN_AGENT_TOOLS.map((toolName) => {
                    const selected = profAllowedTools.includes(toolName);
                    return (
                      <ToneButton
                        key={toolName}
                        type="button"
                        variant={selected ? "secondary" : "ghost"}
                        size="xs"
                        aria-pressed={selected}
                        onClick={() => onToggleProfAllowedTool(toolName)}
                        className={toneCn(
                          "font-mono",
                          selected && "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)]",
                        )}
                      >
                        {selected && (
                          <Check
                            className="h-3 w-3 text-[var(--tone-accent-ink)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            aria-hidden="true"
                          />
                        )}
                        <span>{toolName}</span>
                      </ToneButton>
                    );
                  })}
                </div>
              </div>
            </div>
          </ToneL2Disclosure>
        </div>
      </ToneDialog>

      {/* Desktop Local Harness Permission Request Dialog */}
      <ToneDialog
        open={Boolean(pendingLocalPermission)}
        onClose={() => {
          if (!respondingPermission) onRespondLocalPermission("deny");
        }}
        closeDisabled={respondingPermission}
        title={pendingLocalPermission?.permissionTitle || t("hub.exec.permissionTitle")}
        maxWidth="md"
        locale={toneLocale}
      >
        {pendingLocalPermission && (
          <ToneApprovalCard
            title={pendingLocalPermission.permissionTitle || t("hub.exec.permissionTitle")}
            riskLevel="high"
            scope={[
              ...(pendingLocalPermission.permissionDetail
                ? [pendingLocalPermission.permissionDetail]
                : []),
              ...(pendingLocalPermission.payload !== undefined
                ? [
                    typeof pendingLocalPermission.payload === "string"
                      ? pendingLocalPermission.payload
                      : JSON.stringify(pendingLocalPermission.payload),
                  ]
                : []),
            ]}
            allowSessionToggle
            alwaysApproveLabel={t("hub.exec.permissionAllowSession")}
            approveLabel={t("hub.exec.permissionAllowOnce")}
            rejectLabel={t("hub.exec.permissionDeny")}
            submitting={respondingPermission}
            onApprove={() => onRespondLocalPermission("allow_once")}
            onApproveAlways={() => onRespondLocalPermission("allow_always")}
            onReject={() => onRespondLocalPermission("deny")}
            locale={toneLocale}
          />
        )}
      </ToneDialog>

      {/* Context Window Tray Sheet */}
      <ToneSheet
        open={contextTrayOpen}
        onClose={onCloseContextTray}
        side="right"
        title={toneLocale === "zh" ? "上下文管理" : "Context Window"}
        locale={toneLocale}
        className="w-full max-w-full sm:max-w-md"
      >
        {contextTrayOpen && (
          <Suspense fallback={<ToneSkeleton variant="text" lines={6} />}>
            <LazyToneContextTray
              items={contextTrayItems}
              maxTokens={maxTokens}
              onToggleItem={onToggleContextItem}
              onRemoveItem={onRemoveContextItem}
              onCompact={
                activeChat && activeChat.backend === "conversations" ? onCompactContext : undefined
              }
              onPrune={onPruneContext}
              compacting={compacting}
              locale={toneLocale}
            />
          </Suspense>
        )}
      </ToneSheet>
    </>
  );
}
