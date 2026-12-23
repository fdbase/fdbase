import {
  BookmarkPlus,
  Cpu,
  Download,
  Minimize2,
  Plus,
  Settings,
  Terminal,
  Users,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { tinykeys } from "tinykeys";

import { api } from "@/api";
import { HubComposerBar } from "@/components/hub/HubComposerBar";
import { HubConversationHeader } from "@/components/hub/HubConversationHeader";
import { HubDialogs } from "@/components/hub/HubDialogs";
import {
  buildExportFilename,
  downloadConversationMarkdown,
  formatConversationToMarkdown,
} from "@/components/hub/HubExport";
import type { HubInspectorTarget } from "@/components/hub/HubInspectorPane";
import {
  AssistantMessageBody,
  AssistantMessageMeta,
  HubEmptyWelcomeState,
  renderUserTextWithFdbLinks,
} from "@/components/hub/HubMessageParts";
import { HubSessionSidebar } from "@/components/hub/HubSessionSidebar";
import { HubStreamingTail } from "@/components/hub/HubStreamingTail";
import type {
  ChatListItem,
  HubRetryIntent,
  HubViewProps,
  InboxSourceFilter,
  PrimaryRoomMode,
} from "@/components/hub/hub-types";
import { formatCompactTimestamp, isUpstreamErrorMessage } from "@/components/hub/hub-utils";
import { hubStreamingStore } from "@/components/hub/streaming-store";
import type { ToolDiffInspectPayload } from "@/components/hub/ToolCallTimeline";
import { useHubContextAndFiles } from "@/components/hub/useHubContextAndFiles";
import { useHubProfilesAndImport } from "@/components/hub/useHubProfilesAndImport";
import { useHubSessions } from "@/components/hub/useHubSessions";
import { useHubSubmit } from "@/components/hub/useHubSubmit";
import { hasBuiltinLogo } from "@/components/ProviderLogo";
import { ToneChatThread, type ToneChatThreadMessage } from "@/components/tone/chat-thread";
import type { ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import type { ToneModelOption, ToneModelParams } from "@/components/ui/model-switcher";
import type { ToneMentionChip, ToneSlashCommand } from "@/components/ui/prompt-composer";
import type { ToneSegmentedOption } from "@/components/ui/segmented-control";
import type { ToneSelectOption } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { MarkdownArtifactOpenPayload } from "@/lib/markdown";
import { type FdbNavigateHandler, formatFdbUriLabel, parseFdbUri } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { shellPluginRegistry, useShellCapabilities } from "@/shell/plugin-registry";
import type {
  AgentApprovalMode,
  AgentProfile,
  ModelAlias,
  ModelProvider,
  ProjectItem,
  SkillItem,
  TaskMode,
} from "@/types";

export type { HubViewProps };

const LazyToneSplitPane = lazy(() =>
  import("@/components/tone/split-pane").then((m) => ({ default: m.ToneSplitPane })),
);
const LazyHubInspectorPane = lazy(() =>
  import("@/components/hub/HubInspectorPane").then((m) => ({ default: m.HubInspectorPane })),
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
  const [spaceProjectsState, setSpaceProjectsState] = useState<{
    spaceSlug: string;
    items: ProjectItem[];
  }>({ spaceSlug: "", items: [] });
  const spaceProjects = useMemo(
    () =>
      selectedSpaceSlug && spaceProjectsState.spaceSlug === selectedSpaceSlug
        ? spaceProjectsState.items
        : [],
    [selectedSpaceSlug, spaceProjectsState],
  );
  const [resolvedProject, setResolvedProject] = useState<{ id: string; name: string } | null>(null);
  const activeProjectName = useMemo(() => {
    if (!activeProjectId) return null;
    const fromSpace = spaceProjects.find((p) => p.id === activeProjectId);
    if (fromSpace?.name) return fromSpace.name;
    return resolvedProject?.id === activeProjectId ? resolvedProject.name : null;
  }, [activeProjectId, resolvedProject, spaceProjects]);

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
  const [deletingConv, setDeletingConv] = useState(false);

  const [gatewayAliases, setGatewayAliases] = useState<ModelAlias[]>([]);
  const [gatewayProviders, setGatewayProviders] = useState<ModelProvider[]>([]);
  const [selectedModel, setSelectedModel] = useState("default");
  const [modelExplicitlySelected, setModelExplicitlySelected] = useState(false);
  const [modelParams, setModelParams] = useState<ToneModelParams>({
    temperature: 0.7,
    reasoning: false,
  });

  const [enabledSkills, setEnabledSkills] = useState<SkillItem[]>([]);
  const [selectedAgentProfileId, setSelectedAgentProfileId] = useState<string>("");
  const [approvalMode, setApprovalMode] = useState<AgentApprovalMode>("confirm_write");
  const [compacting, setCompacting] = useState(false);
  const [threadSearchOpen, setThreadSearchOpen] = useState(false);
  const [threadSearchQuery, setThreadSearchQuery] = useState("");
  const [inspectorTarget, setInspectorTarget] = useState<HubInspectorTarget | null>(null);

  const [roomPanelOpen, setRoomPanelOpen] = useState(false);
  const [agentProfiles, setAgentProfiles] = useState<AgentProfile[]>([]);
  const [selectedAgentSlugs, setSelectedAgentSlugs] = useState<string[]>([]);
  const [roomMode, setRoomMode] = useState<PrimaryRoomMode>("parallel_synthesis");
  const [promotingTarget, setPromotingTarget] = useState<string | null>(null);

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
    if (!agentRoomsEnabled) return;
    let active = true;
    api
      .listAgentProfiles(selectedSpaceId)
      .then((list) => {
        if (active) setAgentProfiles(list);
      })
      .catch(() => {
        if (active) setAgentProfiles([]);
      });
    return () => {
      active = false;
    };
  }, [agentRoomsEnabled, selectedSpaceId]);

  useEffect(() => {
    if (!devStudioEnabled) return;
    let active = true;
    const controller = new AbortController();
    api
      .listSkills({ spaceId: selectedSpaceId, enabledOnly: true, signal: controller.signal })
      .then((list) => {
        if (active) setEnabledSkills(list.filter((s) => s.enabled !== false));
      })
      .catch(() => {
        if (active) setEnabledSkills([]);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [devStudioEnabled, selectedSpaceId]);

  useEffect(() => {
    let active = true;
    Promise.allSettled([api.listGatewayAliases(), api.listGatewayProviders()]).then(
      ([aliasRes, providerRes]) => {
        if (!active) return;
        if (aliasRes.status === "fulfilled") setGatewayAliases(aliasRes.value);
        if (providerRes.status === "fulfilled") setGatewayProviders(providerRes.value);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!selectedSpaceSlug || !projectsEnabled) return;
    let active = true;
    const controller = new AbortController();
    api
      .listProjects(selectedSpaceSlug, { signal: controller.signal })
      .then((list) => {
        if (!active) return;
        setSpaceProjectsState({
          spaceSlug: selectedSpaceSlug,
          items: list.filter((p) => p.status !== "archived"),
        });
      })
      .catch(() => {
        if (active) setSpaceProjectsState({ spaceSlug: selectedSpaceSlug, items: [] });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [projectsEnabled, selectedSpaceSlug]);

  useEffect(() => {
    if (!projectsEnabled || !activeProjectId || spaceProjects.some((p) => p.id === activeProjectId))
      return;
    let active = true;
    const projectId = activeProjectId;
    api
      .getProject(projectId)
      .then((proj) => {
        if (active && proj?.name) setResolvedProject({ id: projectId, name: proj.name });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeProjectId, projectsEnabled, spaceProjects]);

  useEffect(() => {
    if (!newChatTrigger || newChatTrigger === lastNewChatTriggerRef.current) return;
    lastNewChatTriggerRef.current = newChatTrigger;
    closeStreamRef.current?.();
    setActiveChat(null);
    setActiveProjectId(null);
    setMobileStage("chat");
    onActiveConversationChange?.(null);
  }, [closeStreamRef, newChatTrigger, onActiveConversationChange, setActiveChat]);

  const modelOptions = useMemo<ReadonlyArray<ToneModelOption>>(() => {
    const opts: ToneModelOption[] = [];
    const seen = new Set<string>();
    for (const alias of gatewayAliases) {
      const value = alias.alias.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      const upstream = alias.upstream_model?.trim();
      const isDefault = value === "default";
      opts.push({
        value,
        label: isDefault ? upstream || t("hub.model.defaultRoute") : value,
        group: t("hub.model.routeSlots"),
        provider: alias.provider_name || alias.provider_slug || undefined,
        description: isDefault
          ? alias.provider_name || alias.provider_slug || undefined
          : upstream || undefined,
        badge: isDefault && upstream ? t("hub.model.defaultBadge") : undefined,
      });
    }
    for (const provider of gatewayProviders) {
      if (!provider.enabled) continue;
      for (const m of provider.discovered_models ?? []) {
        const modelId = m.id?.trim();
        if (!modelId) continue;
        const value = `${provider.slug}/${modelId}`;
        if (seen.has(value)) continue;
        seen.add(value);
        opts.push({
          value,
          label: m.name || modelId,
          group: provider.name,
          provider: provider.name,
          contextWindow:
            typeof m.context_window === "number" && m.context_window > 0
              ? `${Math.round(m.context_window / 1000)}K`
              : undefined,
          badge: provider.is_local ? t("hub.model.localBadge") : undefined,
        });
      }
    }
    if (opts.length === 0) {
      opts.push({
        value: "default",
        label: t("hub.model.defaultRoute"),
        group: t("hub.model.smartRouting"),
        provider: sysInfo?.harness?.engine || "gateway",
        badge: demoMode ? t("common.demoMode") : undefined,
      });
    }
    return opts;
  }, [demoMode, gatewayAliases, gatewayProviders, sysInfo?.harness?.engine, t]);

  const activeModelValue = useMemo(() => {
    if (modelOptions.some((m) => m.value === selectedModel)) return selectedModel;
    return modelOptions[0]?.value ?? "default";
  }, [modelOptions, selectedModel]);

  const activeModelOption = useMemo(
    () => modelOptions.find((m) => m.value === activeModelValue) ?? modelOptions[0],
    [activeModelValue, modelOptions],
  );

  const activeProviderBrandKey = useMemo(() => {
    const slashPrefix = activeModelValue.includes("/") ? activeModelValue.split("/")[0] : "";
    for (const candidate of [
      slashPrefix,
      activeModelOption?.provider ?? "",
      activeModelOption?.label ?? "",
      sysInfo?.harness?.engine ?? "",
    ]) {
      if (candidate && hasBuiltinLogo(candidate)) return candidate;
    }
    return slashPrefix || activeModelOption?.provider || sysInfo?.harness?.engine || "";
  }, [
    activeModelOption?.label,
    activeModelOption?.provider,
    activeModelValue,
    sysInfo?.harness?.engine,
  ]);

  const employeeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__default__", label: t("hub.employee.default") },
      ...agentProfiles.map((prof) => ({
        value: prof.id,
        label: prof.name,
        description: prof.model_alias || prof.slug,
      })),
    ],
    [agentProfiles, t],
  );
  const activeEmployeeLabel =
    employeeOptions.find((opt) => opt.value === (selectedAgentProfileId || "__default__"))?.label ??
    t("hub.employee.default");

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
    activeProjectName,
    activeEmployeeLabel,
    modelOptions,
    activeModelValue,
    agentProfiles,
    toneLocale,
    onCompactContext: handleCompactContext,
    t,
  });

  const profilesImport = useHubProfilesAndImport({
    selectedSpaceId,
    selectedSpaceSlug,
    activeModelValue,
    setAgentProfiles,
    setSelectedAgentSlugs,
    setError,
    setRetryIntent,
    loadChatList,
    selectExistingChat,
    t,
  });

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
    activeModelValue,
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

  const inboxFilterOptions = useMemo<ReadonlyArray<ToneSegmentedOption<InboxSourceFilter>>>(
    () => [
      { value: "all", label: t("hub.inbox.filter.all") },
      { value: "internal", label: t("hub.inbox.filter.internal") },
      { value: "channel", label: t("hub.inbox.filter.channel") },
      { value: "import", label: t("hub.inbox.filter.import") },
    ],
    [t],
  );
  const importFormatOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "whatsapp_txt", label: t("hub.importDialog.format.whatsapp_txt") },
      { value: "telegram_json", label: t("hub.importDialog.format.telegram_json") },
      { value: "wechat_json", label: t("hub.importDialog.format.wechat_json") },
      { value: "slack_json", label: t("hub.importDialog.format.slack_json") },
    ],
    [t],
  );
  const roomModeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<PrimaryRoomMode>>>(
    () => [
      { value: "mention", label: t("hub.room.mode.mention") },
      { value: "parallel_synthesis", label: t("hub.room.mode.parallel_synthesis") },
      { value: "debate", label: t("hub.room.mode.debate") },
      { value: "relay", label: t("hub.room.mode.relay") },
    ],
    [t],
  );
  const profileKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "internal", label: t("hub.profileDialog.kind.internal") },
      { value: "external_acp", label: t("hub.profileDialog.kind.external_acp") },
      { value: "external_mcp", label: t("hub.profileDialog.kind.external_mcp") },
    ],
    [t],
  );
  const profileModelAliasOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const base: ToneSelectOption[] = modelOptions.map((m) => ({
      value: m.value,
      label: m.label,
      description: m.description ?? m.provider,
    }));
    const cur = profilesImport.profModelAlias.trim();
    if (cur && !base.some((o) => o.value === cur)) base.unshift({ value: cur, label: cur });
    return base;
  }, [modelOptions, profilesImport.profModelAlias]);
  const modeOptions = useMemo<ReadonlyArray<{ value: TaskMode; label: string }>>(
    () => [
      { value: "execute", label: t("hub.mode.execute") },
      { value: "plan", label: t("hub.mode.plan") },
      { value: "deep_plan", label: t("hub.mode.deep_plan") },
    ],
    [t],
  );
  const activeTaskModeLabel =
    modeOptions.find((opt) => opt.value === taskMode)?.label ?? t("hub.mode.execute");
  const approvalModeOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "confirm_write", label: t("hub.policy.confirm_write") },
      { value: "auto", label: t("hub.policy.auto") },
      { value: "confirm_all", label: t("hub.policy.confirm_all") },
    ],
    [t],
  );
  const activeApprovalModeLabel =
    approvalModeOptions.find((opt) => opt.value === approvalMode)?.label ??
    t("hub.policy.confirm_write");
  const profEngineOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "__default__", label: t("hub.profileDialog.engine.default") },
      { value: "gateway", label: t("hub.profileDialog.engine.gateway") },
      { value: "pi_rpc", label: t("hub.profileDialog.engine.pi_rpc") },
      { value: "acp", label: t("hub.profileDialog.engine.acp") },
    ],
    [t],
  );
  const starterPrompts = useMemo(
    () => [t("hub.starter.1"), t("hub.starter.2"), t("hub.starter.3"), t("hub.starter.4")],
    [t],
  );
  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => spaces.map((sp) => ({ value: sp.slug, label: sp.name, description: sp.slug })),
    [spaces],
  );

  const filteredChatList = useMemo(() => {
    const q = inboxQuery.trim().toLowerCase();
    return chatList
      .filter((item) => {
        if (inboxFilter !== "all" && item.sourceKind !== inboxFilter) return false;
        if (q && !item.title.toLowerCase().includes(q)) return false;
        return true;
      })
      .sort((a, b) => (Boolean(a.pinned) !== Boolean(b.pinned) ? (a.pinned ? -1 : 1) : 0));
  }, [chatList, inboxFilter, inboxQuery]);
  const pinnedChats = useMemo(
    () => filteredChatList.filter((item) => item.pinned),
    [filteredChatList],
  );
  const recentChats = useMemo(
    () => filteredChatList.filter((item) => !item.pinned),
    [filteredChatList],
  );

  const slashCommands = useMemo<ReadonlyArray<ToneSlashCommand>>(() => {
    const iconCls = "h-3.5 w-3.5";
    return [
      ...enabledSkills.map((sk) => ({
        id: `skill:${sk.slug}`,
        command: sk.slug,
        label: sk.name || sk.slug,
        description: sk.description || sk.frontmatter?.description || sk.name || sk.slug,
        group: t("hub.slash.group.skills"),
        icon: (
          <Cpu
            className={iconCls}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      })),
      ...(
        [
          ["execute", "hub.mode.execute"],
          ["plan", "hub.mode.plan"],
          ["deep_plan", "hub.mode.deep_plan"],
        ] as const
      ).map(([id, key]) => ({
        id,
        command: id,
        label: t(key),
        group: t("hub.slash.group.modes"),
        icon: (
          <Terminal
            className={iconCls}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      })),
      {
        id: "action:new",
        command: "new",
        label: t("hub.newConversation"),
        description: t("hub.slash.action.new"),
        group: t("hub.slash.group.actions"),
        icon: (
          <Plus
            className={iconCls}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
      {
        id: "action:compact",
        command: "compact",
        label: t("hub.compact.btn"),
        description: t("hub.slash.action.compact"),
        group: t("hub.slash.group.actions"),
        icon: (
          <Minimize2
            className={iconCls}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
      {
        id: "action:export",
        command: "export",
        label: t("hub.export.btn"),
        description: t("hub.slash.action.export"),
        group: t("hub.slash.group.actions"),
        icon: (
          <Download
            className={iconCls}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
      {
        id: "action:room",
        command: "room",
        label: t("hub.room.toggle"),
        description: t("hub.slash.action.room"),
        group: t("hub.slash.group.actions"),
        icon: (
          <Users
            className={iconCls}
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
            aria-hidden="true"
          />
        ),
      },
    ];
  }, [enabledSkills, t]);

  const toggleAgentMention = useCallback((slug: string) => {
    setSelectedAgentSlugs((prev) =>
      prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug],
    );
  }, []);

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

  const renameConversationById = useCallback(
    async (id: string, currentTitle: string, nextTitle: string) => {
      const trimmed = nextTitle.trim();
      if (!trimmed || trimmed === currentTitle) return;
      await api.renameConversation(id, trimmed);
      setChatList((prev) => prev.map((c) => (c.id === id ? { ...c, title: trimmed } : c)));
      setActiveChat((prev) => (prev && prev.id === id ? { ...prev, title: trimmed } : prev));
      toneToast.success(t("hub.renamedToast"));
    },
    [setActiveChat, setChatList, t],
  );

  const handleCommitSidebarRename = useCallback(
    async (item: ChatListItem) => {
      const draft = renameDraft;
      setRenamingId(null);
      try {
        await renameConversationById(item.id, item.title, draft);
      } catch (err) {
        setError(formatHumanError(err, t, "hub.loadConvFailed").message);
      }
    },
    [renameConversationById, renameDraft, t],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deletingItem || deletingConv) return;
    const target = deletingItem;
    setDeletingConv(true);
    setError(null);
    setRetryIntent(null);
    try {
      await api.deleteConversation(target.id);
      setChatList((prev) => prev.filter((c) => c.id !== target.id));
      if (activeChat?.id === target.id) {
        closeStreamRef.current?.();
        setActiveChat(null);
        setActiveProjectId(null);
        onActiveConversationChange?.(null);
      }
      setDeletingItem(null);
      toneToast.success(t("hub.deletedToast"));
    } catch (err) {
      setDeletingItem(null);
      setError(formatHumanError(err, t, "hub.loadConvFailed").message);
      setRetryIntent({ kind: "deleteConv", item: target });
    } finally {
      setDeletingConv(false);
    }
  }, [
    activeChat,
    closeStreamRef,
    deletingConv,
    deletingItem,
    onActiveConversationChange,
    setActiveChat,
    setChatList,
    t,
  ]);

  const handlePromoteToKB = useCallback(
    async (seq?: number) => {
      if (!activeChat || activeChat.backend !== "conversations" || promotingTarget) return;
      const key = seq ? `seq:${seq}` : "all";
      setPromotingTarget(key);
      setError(null);
      setRetryIntent(null);
      try {
        const res = await api.promoteConversationToKB(activeChat.id, seq ? { seq } : {});
        const count = typeof res?.count === "number" && res.count > 0 ? res.count : 1;
        const promotedUri = res?.promoted?.[0]?.source_uri;
        toneToast.success(
          res?.count ? t("hub.savedToKbCountToast", { count }) : t("hub.savedToKbToast"),
          promotedUri && onNavigateUri
            ? { action: { label: t("hub.viewInKb"), onClick: () => onNavigateUri(promotedUri) } }
            : undefined,
        );
      } catch (err) {
        setError(formatHumanError(err, t, "hub.saveToKbFailed").message);
        setRetryIntent({ kind: "promote", seq });
      } finally {
        setPromotingTarget(null);
      }
    },
    [activeChat, onNavigateUri, promotingTarget, t],
  );

  const handleEditUserMessage = useCallback((content: string) => {
    setPrompt(content);
    window.requestAnimationFrame(() => {
      const ta = composerWrapperRef.current?.querySelector("textarea");
      if (ta) {
        ta.focus();
        const len = ta.value.length;
        ta.setSelectionRange(len, len);
      }
    });
  }, []);

  const handleStartNewChat = useCallback(() => {
    hubStreamingStore.reset();
    streamingTailPlaceholderChatRef.current = null;
    setActiveChat(null);
    setActiveProjectId(null);
    setMobileInboxOpen(false);
    setMobileStage("chat");
    setThreadSearchOpen(false);
    setThreadSearchQuery("");
    setInspectorTarget(null);
    ctxFiles.setContextTrayOpen(false);
    ctxFiles.setDisabledContextIds(new Set());
    onActiveConversationChange?.(null);
    closeStreamRef.current?.();
    setStreamState("open");
  }, [
    closeStreamRef,
    ctxFiles,
    onActiveConversationChange,
    setActiveChat,
    setStreamState,
    streamingTailPlaceholderChatRef,
  ]);

  const handleSpaceSelectionChange = useCallback(
    (val: string) => {
      onSelectSpace(val);
      setActiveChat(null);
      setActiveProjectId(null);
      onActiveConversationChange?.(null);
      closeStreamRef.current?.();
      setStreamState("open");
    },
    [closeStreamRef, onActiveConversationChange, onSelectSpace, setActiveChat, setStreamState],
  );

  const handleTogglePin = useCallback(
    async (item: ChatListItem) => {
      if (item.backend !== "conversations") return;
      const nextPinned = !item.pinned;
      setChatList((prev) => prev.map((c) => (c.id === item.id ? { ...c, pinned: nextPinned } : c)));
      setActiveChat((prev) =>
        prev && prev.id === item.id ? { ...prev, pinned: nextPinned } : prev,
      );
      try {
        await api.updateConversation(item.id, { pinned: nextPinned });
        toneToast.success(nextPinned ? t("hub.pin.pinnedToast") : t("hub.pin.unpinnedToast"));
      } catch (err) {
        setChatList((prev) =>
          prev.map((c) => (c.id === item.id ? { ...c, pinned: !nextPinned } : c)),
        );
        setActiveChat((prev) =>
          prev && prev.id === item.id ? { ...prev, pinned: !nextPinned } : prev,
        );
        toneToast.error(formatHumanError(err, t, "hub.loadConvFailed").message);
      }
    },
    [setActiveChat, setChatList, t],
  );

  const handleExportMarkdown = useCallback(() => {
    if (!activeChat || activeChat.messages.length === 0) return;
    downloadConversationMarkdown(activeChat, toneLocale);
    toneToast.success(t("hub.export.successToast"));
  }, [activeChat, t, toneLocale]);

  const handlePreviewExport = useCallback(() => {
    if (!activeChat || activeChat.messages.length === 0) return;
    setInspectorTarget({
      kind: "export",
      title: activeChat.title || (toneLocale === "zh" ? "对话导出" : "Conversation Export"),
      filename: buildExportFilename(activeChat),
      markdown: formatConversationToMarkdown(activeChat, toneLocale),
    });
  }, [activeChat, toneLocale]);

  const handleApprovalModeChange = useCallback(
    (nextMode: AgentApprovalMode) => {
      setApprovalMode(nextMode);
      if (activeChat && activeChat.backend === "conversations") {
        void api
          .updateConversation(activeChat.id, { policy: { approval_mode: nextMode } })
          .catch(() => {});
      }
    },
    [activeChat],
  );

  const handleEmployeeChange = useCallback(
    (nextId: string) => {
      const resolvedId = nextId === "__default__" ? "" : nextId;
      setSelectedAgentProfileId(resolvedId);
      const prof = agentProfiles.find((p) => p.id === resolvedId);
      if (prof) {
        if (prof.model_alias && !modelExplicitlySelected) setSelectedModel(prof.model_alias);
        const rawPol = prof.default_policy?.approval_mode;
        if (rawPol === "auto" || rawPol === "confirm_write" || rawPol === "confirm_all") {
          setApprovalMode(rawPol);
        }
      }
    },
    [agentProfiles, modelExplicitlySelected],
  );

  const handleOpenSource = useCallback(
    (source: ToneCitationSource) => {
      setInspectorTarget({
        kind: "source",
        source,
        spaceSlug: activeChat?.spaceSlug || selectedSpaceSlug,
      });
    },
    [activeChat?.spaceSlug, selectedSpaceSlug],
  );
  const handleOpenArtifact = useCallback((payload: MarkdownArtifactOpenPayload) => {
    setInspectorTarget({ kind: "artifact", payload });
  }, []);
  const handleInspectDiff = useCallback((payload: ToolDiffInspectPayload) => {
    setInspectorTarget({ kind: "diff", payload });
  }, []);

  const handleSmartNavigateUri = useCallback<FdbNavigateHandler>(
    (uri) => {
      const parsed = parseFdbUri(uri);
      if (parsed?.kind === "file") {
        setInspectorTarget({
          kind: "source",
          spaceSlug: parsed.spaceSlug || activeChat?.spaceSlug || selectedSpaceSlug,
          source: {
            id: uri,
            index: 1,
            title: formatFdbUriLabel(uri),
            domain: `${parsed.spaceSlug || selectedSpaceSlug}/file`,
            url: uri,
            excerpt: "",
          },
        });
        return;
      }
      onNavigateUri?.(uri);
    },
    [activeChat?.spaceSlug, onNavigateUri, selectedSpaceSlug],
  );

  const handleEditLastUserMessage = useCallback(() => {
    if (!activeChat || isRunning || submitting) return;
    for (let i = activeChat.messages.length - 1; i >= 0; i -= 1) {
      const m = activeChat.messages[i];
      if (m.role === "user" && m.content.trim()) {
        handleEditUserMessage(m.content);
        return;
      }
    }
  }, [activeChat, handleEditUserMessage, isRunning, submitting]);

  // Keyboard shortcuts (⌘⇧O new chat, Esc abort stream, ⌘. close inspector)
  useEffect(() => {
    const unsubscribe = tinykeys(window, {
      "$mod+Shift+O": (e) => {
        e.preventDefault();
        handleStartNewChat();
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
    ctxFiles.contextPickerOpen,
    deletingItem,
    execPickerOpen,
    handleAbort,
    handleStartNewChat,
    isRunning,
    pendingLocalPermission,
    profilesImport.deletingProfile,
    profilesImport.importOpen,
    profilesImport.profileOpen,
  ]);

  const threadSearchTrimmed = threadSearchQuery.trim().toLowerCase();

  const threadMessages = useMemo<ReadonlyArray<ToneChatThreadMessage>>(() => {
    if (!activeChat) return [];
    const indexedMessages = activeChat.messages
      .map((msg, idx) => ({ msg, idx }))
      .filter(({ msg }) => {
        if (!threadSearchTrimmed) return true;
        return `${msg.content}\n${msg.thinking ?? ""}\n${msg.sender_name ?? ""}`
          .toLowerCase()
          .includes(threadSearchTrimmed);
      });
    const items: ToneChatThreadMessage[] = indexedMessages.map(({ msg, idx }) => {
      const isMsgStreaming = msg.status === "streaming";
      const timestamp = formatCompactTimestamp(msg.created_at, toneLocale) || undefined;
      if (msg.role === "user") {
        return {
          id: msg.id,
          role: "user",
          author: msg.sender_name,
          timestamp,
          copyText: msg.content || undefined,
          editLabel: t("hub.editResend"),
          onEdit: !isRunning && !submitting ? () => handleEditUserMessage(msg.content) : undefined,
          content: (
            <div className="tn-prose-cjk min-w-0 max-w-full whitespace-pre-wrap break-words">
              {renderUserTextWithFdbLinks(msg.content, toneLocale, handleSmartNavigateUri)}
            </div>
          ),
        };
      }
      const isErrorBubble = !isMsgStreaming && isUpstreamErrorMessage(msg);
      const effectiveBodyText = isErrorBubble ? "" : msg.content;
      const hasThinking = Boolean(msg.thinking);
      const hasTools = Boolean(msg.tool_calls && msg.tool_calls.length > 0);
      const waitingText = hasTools
        ? t("hub.waitingTools")
        : hasThinking
          ? t("hub.thinking")
          : t("hub.waitingFirstToken");
      return {
        id: msg.id,
        role: "assistant",
        author: msg.sender_name,
        timestamp,
        meta:
          (!isMsgStreaming && hasThinking) || hasTools ? (
            <AssistantMessageMeta
              thinking={isMsgStreaming ? undefined : msg.thinking}
              thinkingDurationSec={msg.thinkingDurationSec}
              hasContent={Boolean(msg.content)}
              isStreaming={isMsgStreaming}
              toolCalls={msg.tool_calls}
              locale={toneLocale}
              onInspectDiff={handleInspectDiff}
            />
          ) : undefined,
        content: isErrorBubble ? null : isMsgStreaming ? (
          <HubStreamingTail
            chatId={activeChat.id}
            messageId={msg.id}
            baseContent={effectiveBodyText}
            baseThinking={msg.thinking}
            baseThinkingDurationSec={msg.thinkingDurationSec}
            waitingText={waitingText}
            locale={toneLocale}
          />
        ) : (
          <AssistantMessageBody
            content={effectiveBodyText}
            citations={msg.citations}
            approval={msg.approval}
            contextManifest={msg.contextManifest}
            isStreaming={isMsgStreaming}
            waitingText={waitingText}
            fallbackDomain={t("hub.citation.spaceRef")}
            approvalFallbackTitle={t("hub.approval.title")}
            openCenterLabel={t("hub.approval.openCenter")}
            approvedToast={t("hub.approval.approvedToast")}
            rejectedToast={t("hub.approval.rejectedToast")}
            failFallback={t("hub.sendFailed")}
            locale={toneLocale}
            onNavigateUri={handleSmartNavigateUri}
            onOpenSource={handleOpenSource}
            onOpenArtifact={handleOpenArtifact}
          />
        ),
        copyText: isErrorBubble ? undefined : effectiveBodyText || undefined,
        streaming: isMsgStreaming,
        status: isErrorBubble ? "error" : msg.status === "aborted" ? "aborted" : "normal",
        error: isErrorBubble ? msg.error || msg.content || t("hub.genFailedFallback") : undefined,
        showFeedback: !isErrorBubble,
        onRegenerate: !isMsgStreaming ? () => handleRegenerateFromIndex(idx) : undefined,
        actions:
          activeChat.backend === "conversations" &&
          !isMsgStreaming &&
          !isErrorBubble &&
          Boolean(effectiveBodyText) ? (
            <ToneButton
              variant="ghost"
              size="xs"
              loading={Boolean(msg.seq && promotingTarget === `seq:${msg.seq}`)}
              onClick={() => void handlePromoteToKB(msg.seq)}
            >
              <BookmarkPlus
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("hub.saveToKb")}
            </ToneButton>
          ) : undefined,
      };
    });
    const lastMsg = activeChat.messages[activeChat.messages.length - 1];
    if (isRunning && lastMsg?.role === "user" && !threadSearchTrimmed) {
      items.push({
        id: "__pending-first-token__",
        role: "assistant",
        streaming: true,
        content: <ToneThinkingShimmer text={t("hub.waitingFirstToken")} />,
      });
    }
    return items;
  }, [
    activeChat,
    handleEditUserMessage,
    handleInspectDiff,
    handleOpenArtifact,
    handleOpenSource,
    handlePromoteToKB,
    handleRegenerateFromIndex,
    handleSmartNavigateUri,
    isRunning,
    promotingTarget,
    submitting,
    t,
    threadSearchTrimmed,
    toneLocale,
  ]);

  const handleExecuteRetry = useCallback(() => {
    if (!retryIntent) return;
    if (retryIntent.kind === "list") {
      setError(null);
      setRetryIntent(null);
      void loadChatList();
    } else if (retryIntent.kind === "select") {
      void selectExistingChat(retryIntent.item);
    } else if (retryIntent.kind === "submit") {
      void handleSubmit(retryIntent.text);
    } else if (retryIntent.kind === "promote") {
      void handlePromoteToKB(retryIntent.seq);
    } else if (retryIntent.kind === "deleteConv") {
      setDeletingItem(retryIntent.item);
    } else {
      profilesImport.setDeletingProfile(retryIntent.profile);
    }
  }, [
    handlePromoteToKB,
    handleSubmit,
    loadChatList,
    profilesImport,
    retryIntent,
    selectExistingChat,
  ]);

  const handleSelectSkillPrompt = useCallback((promptText: string) => {
    setPrompt(promptText);
    window.requestAnimationFrame(() => {
      composerWrapperRef.current?.querySelector("textarea")?.focus();
    });
  }, []);

  const handleSelectSlashCommand = useCallback(
    (cmd: ToneSlashCommand) => {
      if (cmd.id === "execute" || cmd.id === "plan" || cmd.id === "deep_plan") {
        setTaskMode(cmd.id);
      } else if (cmd.id === "action:new") {
        handleStartNewChat();
      } else if (cmd.id === "action:compact") {
        void handleCompactContext();
      } else if (cmd.id === "action:export") {
        handleExportMarkdown();
      } else if (cmd.id === "action:room") {
        setRoomPanelOpen((prev) => !prev);
      } else if (cmd.id.startsWith("skill:")) {
        const slug = cmd.command;
        ctxFiles.setSelectedMentions((prev) =>
          prev.some((m) => m.id === `skill:${slug}`)
            ? prev
            : [...prev, { id: `skill:${slug}`, label: `/${slug}`, kind: "skill", uri: "" }],
        );
      }
    },
    [ctxFiles, handleCompactContext, handleExportMarkdown, handleStartNewChat],
  );

  const handleSelectMention = useCallback(
    (mention: ToneMentionChip) => {
      if (mention.kind === "agent" && mention.id.startsWith("agent:")) {
        const prof = agentProfiles.find((p) => p.id === mention.id.slice("agent:".length));
        if (prof) {
          if (roomPanelOpen) toggleAgentMention(prof.slug);
          else handleEmployeeChange(prof.id);
        }
        return;
      }
      ctxFiles.insertFileReferenceByPath(mention.id);
    },
    [agentProfiles, ctxFiles, handleEmployeeChange, roomPanelOpen, toggleAgentMention],
  );

  const sidebarProps = {
    selectedSpaceSlug,
    spaceOptions,
    inboxQuery,
    inboxFilter,
    inboxFilterOptions,
    loadingList,
    chatListCount: chatList.length,
    pinnedChats,
    recentChats,
    activeChatId: activeChat?.id ?? null,
    renamingId,
    renameDraft,
    onSelectSpaceChange: handleSpaceSelectionChange,
    onInboxQueryChange: setInboxQuery,
    onInboxFilterChange: setInboxFilter,
    onOpenImport: () => {
      setMobileInboxOpen(false);
      profilesImport.setImportError(null);
      profilesImport.setImportOpen(true);
    },
    onStartNewChat: handleStartNewChat,
    onSelectChat: (item: ChatListItem) => void selectExistingChat(item),
    onTogglePin: (item: ChatListItem) => void handleTogglePin(item),
    onStartRename: (item: ChatListItem) => {
      setRenamingId(item.id);
      setRenameDraft(item.title);
    },
    onRenameDraftChange: setRenameDraft,
    onCancelRename: () => setRenamingId(null),
    onCommitRename: (item: ChatListItem) => void handleCommitSidebarRename(item),
    onRequestDelete: setDeletingItem,
  };

  const chatThreadNode = (
    <div key={activeChat?.id ?? "__new__"} className="tone-view-enter flex min-h-0 flex-1 flex-col">
      <ToneChatThread
        threadKey={activeChat?.id ?? "__new__"}
        messages={threadMessages}
        streaming={Boolean(isRunning)}
        onStop={isRunning ? () => void handleAbort() : undefined}
        stopLabel={activeChat?.isRoom || isMultiAiRoomTurn ? t("hub.room.stopRoom") : t("hub.stop")}
        locale={toneLocale}
        className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
        scrollClassName="px-1 py-3 sm:px-2 lg:py-4"
        emptyState={
          threadSearchTrimmed ? (
            <div className="py-12 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {t("hub.threadSearch.empty")}
            </div>
          ) : (
            <HubEmptyWelcomeState
              spaceTitle={selectedSpace?.name ?? t("nav.hub")}
              activeProviderBrandKey={activeProviderBrandKey}
              activeModelOption={activeModelOption}
              activeModelValue={activeModelValue}
              starterPrompts={starterPrompts}
              enabledSkills={enabledSkills}
              onSelectStarter={(starter) => void handleSubmit(starter)}
              onSelectSkillPrompt={handleSelectSkillPrompt}
            />
          )
        }
      />
    </div>
  );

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
              <ToneButton variant="secondary" size="xs" onClick={handleExecuteRetry}>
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
            spaceOptions={spaceOptions}
            activeChat={activeChat}
            streamState={streamState}
            activeProjectId={activeProjectId}
            activeProjectName={activeProjectName}
            spaceProjects={spaceProjects}
            threadSearchOpen={threadSearchOpen}
            threadSearchQuery={threadSearchQuery}
            threadMatchesCount={threadMessages.length}
            compacting={compacting}
            isRunning={Boolean(isRunning)}
            promotingTarget={promotingTarget}
            roomPanelOpen={roomPanelOpen}
            selectedAgentSlugsCount={selectedAgentSlugs.length}
            onMobileBack={() => setMobileStage("list")}
            onOpenTabletInbox={() => setMobileInboxOpen(true)}
            onSelectSpaceChange={handleSpaceSelectionChange}
            onRenameActiveChat={renameConversationById}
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
            onPreviewExport={handlePreviewExport}
            onCompactContext={() => void handleCompactContext()}
            onPromoteAllToKb={() => void handlePromoteToKB()}
            onToggleRoomPanel={() => setRoomPanelOpen((prev) => !prev)}
          />

          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {inspectorTarget && isDesktopWide ? (
              <Suspense
                fallback={
                  <div className="flex min-h-0 flex-1 items-center justify-center">
                    <ToneSpinner size="sm" />
                  </div>
                }
              >
                <LazyToneSplitPane
                  defaultRatio={0.6}
                  minFirstPx={320}
                  minSecondPx={260}
                  stackBelow={640}
                  storageKey="hub-inspector"
                  locale={toneLocale}
                  className="min-h-0 flex-1 rounded-none border-0 bg-transparent"
                  firstClassName="flex min-h-0 flex-col overflow-hidden"
                  secondClassName="flex min-h-0 flex-col overflow-hidden border-l border-[var(--tone-border)]"
                  first={chatThreadNode}
                  second={
                    <div
                      key={
                        inspectorTarget.kind === "artifact"
                          ? `art:${inspectorTarget.payload.title}`
                          : inspectorTarget.kind === "diff"
                            ? `diff:${inspectorTarget.payload.filename}`
                            : inspectorTarget.kind === "export"
                              ? `exp:${inspectorTarget.filename}`
                              : `src:${inspectorTarget.source.id}`
                      }
                      className="tone-view-enter flex min-h-0 flex-1 flex-col"
                    >
                      <LazyHubInspectorPane
                        target={inspectorTarget}
                        locale={toneLocale}
                        onClose={() => setInspectorTarget(null)}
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
                    </div>
                  }
                />
              </Suspense>
            ) : (
              chatThreadNode
            )}
          </div>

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
            roomModeOptions={roomModeOptions}
            agentProfiles={agentProfiles}
            selectedAgentSlugs={selectedAgentSlugs}
            selectedMentions={ctxFiles.selectedMentions}
            composerAttachments={ctxFiles.composerAttachments}
            uploadingAttachment={ctxFiles.uploadingAttachment}
            slashCommands={slashCommands}
            mentionCandidates={ctxFiles.mentionCandidates}
            modelOptions={modelOptions}
            activeModelValue={activeModelValue}
            modelParams={modelParams}
            taskMode={taskMode}
            modeOptions={modeOptions}
            activeTaskModeLabel={activeTaskModeLabel}
            approvalMode={approvalMode}
            approvalModeOptions={approvalModeOptions}
            activeApprovalModeLabel={activeApprovalModeLabel}
            selectedAgentProfileId={selectedAgentProfileId}
            employeeOptions={employeeOptions}
            activeEmployeeLabel={activeEmployeeLabel}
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
            onSelectSlashCommand={handleSelectSlashCommand}
            onSelectMention={handleSelectMention}
            onEditLastUserMessage={handleEditLastUserMessage}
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
            onApprovalModeChange={handleApprovalModeChange}
            onEmployeeChange={handleEmployeeChange}
            onExecPickerOpenChange={setExecPickerOpen}
            onSelectExecTarget={setExecTarget}
            onSelectWorkDir={setSelectedWorkDir}
            onAddDesktopWorkDir={() => void handleAddDesktopWorkDir()}
            onOpenContextTray={() => ctxFiles.setContextTrayOpen(true)}
            onSetRoomPanelOpen={setRoomPanelOpen}
            onRoomModeChange={setRoomMode}
            onClearSelectedAgents={() => setSelectedAgentSlugs([])}
            onOpenCreateProfile={profilesImport.openCreateProfileDialog}
            onToggleAgentMention={toggleAgentMention}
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
        deletingConv={deletingConv}
        onCancelDeleteConv={() => {
          if (!deletingConv) setDeletingItem(null);
        }}
        onConfirmDeleteConv={() => void handleConfirmDelete()}
        importOpen={profilesImport.importOpen}
        importingChat={profilesImport.importingChat}
        importError={profilesImport.importError}
        importFormat={profilesImport.importFormat}
        importFormatOptions={importFormatOptions}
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
        profileKindOptions={profileKindOptions}
        profileModelAliasOptions={profileModelAliasOptions}
        profEngineOptions={profEngineOptions}
        approvalModeOptions={approvalModeOptions}
        enabledSkills={enabledSkills}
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
    </div>
  );
}
