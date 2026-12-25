import { Settings } from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tinykeys } from "tinykeys";

import { api } from "@/api";
import { HubComposerBar } from "@/components/hub/HubComposerBar";
import { HubConversationHeader } from "@/components/hub/HubConversationHeader";
import { HubDialogs } from "@/components/hub/HubDialogs";
import type { HubInspectorTarget } from "@/components/hub/HubInspectorPane";
import { HubSessionSidebar } from "@/components/hub/HubSessionSidebar";
import { type HubCaptureToKbPayload, HubThreadView } from "@/components/hub/HubThreadView";
import type {
  ChatListItem,
  HubRetryIntent,
  HubViewProps,
  InboxSourceFilter,
  PrimaryRoomMode,
} from "@/components/hub/hub-types";
import {
  buildProfileModelAliasOptions,
  filterAndSortHubChatList,
  filterHubThreadMessages,
} from "@/components/hub/hub-view-helpers";
import { useHubCatalogAndOptions } from "@/components/hub/useHubCatalogAndOptions";
import { useHubContextAndFiles } from "@/components/hub/useHubContextAndFiles";
import { useHubConversationActions } from "@/components/hub/useHubConversationActions";
import { useHubProfilesAndImport } from "@/components/hub/useHubProfilesAndImport";
import { useHubSessions } from "@/components/hub/useHubSessions";
import { useHubSubmit } from "@/components/hub/useHubSubmit";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import type { ToneModelParams } from "@/components/ui/model-switcher";
import type { ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { useShellCapabilities } from "@/shell/plugin-registry";
import type { AgentApprovalMode, TaskMode } from "@/types";

export type { HubViewProps };

const LazyCaptureToKbDialog = lazy(() =>
  import("@/components/spaces/CaptureToKbDialog").then((m) => ({ default: m.CaptureToKbDialog })),
);

export function HubView({
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  sysInfo,
  demoMode = false,
  onOpenSettings,
  onAuthRevoked,
  onNavigateUri,
  initialConversationId,
  onInitialConversationHandled,
  onActiveConversationChange,
  initialPrompt,
  initialProjectId,
  onInitialRouteQueryHandled,
  newChatTrigger,
}: HubViewProps) {
  const { toneLocale, t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const composerWrapperRef = useRef<HTMLDivElement | null>(null);
  const lastNewChatTriggerRef = useRef(newChatTrigger ?? 0);

  const [taskMode, setTaskMode] = useState<TaskMode>("execute");
  const [prompt, setPrompt] = useState(() => initialPrompt ?? "");
  const [activeProjectId, setActiveProjectId] = useState<string | null>(
    () => initialProjectId ?? null,
  );
  const [consumedInitialPrompt, setConsumedInitialPrompt] = useState<string | null>(
    () => initialPrompt ?? null,
  );
  const [consumedInitialProject, setConsumedInitialProject] = useState<string | null>(
    () => initialProjectId ?? null,
  );

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryIntent, setRetryIntent] = useState<HubRetryIntent | null>(null);
  const [mobileInboxOpen, setMobileInboxOpen] = useState(false);
  const [mobileStage, setMobileStage] = useState<"list" | "chat">(() =>
    initialConversationId || initialPrompt || initialProjectId ? "chat" : "list",
  );
  const [isDesktopWide, setIsDesktopWide] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : true,
  );
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mql = window.matchMedia("(min-width: 1024px)");
    const onChange = () => setIsDesktopWide(mql.matches);
    onChange();
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  const [inboxQuery, setInboxQuery] = useState("");
  const [inboxFilter, setInboxFilter] = useState<InboxSourceFilter>("all");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [deletingItem, setDeletingItem] = useState<ChatListItem | null>(null);

  const [selectedModel, setSelectedModel] = useState("default");
  const [modelExplicitlySelected, setModelExplicitlySelected] = useState(false);
  const [modelParams, setModelParams] = useState<ToneModelParams>({
    temperature: 0.7,
    reasoning: false,
  });

  const [selectedAgentProfileId, setSelectedAgentProfileId] = useState<string>("");
  const [approvalMode, setApprovalMode] = useState<AgentApprovalMode>("confirm_write");
  const [compacting, setCompacting] = useState(false);
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [inspectorTarget, setInspectorTarget] = useState<HubInspectorTarget | null>(null);

  const [roomPanelOpen, setRoomPanelOpen] = useState(false);
  const [selectedAgentSlugs, setSelectedAgentSlugs] = useState<string[]>([]);
  const [roomMode, setRoomMode] = useState<PrimaryRoomMode>("parallel_synthesis");
  const [capturePayload, setCapturePayload] = useState<HubCaptureToKbPayload | null>(null);

  const selectedSpace = useMemo(
    () => spaces.find((s) => s.slug === selectedSpaceSlug),
    [spaces, selectedSpaceSlug],
  );
  const selectedSpaceId = selectedSpace?.id;
  const shellCapabilities = useShellCapabilities();
  const agentRoomsEnabled = shellCapabilities.isExtensionEnabled("mod-agent-rooms", [
    "ext-agent-rooms",
    "agent-rooms",
    "agent_rooms",
  ]);
  const devStudioEnabled = shellCapabilities.isExtensionEnabled("mod-dev-studio", [
    "ext-dev-studio",
    "dev-studio",
    "dev_studio",
    "devstudio",
  ]);
  const projectsEnabled = shellCapabilities.isExtensionEnabled("mod-projects", [
    "ext-projects",
    "projects",
  ]);

  const sessions = useHubSessions({
    selectedSpaceId,
    selectedSpaceSlug,
    initialConversationId,
    onInitialConversationHandled,
    onActiveConversationChange,
    onSelectSpace,
    onAuthRevoked,
    tRef,
    setActiveProjectId,
    setError,
    setRetryIntent,
    setMobileInboxOpen,
    setMobileStage,
    setThreadSearchQuery,
  });

  const {
    backendKind,
    setBackendKind,
    chatList,
    setChatList,
    loadingList,
    activeChat,
    setActiveChat,
    streamState,
    setStreamState,
    closeStreamRef,
    streamingTailPlaceholderChatRef,
    loadChatList,
    attachEventStream,
    selectExistingChat,
    inDesktop,
    desktopHarnesses,
    desktopAllowedRoots,
    desktopNodeSlug,
    execTarget,
    setExecTarget,
    selectedWorkDir,
    setSelectedWorkDir,
    execPickerOpen,
    setExecPickerOpen,
    pendingLocalPermission,
    setPendingLocalPermission,
    respondingPermission,
    localSyncStatus,
    activeLocalRunRef,
    mainOwnsLocalSync,
    flushLocalRunSync,
    handleRespondLocalPermission,
    handleAddDesktopWorkDir,
  } = sessions;

  const catalog = useHubCatalogAndOptions({
    spaces,
    selectedSpaceSlug,
    selectedSpaceId,
    activeProjectId,
    selectedModel,
    selectedAgentProfileId,
    taskMode,
    approvalMode,
    sysInfo,
    demoMode,
    agentRoomsEnabled,
    devStudioEnabled,
    projectsEnabled,
    t,
  });

  // Sync incoming cross-module ?prompt= / ?project= params during render without cascading effects
  if (initialPrompt && initialPrompt !== consumedInitialPrompt) {
    setConsumedInitialPrompt(initialPrompt);
    setPrompt(initialPrompt);
    setMobileStage("chat");
  }
  if (initialProjectId && initialProjectId !== consumedInitialProject) {
    setConsumedInitialProject(initialProjectId);
    setActiveProjectId(initialProjectId);
    setActiveChat(null);
    setMobileStage("chat");
  }

  useEffect(() => {
    if (initialPrompt || initialProjectId) onInitialRouteQueryHandled?.();
  }, [initialProjectId, initialPrompt, onInitialRouteQueryHandled]);

  useEffect(() => {
    if (!newChatTrigger || newChatTrigger === lastNewChatTriggerRef.current) return;
    lastNewChatTriggerRef.current = newChatTrigger;
    closeStreamRef.current?.();
    setActiveChat(null);
    setActiveProjectId(null);
    setMobileStage("chat");
    onActiveConversationChange?.(null);
  }, [closeStreamRef, newChatTrigger, onActiveConversationChange, setActiveChat]);

  const handleCompactContext = useCallback(async () => {
    if (!activeChat || activeChat.backend !== "conversations" || compacting) return;
    setCompacting(true);
    try {
      const res = await api.compactConversation(activeChat.id);
      if (res.compacted) {
        toneToast.success(
          t("hub.compact.successToast", {
            before: res.estimated_tokens_before,
            after: res.estimated_tokens_after,
          }),
        );
      } else {
        toneToast.info(t("hub.compact.noopToast"));
      }
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "hub.compact.failedToast").message);
    } finally {
      setCompacting(false);
    }
  }, [activeChat, compacting, t]);

  const ctxFiles = useHubContextAndFiles({
    selectedSpaceSlug,
    selectedSpaceName: selectedSpace?.name ?? selectedSpaceSlug,
    activeChat,
    activeProjectId,
    activeProjectName: catalog.activeProjectName,
    activeEmployeeLabel: catalog.activeEmployeeLabel,
    modelOptions: catalog.modelOptions,
    activeModelValue: catalog.activeModelValue,
    agentProfiles: catalog.agentProfiles,
    toneLocale,
    onCompactContext: handleCompactContext,
    t,
  });

  const profilesImport = useHubProfilesAndImport({
    selectedSpaceId,
    selectedSpaceSlug,
    activeModelValue: catalog.activeModelValue,
    setAgentProfiles: catalog.setAgentProfiles,
    setSelectedAgentSlugs,
    setError,
    setRetryIntent,
    loadChatList,
    selectExistingChat,
    t,
  });

  const profileModelAliasOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => buildProfileModelAliasOptions(catalog.modelOptions, profilesImport.profModelAlias),
    [catalog.modelOptions, profilesImport.profModelAlias],
  );

  const isMultiAiRoomTurn = roomPanelOpen && selectedAgentSlugs.length > 0;
  const isMultiAiRoomMode = isMultiAiRoomTurn || Boolean(activeChat?.isRoom);
  const isRunning = activeChat?.status === "running";

  const { handleSubmit, handleAbort, handleRegenerateFromIndex } = useHubSubmit({
    activeChat,
    setActiveChat,
    backendKind,
    setBackendKind,
    selectedSpaceId,
    selectedSpaceSlug,
    activeProjectId,
    taskMode,
    prompt,
    setPrompt,
    submitting,
    setSubmitting,
    setError,
    setRetryIntent,
    selectedMentions: ctxFiles.selectedMentions,
    setSelectedMentions: ctxFiles.setSelectedMentions,
    composerAttachments: ctxFiles.composerAttachments,
    setComposerAttachments: ctxFiles.setComposerAttachments,
    disabledContextIds: ctxFiles.disabledContextIds,
    setContextPickerOpen: ctxFiles.setContextPickerOpen,
    activeModelValue: catalog.activeModelValue,
    modelExplicitlySelected,
    modelParams,
    selectedAgentProfileId,
    approvalMode,
    isMultiAiRoomTurn,
    roomMode,
    selectedAgentSlugs,
    inDesktop,
    execTarget,
    selectedWorkDir,
    desktopNodeSlug,
    desktopHarnesses,
    activeLocalRunRef,
    mainOwnsLocalSync,
    setPendingLocalPermission,
    flushLocalRunSync,
    attachEventStream,
    loadChatList,
    onActiveConversationChange,
    t,
  });

  const actions = useHubConversationActions({
    activeChat,
    setActiveChat,
    setChatList,
    selectedSpaceSlug,
    onSelectSpace,
    onActiveConversationChange,
    onNavigateUri,
    closeStreamRef,
    streamingTailPlaceholderChatRef,
    composerWrapperRef,
    setStreamState,
    setActiveProjectId,
    setPrompt,
    setTaskMode,
    setApprovalMode,
    setSelectedModel,
    modelExplicitlySelected,
    setSelectedAgentProfileId,
    agentProfiles: catalog.agentProfiles,
    roomPanelOpen,
    setRoomPanelOpen,
    setSelectedAgentSlugs,
    setMobileInboxOpen,
    setMobileStage,
    setThreadSearchOpen,
    setThreadSearchQuery,
    setInspectorTarget,
    setError,
    retryIntent,
    setRetryIntent,
    renameDraft,
    setRenamingId,
    deletingItem,
    setDeletingItem,
    setDeletingProfile: profilesImport.setDeletingProfile,
    setContextTrayOpen: ctxFiles.setContextTrayOpen,
    setDisabledContextIds: ctxFiles.setDisabledContextIds,
    setSelectedMentions: ctxFiles.setSelectedMentions,
    insertFileReferenceByPath: ctxFiles.insertFileReferenceByPath,
    isRunning: Boolean(isRunning),
    submitting,
    loadChatList,
    selectExistingChat,
    handleSubmit,
    handleCompactContext,
    toneLocale,
    t,
  });

  const { pinned: pinnedChats, recent: recentChats } = useMemo(
    () => filterAndSortHubChatList(chatList, inboxFilter, inboxQuery),
    [chatList, inboxFilter, inboxQuery],
  );

  const threadMatchesCount = useMemo(() => {
    if (!activeChat) return 0;
    const base = filterHubThreadMessages(activeChat.messages, threadSearchQuery).length;
    const lastMsg = activeChat.messages[activeChat.messages.length - 1];
    return isRunning && lastMsg?.role === "user" && !threadSearchQuery.trim() ? base + 1 : base;
  }, [activeChat, isRunning, threadSearchQuery]);

  const handlePromptChange = useCallback(
    (nextVal: string) => {
      setPrompt(nextVal);
      if (
        nextVal.includes("@") &&
        ctxFiles.filesLoadedForSpace !== selectedSpaceSlug &&
        !ctxFiles.loadingFiles
      ) {
        ctxFiles.fetchSpaceFiles(false);
      }
    },
    [ctxFiles, selectedSpaceSlug],
  );

  // Keyboard shortcuts (⌘⇧O new chat, Esc abort stream, ⌘. close inspector)
  useEffect(() => {
    const unsubscribe = tinykeys(window, {
      "$mod+Shift+O": (e) => {
        e.preventDefault();
        actions.handleStartNewChat();
      },
      "$mod+.": (e) => {
        e.preventDefault();
        setInspectorTarget((prev) => (prev ? null : prev));
      },
      Escape: () => {
        if (
          isRunning &&
          !profilesImport.profileOpen &&
          !profilesImport.importOpen &&
          !pendingLocalPermission &&
          !deletingItem &&
          !profilesImport.deletingProfile &&
          !ctxFiles.contextPickerOpen &&
          !execPickerOpen
        ) {
          void handleAbort();
        }
      },
    });
    return () => unsubscribe();
  }, [
    actions,
    ctxFiles.contextPickerOpen,
    deletingItem,
    execPickerOpen,
    handleAbort,
    isRunning,
    pendingLocalPermission,
    profilesImport.deletingProfile,
    profilesImport.importOpen,
    profilesImport.profileOpen,
  ]);

  const sidebarProps = {
    selectedSpaceSlug,
    spaceOptions: catalog.spaceOptions,
    inboxQuery,
    inboxFilter,
    inboxFilterOptions: catalog.inboxFilterOptions,
    loadingList,
    chatListCount: chatList.length,
    pinnedChats,
    recentChats,
    activeChatId: activeChat?.id ?? null,
    renamingId,
    renameDraft,
    onSelectSpaceChange: actions.handleSpaceSelectionChange,
    onInboxQueryChange: setInboxQuery,
    onInboxFilterChange: setInboxFilter,
    onOpenImport: () => {
      setMobileInboxOpen(false);
      profilesImport.setImportError(null);
      profilesImport.setImportOpen(true);
    },
    onStartNewChat: actions.handleStartNewChat,
    onSelectChat: (item: ChatListItem) => void selectExistingChat(item),
    onTogglePin: (item: ChatListItem) => void actions.handleTogglePin(item),
    onStartRename: (item: ChatListItem) => {
      setRenamingId(item.id);
      setRenameDraft(item.title);
    },
    onRenameDraftChange: setRenameDraft,
    onCancelRename: () => setRenamingId(null),
    onCommitRename: (item: ChatListItem) => void actions.handleCommitSidebarRename(item),
    onRequestDelete: setDeletingItem,
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 max-w-full flex-1 flex-col gap-2.5 lg:gap-3">
      {demoMode && (
        <ToneAlert
          tone="info"
          title={toneLocale === "zh" ? "演示模式" : "Demo Mode"}
          className="flex-wrap items-start gap-y-2 sm:flex-nowrap sm:items-center"
          action={
            onOpenSettings ? (
              <ToneButton
                variant="secondary"
                size="xs"
                onClick={onOpenSettings}
                className="shrink-0 whitespace-nowrap"
              >
                <Settings
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("hub.goToSettings")}
              </ToneButton>
            ) : undefined
          }
        >
          {t("hub.demoBanner")}
        </ToneAlert>
      )}

      {error && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "对话请求失败" : "Request failed"}
          dismissible
          onDismiss={() => {
            setError(null);
            setRetryIntent(null);
          }}
          action={
            retryIntent ? (
              <ToneButton variant="secondary" size="xs" onClick={actions.handleExecuteRetry}>
                {t("hub.retry")}
              </ToneButton>
            ) : undefined
          }
        >
          {error}
        </ToneAlert>
      )}

      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 lg:grid lg:grid-cols-[288px_minmax(0,1fr)] xl:grid-cols-[312px_minmax(0,1fr)]">
        <aside
          className={toneCn(
            "min-h-0 min-w-0 flex-col overflow-hidden rounded-[var(--tone-radius-lg)] bg-[var(--tone-bg-subtle)]",
            mobileStage === "list" ? "flex flex-1 md:hidden lg:flex" : "hidden lg:flex",
          )}
        >
          <HubSessionSidebar {...sidebarProps} showHeaderBar hideTitle={false} />
        </aside>

        <section
          className={toneCn(
            "relative min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
            mobileStage === "chat" ? "flex" : "hidden md:flex",
          )}
        >
          <HubConversationHeader
            selectedSpace={selectedSpace}
            selectedSpaceSlug={selectedSpaceSlug}
            spaceOptions={catalog.spaceOptions}
            activeChat={activeChat}
            streamState={streamState}
            activeProjectId={activeProjectId}
            activeProjectName={catalog.activeProjectName}
            spaceProjects={catalog.spaceProjects}
            threadSearchOpen={threadSearchOpen}
            threadSearchQuery={threadSearchQuery}
            threadMatchesCount={threadMatchesCount}
            compacting={compacting}
            isRunning={Boolean(isRunning)}
            promotingTarget={actions.promotingTarget}
            roomPanelOpen={roomPanelOpen}
            selectedAgentSlugsCount={selectedAgentSlugs.length}
            onMobileBack={() => setMobileStage("list")}
            onOpenTabletInbox={() => setMobileInboxOpen(true)}
            onSelectSpaceChange={actions.handleSpaceSelectionChange}
            onRenameActiveChat={actions.renameConversationById}
            onSelectProject={setActiveProjectId}
            onNavigateUri={onNavigateUri}
            onToggleThreadSearch={() => {
              setThreadSearchOpen((v) => {
                if (v) setThreadSearchQuery("");
                return !v;
              });
            }}
            onThreadSearchChange={setThreadSearchQuery}
            onCloseThreadSearch={() => {
              setThreadSearchQuery("");
              setThreadSearchOpen(false);
            }}
            onPreviewExport={actions.handlePreviewExport}
            onCompactContext={() => void handleCompactContext()}
            onPromoteAllToKb={() => void actions.handlePromoteToKB()}
            onToggleRoomPanel={() => setRoomPanelOpen((prev) => !prev)}
          />

          <HubThreadView
            activeChat={activeChat}
            selectedSpaceSlug={selectedSpaceSlug}
            spaceTitle={selectedSpace?.name ?? t("nav.hub")}
            isRunning={Boolean(isRunning)}
            submitting={submitting}
            isMultiAiRoomTurn={isMultiAiRoomTurn}
            isDesktopWide={isDesktopWide}
            threadSearchQuery={threadSearchQuery}
            promotingTarget={actions.promotingTarget}
            inspectorTarget={inspectorTarget}
            activeProviderBrandKey={catalog.activeProviderBrandKey}
            activeModelOption={catalog.activeModelOption}
            activeModelValue={catalog.activeModelValue}
            starterPrompts={catalog.starterPrompts}
            enabledSkills={catalog.enabledSkills}
            onAbort={() => void handleAbort()}
            onEditUserMessage={actions.handleEditUserMessage}
            onInspectDiff={actions.handleInspectDiff}
            onOpenSource={actions.handleOpenSource}
            onOpenArtifact={actions.handleOpenArtifact}
            onRegenerateFromIndex={handleRegenerateFromIndex}
            onPromoteToKB={(seq) => void actions.handlePromoteToKB(seq)}
            onCaptureToKB={spaces.length > 0 ? setCapturePayload : undefined}
            onSmartNavigateUri={actions.handleSmartNavigateUri}
            onNavigateUri={onNavigateUri}
            onSelectStarter={(starter) => void handleSubmit(starter)}
            onSelectSkillPrompt={actions.handleSelectSkillPrompt}
            onCloseInspector={() => setInspectorTarget(null)}
          />

          <HubComposerBar
            composerWrapperRef={composerWrapperRef}
            activeChat={activeChat}
            selectedSpaceName={selectedSpace?.name ?? selectedSpaceSlug}
            selectedSpaceSlug={selectedSpaceSlug}
            prompt={prompt}
            submitting={submitting}
            isRunning={Boolean(isRunning)}
            isMultiAiRoomTurn={isMultiAiRoomTurn}
            isMultiAiRoomMode={isMultiAiRoomMode}
            roomPanelOpen={roomPanelOpen}
            roomMode={roomMode}
            roomModeOptions={catalog.roomModeOptions}
            agentProfiles={catalog.agentProfiles}
            selectedAgentSlugs={selectedAgentSlugs}
            selectedMentions={ctxFiles.selectedMentions}
            composerAttachments={ctxFiles.composerAttachments}
            uploadingAttachment={ctxFiles.uploadingAttachment}
            slashCommands={catalog.slashCommands}
            mentionCandidates={ctxFiles.mentionCandidates}
            modelOptions={catalog.modelOptions}
            activeModelValue={catalog.activeModelValue}
            modelParams={modelParams}
            taskMode={taskMode}
            modeOptions={catalog.modeOptions}
            activeTaskModeLabel={catalog.activeTaskModeLabel}
            approvalMode={approvalMode}
            approvalModeOptions={catalog.approvalModeOptions}
            activeApprovalModeLabel={catalog.activeApprovalModeLabel}
            selectedAgentProfileId={selectedAgentProfileId}
            employeeOptions={catalog.employeeOptions}
            activeEmployeeLabel={catalog.activeEmployeeLabel}
            contextPickerOpen={ctxFiles.contextPickerOpen}
            contextSearch={ctxFiles.contextSearch}
            loadingFiles={ctxFiles.loadingFiles}
            searchingContext={ctxFiles.searchingContext}
            spaceFiles={ctxFiles.spaceFiles}
            contextSearchHits={ctxFiles.contextSearchHits}
            inDesktop={inDesktop}
            desktopHarnesses={desktopHarnesses}
            desktopAllowedRoots={desktopAllowedRoots}
            execTarget={execTarget}
            selectedWorkDir={selectedWorkDir}
            execPickerOpen={execPickerOpen}
            localSyncStatus={localSyncStatus}
            tokenTelemetry={ctxFiles.tokenTelemetry}
            onPromptChange={handlePromptChange}
            onSubmit={() => void handleSubmit()}
            onAbort={() => void handleAbort()}
            onRemoveMention={(id) =>
              ctxFiles.setSelectedMentions((prev) => prev.filter((item) => item.id !== id))
            }
            onPickAttachmentFiles={ctxFiles.handlePickAttachmentFiles}
            onRemoveAttachment={(id) =>
              ctxFiles.setComposerAttachments((prev) => prev.filter((item) => item.id !== id))
            }
            onPasteFiles={(files) => void ctxFiles.handleUploadAttachmentFiles(files)}
            onSelectSlashCommand={actions.handleSelectSlashCommand}
            onSelectMention={actions.handleSelectMention}
            onEditLastUserMessage={actions.handleEditLastUserMessage}
            onModelChange={(val) => {
              setSelectedModel(val);
              setModelExplicitlySelected(true);
            }}
            onModelParamsChange={setModelParams}
            onContextPickerOpenChange={ctxFiles.handleContextPickerOpenChange}
            onContextSearchChange={ctxFiles.setContextSearch}
            onInsertResourceMention={ctxFiles.insertResourceMention}
            onInsertFileByPath={ctxFiles.insertFileReferenceByPath}
            onTaskModeChange={setTaskMode}
            onApprovalModeChange={actions.handleApprovalModeChange}
            onEmployeeChange={actions.handleEmployeeChange}
            onExecPickerOpenChange={setExecPickerOpen}
            onSelectExecTarget={setExecTarget}
            onSelectWorkDir={setSelectedWorkDir}
            onAddDesktopWorkDir={() => void handleAddDesktopWorkDir()}
            onOpenContextTray={() => ctxFiles.setContextTrayOpen(true)}
            onSetRoomPanelOpen={setRoomPanelOpen}
            onRoomModeChange={setRoomMode}
            onClearSelectedAgents={() => setSelectedAgentSlugs([])}
            onOpenCreateProfile={profilesImport.openCreateProfileDialog}
            onToggleAgentMention={actions.toggleAgentMention}
            onEditProfile={profilesImport.openEditProfileDialog}
            onDeleteProfile={profilesImport.setDeletingProfile}
          />
        </section>
      </div>

      <HubDialogs
        activeChat={activeChat}
        selectedSpaceSlug={selectedSpaceSlug}
        isDesktopWide={isDesktopWide}
        inspectorTarget={inspectorTarget}
        onCloseInspector={() => setInspectorTarget(null)}
        onNavigateUri={onNavigateUri}
        mobileInboxOpen={mobileInboxOpen}
        onCloseMobileInbox={() => setMobileInboxOpen(false)}
        tabletInboxContent={<HubSessionSidebar {...sidebarProps} showHeaderBar hideTitle />}
        deletingItem={deletingItem}
        deletingConv={actions.deletingConv}
        onCancelDeleteConv={() => {
          if (!actions.deletingConv) setDeletingItem(null);
        }}
        onConfirmDeleteConv={() => void actions.handleConfirmDelete()}
        importOpen={profilesImport.importOpen}
        importingChat={profilesImport.importingChat}
        importError={profilesImport.importError}
        importFormat={profilesImport.importFormat}
        importFormatOptions={catalog.importFormatOptions}
        importTitle={profilesImport.importTitle}
        importRawText={profilesImport.importRawText}
        importUploadFiles={profilesImport.importUploadFiles}
        onCloseImport={() => {
          if (!profilesImport.importingChat) profilesImport.setImportOpen(false);
        }}
        onClearImportError={() => profilesImport.setImportError(null)}
        onImportFormatChange={profilesImport.setImportFormat}
        onImportTitleChange={profilesImport.setImportTitle}
        onImportRawTextChange={profilesImport.setImportRawText}
        onSelectImportFiles={(files) => void profilesImport.handleSelectImportFiles(files)}
        onRemoveImportFile={(id) =>
          profilesImport.setImportUploadFiles((prev) => prev.filter((f) => f.id !== id))
        }
        onSubmitImport={() => void profilesImport.handleImportHistory()}
        deletingProfile={profilesImport.deletingProfile}
        deletingProf={profilesImport.deletingProf}
        onCancelDeleteProfile={() => {
          if (!profilesImport.deletingProf) profilesImport.setDeletingProfile(null);
        }}
        onConfirmDeleteProfile={() => void profilesImport.handleConfirmDeleteProfile()}
        profileOpen={profilesImport.profileOpen}
        editingProfileId={profilesImport.editingProfileId}
        creatingProfile={profilesImport.creatingProfile}
        profileError={profilesImport.profileError}
        profName={profilesImport.profName}
        profPersona={profilesImport.profPersona}
        profSlug={profilesImport.profSlug}
        profKind={profilesImport.profKind}
        profEngine={profilesImport.profEngine}
        profModelAlias={profilesImport.profModelAlias}
        profApprovalMode={profilesImport.profApprovalMode}
        profMaxTurns={profilesImport.profMaxTurns}
        profSkillSlugs={profilesImport.profSkillSlugs}
        profAllowedTools={profilesImport.profAllowedTools}
        profileKindOptions={catalog.profileKindOptions}
        profileModelAliasOptions={profileModelAliasOptions}
        profEngineOptions={catalog.profEngineOptions}
        approvalModeOptions={catalog.approvalModeOptions}
        enabledSkills={catalog.enabledSkills}
        onCloseProfile={() => {
          if (!profilesImport.creatingProfile) {
            profilesImport.setProfileOpen(false);
            profilesImport.setEditingProfileId(null);
          }
        }}
        onClearProfileError={() => profilesImport.setProfileError(null)}
        onProfNameChange={profilesImport.setProfName}
        onProfPersonaChange={profilesImport.setProfPersona}
        onProfSlugChange={profilesImport.setProfSlug}
        onProfKindChange={profilesImport.setProfKind}
        onProfEngineChange={profilesImport.setProfEngine}
        onProfModelAliasChange={profilesImport.setProfModelAlias}
        onProfApprovalModeChange={profilesImport.setProfApprovalMode}
        onProfMaxTurnsChange={profilesImport.setProfMaxTurns}
        onToggleProfSkillSlug={(slug) =>
          profilesImport.setProfSkillSlugs((prev) =>
            prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug],
          )
        }
        onToggleProfAllowedTool={(tool) =>
          profilesImport.setProfAllowedTools((prev) =>
            prev.includes(tool) ? prev.filter((item) => item !== tool) : [...prev, tool],
          )
        }
        onSaveProfile={() => void profilesImport.handleSaveProfile()}
        pendingLocalPermission={pendingLocalPermission}
        respondingPermission={respondingPermission}
        onRespondLocalPermission={(decision) => void handleRespondLocalPermission(decision)}
        contextTrayOpen={ctxFiles.contextTrayOpen}
        onCloseContextTray={() => ctxFiles.setContextTrayOpen(false)}
        contextTrayItems={ctxFiles.contextTrayItems}
        maxTokens={ctxFiles.tokenTelemetry.maxTokens}
        compacting={compacting}
        onToggleContextItem={ctxFiles.handleToggleContextItem}
        onRemoveContextItem={ctxFiles.handleRemoveContextItem}
        onCompactContext={() => void handleCompactContext()}
        onPruneContext={ctxFiles.handlePruneContext}
      />

      {capturePayload && (
        <Suspense fallback={null}>
          <LazyCaptureToKbDialog
            open={true}
            spaces={spaces}
            defaultSpaceSlug={activeChat?.spaceSlug || selectedSpaceSlug}
            initialTitle={capturePayload.title}
            initialContent={capturePayload.content}
            sourceChannelId={capturePayload.sourceChannelId}
            sourceMessageRef={capturePayload.sourceMessageRef}
            onClose={() => setCapturePayload(null)}
            onCaptured={(info) => {
              if (!onNavigateUri) return;
              const targetStatus = info.status === "quarantined" ? "quarantined" : "pending";
              onNavigateUri(
                `fdb://${encodeURIComponent(info.spaceSlug)}?tab=proposals&proposal=${encodeURIComponent(info.proposalId)}&status=${encodeURIComponent(targetStatus)}`,
              );
            }}
          />
        </Suspense>
      )}
    </div>
  );
}
