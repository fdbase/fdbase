import { Bot, Check, ChevronDown, Pencil, Plus, ShieldCheck, Trash2, Users } from "lucide-react";
import { Suspense, lazy, type RefObject } from "react";

import { HubTokenMeterWithStream } from "@/components/hub/HubStreamingTail";
import type { ToneTokenBreakdown } from "@/components/tone/token-meter";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneDropdownMenu } from "@/components/ui/dropdown-menu";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import type { ToneModelOption, ToneModelParams } from "@/components/ui/model-switcher";
import {
  TonePromptComposer,
  type ToneMentionChip,
  type TonePromptAttachment,
  type ToneSlashCommand,
} from "@/components/ui/prompt-composer";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import type { ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import type { DesktopDiscoveredCliAgent, DesktopLocalRunSyncStatus } from "@/lib/desktop-bridge";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { AgentApprovalMode, AgentProfile, FileEntry, TaskMode } from "@/types";

import { HubContextPicker, HubExecTargetPicker } from "./HubContextPicker";
import type { ActiveChat, PrimaryRoomMode } from "./hub-types";

const LazyAgentRoomWorkbench = lazy(() =>
  import("@/components/hub/AgentRoomWorkbench").then((m) => ({ default: m.AgentRoomWorkbench })),
);

export interface HubComposerBarProps {
  composerWrapperRef: RefObject<HTMLDivElement | null>;
  activeChat: ActiveChat | null;
  selectedSpaceName: string;
  selectedSpaceSlug: string;
  prompt: string;
  submitting: boolean;
  isRunning: boolean;
  isMultiAiRoomTurn: boolean;
  isMultiAiRoomMode: boolean;
  roomPanelOpen: boolean;
  roomMode: PrimaryRoomMode;
  roomModeOptions: ReadonlyArray<ToneSegmentedOption<PrimaryRoomMode>>;
  agentProfiles: ReadonlyArray<AgentProfile>;
  selectedAgentSlugs: ReadonlyArray<string>;
  selectedMentions: ReadonlyArray<ToneMentionChip & { uri: string }>;
  composerAttachments: ReadonlyArray<TonePromptAttachment & { uri: string }>;
  uploadingAttachment: boolean;
  slashCommands: ReadonlyArray<ToneSlashCommand>;
  mentionCandidates: ReadonlyArray<ToneMentionChip>;
  modelOptions: ReadonlyArray<ToneModelOption>;
  activeModelValue: string;
  modelParams: ToneModelParams;
  taskMode: TaskMode;
  modeOptions: ReadonlyArray<{ value: TaskMode; label: string }>;
  activeTaskModeLabel: string;
  approvalMode: AgentApprovalMode;
  approvalModeOptions: ReadonlyArray<ToneSelectOption>;
  activeApprovalModeLabel: string;
  selectedAgentProfileId: string;
  employeeOptions: ReadonlyArray<ToneSelectOption>;
  activeEmployeeLabel: string;
  contextPickerOpen: boolean;
  contextSearch: string;
  loadingFiles: boolean;
  searchingContext: boolean;
  spaceFiles: ReadonlyArray<FileEntry>;
  contextSearchHits: ReadonlyArray<{ uri: string; label: string; kind: string }>;
  inDesktop: boolean;
  desktopHarnesses: ReadonlyArray<DesktopDiscoveredCliAgent>;
  desktopAllowedRoots: ReadonlyArray<string>;
  execTarget: string;
  selectedWorkDir: string;
  execPickerOpen: boolean;
  localSyncStatus: DesktopLocalRunSyncStatus | null;
  tokenTelemetry: {
    usedTokens: number;
    maxTokens: number;
    percent: number;
    breakdown: ToneTokenBreakdown;
  };
  onPromptChange: (val: string) => void;
  onSubmit: () => void;
  onAbort: () => void;
  onRemoveMention: (id: string) => void;
  onPickAttachmentFiles: () => void;
  onRemoveAttachment: (id: string) => void;
  onPasteFiles: (files: FileList | File[]) => void;
  onSelectSlashCommand: (cmd: ToneSlashCommand) => void;
  onSelectMention: (mention: ToneMentionChip) => void;
  onEditLastUserMessage: () => void;
  onModelChange: (val: string) => void;
  onModelParamsChange: (params: ToneModelParams) => void;
  onContextPickerOpenChange: (next: boolean) => void;
  onContextSearchChange: (q: string) => void;
  onInsertResourceMention: (uri: string, label: string) => void;
  onInsertFileByPath: (relPath: string) => void;
  onTaskModeChange: (mode: TaskMode) => void;
  onApprovalModeChange: (mode: AgentApprovalMode) => void;
  onEmployeeChange: (id: string) => void;
  onExecPickerOpenChange: (next: boolean) => void;
  onSelectExecTarget: (target: string) => void;
  onSelectWorkDir: (dir: string) => void;
  onAddDesktopWorkDir: () => void;
  onOpenContextTray: () => void;
  onSetRoomPanelOpen: (open: boolean) => void;
  onRoomModeChange: (mode: PrimaryRoomMode) => void;
  onClearSelectedAgents: () => void;
  onOpenCreateProfile: () => void;
  onToggleAgentMention: (slug: string) => void;
  onEditProfile: (prof: AgentProfile) => void;
  onDeleteProfile: (prof: AgentProfile) => void;
}

export function HubComposerBar({
  composerWrapperRef,
  activeChat,
  selectedSpaceName,
  selectedSpaceSlug,
  prompt,
  submitting,
  isRunning,
  isMultiAiRoomTurn,
  isMultiAiRoomMode,
  roomPanelOpen,
  roomMode,
  roomModeOptions,
  agentProfiles,
  selectedAgentSlugs,
  selectedMentions,
  composerAttachments,
  uploadingAttachment,
  slashCommands,
  mentionCandidates,
  modelOptions,
  activeModelValue,
  modelParams,
  taskMode,
  modeOptions,
  activeTaskModeLabel,
  approvalMode,
  approvalModeOptions,
  activeApprovalModeLabel,
  selectedAgentProfileId,
  employeeOptions,
  activeEmployeeLabel,
  contextPickerOpen,
  contextSearch,
  loadingFiles,
  searchingContext,
  spaceFiles,
  contextSearchHits,
  inDesktop,
  desktopHarnesses,
  desktopAllowedRoots,
  execTarget,
  selectedWorkDir,
  execPickerOpen,
  localSyncStatus,
  tokenTelemetry,
  onPromptChange,
  onSubmit,
  onAbort,
  onRemoveMention,
  onPickAttachmentFiles,
  onRemoveAttachment,
  onPasteFiles,
  onSelectSlashCommand,
  onSelectMention,
  onEditLastUserMessage,
  onModelChange,
  onModelParamsChange,
  onContextPickerOpenChange,
  onContextSearchChange,
  onInsertResourceMention,
  onInsertFileByPath,
  onTaskModeChange,
  onApprovalModeChange,
  onEmployeeChange,
  onExecPickerOpenChange,
  onSelectExecTarget,
  onSelectWorkDir,
  onAddDesktopWorkDir,
  onOpenContextTray,
  onSetRoomPanelOpen,
  onRoomModeChange,
  onClearSelectedAgents,
  onOpenCreateProfile,
  onToggleAgentMention,
  onEditProfile,
  onDeleteProfile,
}: HubComposerBarProps) {
  const { toneLocale, t } = useI18n();

  const activeRoomModeLabel =
    roomModeOptions.find((opt) => opt.value === roomMode)?.label ??
    t("hub.room.mode.parallel_synthesis");

  const roomAccordionItems: ReadonlyArray<ToneAccordionItem> = [
    {
      id: "multi-ai-room",
      icon: (
        <Users
          aria-hidden="true"
          className="h-3.5 w-3.5"
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
        />
      ),
      title: (
        <span className="flex flex-wrap items-center gap-2">
          <span>{t("hub.room.toggle")}</span>
          <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
            · {activeRoomModeLabel}
          </span>
        </span>
      ),
      meta:
        selectedAgentSlugs.length > 0 ? (
          <ToneBadge tone="ai" className="tone-tabular">
            {selectedAgentSlugs.length}
          </ToneBadge>
        ) : undefined,
      content: (
        <div className="space-y-2.5 pt-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {t("hub.room.modeLabel")}
              </span>
              <ToneSegmentedControl
                aria-label={t("hub.room.modeLabel")}
                size="sm"
                options={roomModeOptions}
                value={roomMode}
                onChange={onRoomModeChange}
              />
            </div>
            <div className="flex items-center gap-1.5">
              {selectedAgentSlugs.length > 0 && (
                <ToneButton variant="ghost" size="xs" onClick={onClearSelectedAgents}>
                  {t("hub.room.removeAll")}
                </ToneButton>
              )}
              <ToneButton variant="secondary" size="xs" onClick={onOpenCreateProfile}>
                <Plus
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("hub.room.addProfile")}
              </ToneButton>
            </div>
          </div>

          {agentProfiles.length === 0 ? (
            <div className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {t("hub.room.noProfiles")}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              {agentProfiles.map((prof) => {
                const active = selectedAgentSlugs.includes(prof.slug);
                return (
                  <div
                    key={prof.id}
                    className="group inline-flex items-center gap-0.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] p-0.5"
                  >
                    <ToneButton
                      variant={active ? "secondary" : "ghost"}
                      size="xs"
                      aria-pressed={active}
                      aria-label={
                        active
                          ? t("hub.room.removeFromRoom", { name: prof.name })
                          : t("hub.room.addToRoom", { name: prof.name })
                      }
                      onClick={() => onToggleAgentMention(prof.slug)}
                      className={toneCn(
                        active &&
                          "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]",
                      )}
                    >
                      {active ? (
                        <Check
                          aria-hidden="true"
                          className="h-3 w-3 shrink-0 text-[var(--tone-accent-ink)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : (
                        <Bot
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      )}
                      <span>@{prof.name}</span>
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => onEditProfile(prof)}
                      aria-label={`${t("hub.room.editProfile")}: ${prof.name}`}
                      className="tone-hover-reveal tone-touch-target h-6 w-6"
                    >
                      <Pencil
                        aria-hidden="true"
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => onDeleteProfile(prof)}
                      aria-label={`${t("hub.room.deleteProfile")}: ${prof.name}`}
                      className="tone-hover-reveal tone-touch-target h-6 w-6 hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                    >
                      <Trash2
                        aria-hidden="true"
                        className="h-3 w-3"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                );
              })}
            </div>
          )}

          {selectedAgentSlugs.length > 0 && (
            <Suspense fallback={<ToneSkeleton variant="text" lines={4} />}>
              <LazyAgentRoomWorkbench
                roomMode={roomMode}
                agentProfiles={[...agentProfiles]}
                selectedAgentSlugs={[...selectedAgentSlugs]}
                messages={activeChat?.messages ?? []}
                isRunning={isRunning}
                locale={toneLocale}
              />
            </Suspense>
          )}
        </div>
      ),
    },
  ];

  return (
    <div className="relative z-30 min-w-0 max-w-full shrink-0 pt-2">
      <div className="mx-auto min-w-0 max-w-[740px] space-y-2">
        {(roomPanelOpen || selectedAgentSlugs.length > 0) && (
          <div className="min-w-0 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3">
            <ToneAccordion
              type="single"
              value={roomPanelOpen ? ["multi-ai-room"] : []}
              onValueChange={(next) => onSetRoomPanelOpen(next.includes("multi-ai-room"))}
              items={roomAccordionItems}
            />
          </div>
        )}

        <div ref={composerWrapperRef} className="relative z-30 min-w-0 max-w-full">
          <TonePromptComposer
            value={prompt}
            onChange={onPromptChange}
            onSubmit={onSubmit}
            onStop={onAbort}
            streaming={submitting || (isRunning && prompt.trim().length === 0)}
            placeholder={t("hub.promptPlaceholder")}
            mentions={selectedMentions}
            onRemoveMention={onRemoveMention}
            attachments={composerAttachments}
            onAddAttachment={onPickAttachmentFiles}
            onRemoveAttachment={onRemoveAttachment}
            onPasteFiles={onPasteFiles}
            slashCommands={slashCommands}
            onSelectSlashCommand={onSelectSlashCommand}
            mentionCandidates={mentionCandidates}
            onSelectMention={onSelectMention}
            onEditLastMessage={onEditLastUserMessage}
            models={isMultiAiRoomMode ? undefined : modelOptions}
            model={isMultiAiRoomMode ? undefined : activeModelValue}
            onModelChange={isMultiAiRoomMode ? undefined : onModelChange}
            modelParams={isMultiAiRoomMode ? undefined : modelParams}
            onModelParamsChange={isMultiAiRoomMode ? undefined : onModelParamsChange}
            toolbarLeading={
              <HubContextPicker
                open={contextPickerOpen}
                onOpenChange={onContextPickerOpenChange}
                spaceName={selectedSpaceName}
                selectedSpaceSlug={selectedSpaceSlug}
                contextSearch={contextSearch}
                onContextSearchChange={onContextSearchChange}
                loadingFiles={loadingFiles}
                searchingContext={searchingContext}
                spaceFiles={spaceFiles}
                contextSearchHits={contextSearchHits}
                onInsertResourceMention={onInsertResourceMention}
                onInsertFileByPath={onInsertFileByPath}
              />
            }
            toolbarTrailing={
              <>
                <span
                  aria-hidden="true"
                  className="mx-0.5 hidden h-3.5 w-px bg-[var(--tone-border)] sm:inline-block"
                />

                <ToneDropdownMenu
                  side="top"
                  align="start"
                  mobileSheet
                  mobileTitle={t("hub.modeAria")}
                  locale={toneLocale}
                  items={[
                    {
                      type: "radio-group",
                      id: "hub-task-mode",
                      label: t("hub.modeAria"),
                      value: taskMode,
                      onValueChange: (val) => onTaskModeChange(val as TaskMode),
                      options: modeOptions.map((opt) => ({
                        value: opt.value,
                        label: opt.label,
                      })),
                    },
                  ]}
                  trigger={
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      aria-label={t("hub.modeAria")}
                      className="tone-touch-target gap-1 px-2 text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                    >
                      <span>{activeTaskModeLabel}</span>
                      <ChevronDown
                        aria-hidden="true"
                        size={12}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="text-[var(--tone-ink-faint)]"
                      />
                    </ToneButton>
                  }
                />

                {!isMultiAiRoomMode && (
                  <ToneDropdownMenu
                    side="top"
                    align="start"
                    mobileSheet
                    mobileTitle={t("hub.policy.aria")}
                    locale={toneLocale}
                    items={[
                      {
                        type: "radio-group",
                        id: "hub-approval-mode",
                        label: t("hub.policy.aria"),
                        value: approvalMode,
                        onValueChange: (val) => onApprovalModeChange(val as AgentApprovalMode),
                        options: approvalModeOptions.map((opt) => ({
                          value: opt.value,
                          label: opt.label,
                        })),
                      },
                    ]}
                    trigger={
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        aria-label={t("hub.policy.aria")}
                        className="tone-touch-target gap-1 px-2 text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                      >
                        <ShieldCheck
                          aria-hidden="true"
                          size={13}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="text-[var(--tone-ink-muted)]"
                        />
                        <span className="truncate">{activeApprovalModeLabel}</span>
                        <ChevronDown
                          aria-hidden="true"
                          size={12}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="text-[var(--tone-ink-faint)]"
                        />
                      </ToneButton>
                    }
                  />
                )}

                {!isMultiAiRoomMode && agentProfiles.length > 0 && (
                  <ToneDropdownMenu
                    side="top"
                    align="start"
                    mobileSheet
                    mobileTitle={t("hub.employee.selectAria")}
                    locale={toneLocale}
                    items={[
                      {
                        type: "radio-group",
                        id: "hub-employee-profile",
                        label: t("hub.employee.selectAria"),
                        value: selectedAgentProfileId || "__default__",
                        onValueChange: onEmployeeChange,
                        options: employeeOptions.map((opt) => ({
                          value: opt.value,
                          label: opt.label,
                        })),
                      },
                    ]}
                    trigger={
                      <ToneButton
                        variant="ghost"
                        size="sm"
                        aria-label={t("hub.employee.selectAria")}
                        className="tone-touch-target max-w-[160px] gap-1 px-2 text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                      >
                        <Bot
                          aria-hidden="true"
                          size={13}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-ink-muted)]"
                        />
                        <span className="truncate">{activeEmployeeLabel}</span>
                        <ChevronDown
                          aria-hidden="true"
                          size={12}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-ink-faint)]"
                        />
                      </ToneButton>
                    }
                  />
                )}

                {inDesktop && desktopHarnesses.length > 0 && !isMultiAiRoomMode && (
                  <HubExecTargetPicker
                    open={execPickerOpen}
                    onOpenChange={onExecPickerOpenChange}
                    execTarget={execTarget}
                    onSelectExecTarget={onSelectExecTarget}
                    desktopHarnesses={desktopHarnesses}
                    desktopAllowedRoots={desktopAllowedRoots}
                    selectedWorkDir={selectedWorkDir}
                    onSelectWorkDir={onSelectWorkDir}
                    onAddWorkDir={onAddDesktopWorkDir}
                  />
                )}
              </>
            }
            statusSlot={
              <>
                {(tokenTelemetry.usedTokens > 0 ||
                  selectedMentions.length > 0 ||
                  composerAttachments.length > 0) && (
                  <HubTokenMeterWithStream
                    chatId={activeChat?.id}
                    usedTokens={tokenTelemetry.usedTokens}
                    maxTokens={tokenTelemetry.maxTokens}
                    breakdown={tokenTelemetry.breakdown}
                    model={activeModelValue}
                    onOpenTray={onOpenContextTray}
                    locale={toneLocale}
                  />
                )}
                {inDesktop &&
                  localSyncStatus &&
                  (!localSyncStatus.conversationId ||
                    localSyncStatus.conversationId === activeChat?.id) && (
                    <ToneBadge
                      tone={
                        localSyncStatus.status === "failed"
                          ? "destructive"
                          : localSyncStatus.status === "pending_retry"
                            ? "warning"
                            : "neutral"
                      }
                    >
                      {localSyncStatus.status === "pending_retry"
                        ? t("hub.sync.pendingRetry")
                        : localSyncStatus.status === "failed"
                          ? t("hub.sync.failed")
                          : t("hub.sync.syncing")}
                    </ToneBadge>
                  )}
                {isMultiAiRoomMode && (
                  <span className="hidden text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:inline">
                    {t("hub.room.modelDrivenHint")}
                  </span>
                )}
                {uploadingAttachment && (
                  <span className="inline-flex items-center gap-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <ToneSpinner size="xs" role="presentation" aria-hidden="true" />
                    <span>{t("hub.uploadingAttachment")}</span>
                  </span>
                )}
                {(isMultiAiRoomTurn || isRunning) && (
                  <span className="hidden text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] xl:inline">
                    {isMultiAiRoomTurn ? t("hub.room.sendTurn") : t("hub.steer")}
                  </span>
                )}
              </>
            }
            contextPercent={tokenTelemetry.percent}
            contextLabel={t("hub.contextPrefix")}
            showContext={Boolean(activeChat && activeChat.messages.length > 0)}
            locale={toneLocale}
          />
        </div>
      </div>
    </div>
  );
}
