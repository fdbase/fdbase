import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useState,
} from "react";

import { api } from "@/api";
import {
  buildExportFilename,
  downloadConversationMarkdown,
  formatConversationToMarkdown,
} from "@/components/hub/HubExport";
import type { HubInspectorTarget } from "@/components/hub/HubInspectorPane";
import type { ActiveChat, ChatListItem, HubRetryIntent } from "@/components/hub/hub-types";
import {
  classifyHubSlashCommand,
  findLastEditableUserMessage,
  resolveHubEmployeeProfileSelection,
} from "@/components/hub/hub-view-helpers";
import { hubStreamingStore } from "@/components/hub/streaming-store";
import type { ToolDiffInspectPayload } from "@/components/hub/ToolCallTimeline";
import type { ToneCitationSource } from "@/components/tone/sources-bar";
import type { ToneMentionChip, ToneSlashCommand } from "@/components/ui/prompt-composer";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { MarkdownArtifactOpenPayload } from "@/lib/markdown";
import { type FdbNavigateHandler, formatFdbUriLabel, parseFdbUri } from "@/lib/navigation";
import type { LeaderStreamState } from "@/lib/sse-leader";
import type { ToneLocale } from "@/lib/tone-format";
import type { AgentApprovalMode, AgentProfile, TaskMode } from "@/types";

export interface UseHubConversationActionsParams {
  activeChat: ActiveChat | null;
  setActiveChat: Dispatch<SetStateAction<ActiveChat | null>>;
  setChatList: Dispatch<SetStateAction<ChatListItem[]>>;
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  onActiveConversationChange?: (convId: string | null) => void;
  onNavigateUri?: FdbNavigateHandler;
  closeStreamRef: MutableRefObject<(() => void) | null>;
  streamingTailPlaceholderChatRef: MutableRefObject<string | null>;
  composerWrapperRef: MutableRefObject<HTMLDivElement | null>;
  setStreamState: Dispatch<SetStateAction<LeaderStreamState>>;
  setActiveProjectId: Dispatch<SetStateAction<string | null>>;
  setPrompt: Dispatch<SetStateAction<string>>;
  setTaskMode: Dispatch<SetStateAction<TaskMode>>;
  setApprovalMode: Dispatch<SetStateAction<AgentApprovalMode>>;
  setSelectedModel: Dispatch<SetStateAction<string>>;
  modelExplicitlySelected: boolean;
  setSelectedAgentProfileId: Dispatch<SetStateAction<string>>;
  agentProfiles: ReadonlyArray<AgentProfile>;
  roomPanelOpen: boolean;
  setRoomPanelOpen: Dispatch<SetStateAction<boolean>>;
  setSelectedAgentSlugs: Dispatch<SetStateAction<string[]>>;
  setMobileInboxOpen: Dispatch<SetStateAction<boolean>>;
  setMobileStage: Dispatch<SetStateAction<"list" | "chat">>;
  setThreadSearchOpen: Dispatch<SetStateAction<boolean>>;
  setThreadSearchQuery: Dispatch<SetStateAction<string>>;
  setInspectorTarget: Dispatch<SetStateAction<HubInspectorTarget | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  retryIntent: HubRetryIntent | null;
  setRetryIntent: Dispatch<SetStateAction<HubRetryIntent | null>>;
  renameDraft: string;
  setRenamingId: Dispatch<SetStateAction<string | null>>;
  deletingItem: ChatListItem | null;
  setDeletingItem: Dispatch<SetStateAction<ChatListItem | null>>;
  setDeletingProfile: Dispatch<SetStateAction<AgentProfile | null>>;
  setContextTrayOpen: Dispatch<SetStateAction<boolean>>;
  setDisabledContextIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setSelectedMentions: Dispatch<SetStateAction<Array<ToneMentionChip & { uri: string }>>>;
  insertFileReferenceByPath: (relPath: string) => void;
  isRunning: boolean;
  submitting: boolean;
  loadChatList: () => Promise<void>;
  selectExistingChat: (item: ChatListItem) => Promise<void>;
  handleSubmit: (overridePrompt?: string) => Promise<void>;
  handleCompactContext: () => Promise<void>;
  toneLocale: ToneLocale;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

export function useHubConversationActions({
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
  agentProfiles,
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
  setDeletingProfile,
  setContextTrayOpen,
  setDisabledContextIds,
  setSelectedMentions,
  insertFileReferenceByPath,
  isRunning,
  submitting,
  loadChatList,
  selectExistingChat,
  handleSubmit,
  handleCompactContext,
  toneLocale,
  t,
}: UseHubConversationActionsParams) {
  const [deletingConv, setDeletingConv] = useState(false);
  const [promotingTarget, setPromotingTarget] = useState<string | null>(null);

  const toggleAgentMention = useCallback(
    (slug: string) => {
      setSelectedAgentSlugs((prev) =>
        prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug],
      );
    },
    [setSelectedAgentSlugs],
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
    [renameConversationById, renameDraft, setError, setRenamingId, t],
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
    setActiveProjectId,
    setChatList,
    setDeletingItem,
    setError,
    setRetryIntent,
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
    [activeChat, onNavigateUri, promotingTarget, setError, setRetryIntent, t],
  );

  const handleEditUserMessage = useCallback(
    (content: string) => {
      setPrompt(content);
      window.requestAnimationFrame(() => {
        const ta = composerWrapperRef.current?.querySelector("textarea");
        if (ta) {
          ta.focus();
          const len = ta.value.length;
          ta.setSelectionRange(len, len);
        }
      });
    },
    [composerWrapperRef, setPrompt],
  );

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
    setContextTrayOpen(false);
    setDisabledContextIds(new Set());
    onActiveConversationChange?.(null);
    closeStreamRef.current?.();
    setStreamState("open");
  }, [
    closeStreamRef,
    onActiveConversationChange,
    setActiveChat,
    setActiveProjectId,
    setContextTrayOpen,
    setDisabledContextIds,
    setInspectorTarget,
    setMobileInboxOpen,
    setMobileStage,
    setStreamState,
    setThreadSearchOpen,
    setThreadSearchQuery,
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
    [
      closeStreamRef,
      onActiveConversationChange,
      onSelectSpace,
      setActiveChat,
      setActiveProjectId,
      setStreamState,
    ],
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
    downloadConversationMarkdown(activeChat, toneLocale === "zh" ? "zh" : "en");
    toneToast.success(t("hub.export.successToast"));
  }, [activeChat, t, toneLocale]);

  const handlePreviewExport = useCallback(() => {
    if (!activeChat || activeChat.messages.length === 0) return;
    const exportLocale = toneLocale === "zh" ? "zh" : "en";
    setInspectorTarget({
      kind: "export",
      title: activeChat.title || (exportLocale === "zh" ? "对话导出" : "Conversation Export"),
      filename: buildExportFilename(activeChat),
      markdown: formatConversationToMarkdown(activeChat, exportLocale),
    });
  }, [activeChat, setInspectorTarget, toneLocale]);

  const handleApprovalModeChange = useCallback(
    (nextMode: AgentApprovalMode) => {
      setApprovalMode(nextMode);
      if (activeChat && activeChat.backend === "conversations") {
        void api
          .updateConversation(activeChat.id, { policy: { approval_mode: nextMode } })
          .catch(() => {});
      }
    },
    [activeChat, setApprovalMode],
  );

  const handleEmployeeChange = useCallback(
    (nextId: string) => {
      const resolved = resolveHubEmployeeProfileSelection({
        nextId,
        agentProfiles,
        modelExplicitlySelected,
      });
      setSelectedAgentProfileId(resolved.resolvedProfileId);
      if (resolved.nextModelAlias) setSelectedModel(resolved.nextModelAlias);
      if (resolved.nextApprovalMode) setApprovalMode(resolved.nextApprovalMode);
    },
    [
      agentProfiles,
      modelExplicitlySelected,
      setApprovalMode,
      setSelectedAgentProfileId,
      setSelectedModel,
    ],
  );

  const handleOpenSource = useCallback(
    (source: ToneCitationSource) => {
      setInspectorTarget({
        kind: "source",
        source,
        spaceSlug: activeChat?.spaceSlug || selectedSpaceSlug,
      });
    },
    [activeChat?.spaceSlug, selectedSpaceSlug, setInspectorTarget],
  );

  const handleOpenArtifact = useCallback(
    (payload: MarkdownArtifactOpenPayload) => {
      setInspectorTarget({ kind: "artifact", payload });
    },
    [setInspectorTarget],
  );

  const handleInspectDiff = useCallback(
    (payload: ToolDiffInspectPayload) => {
      setInspectorTarget({ kind: "diff", payload });
    },
    [setInspectorTarget],
  );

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
    [activeChat?.spaceSlug, onNavigateUri, selectedSpaceSlug, setInspectorTarget],
  );

  const handleEditLastUserMessage = useCallback(() => {
    if (!activeChat || isRunning || submitting) return;
    const lastContent = findLastEditableUserMessage(activeChat.messages);
    if (lastContent) handleEditUserMessage(lastContent);
  }, [activeChat, handleEditUserMessage, isRunning, submitting]);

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
      setDeletingProfile(retryIntent.profile);
    }
  }, [
    handlePromoteToKB,
    handleSubmit,
    loadChatList,
    retryIntent,
    selectExistingChat,
    setDeletingItem,
    setDeletingProfile,
    setError,
    setRetryIntent,
  ]);

  const handleSelectSkillPrompt = useCallback(
    (promptText: string) => {
      setPrompt(promptText);
      window.requestAnimationFrame(() => {
        composerWrapperRef.current?.querySelector("textarea")?.focus();
      });
    },
    [composerWrapperRef, setPrompt],
  );

  const handleSelectSlashCommand = useCallback(
    (cmd: ToneSlashCommand) => {
      const action = classifyHubSlashCommand(cmd);
      if (action.kind === "mode") {
        setTaskMode(action.mode);
      } else if (action.kind === "new") {
        handleStartNewChat();
      } else if (action.kind === "compact") {
        void handleCompactContext();
      } else if (action.kind === "export") {
        handleExportMarkdown();
      } else if (action.kind === "room") {
        setRoomPanelOpen((prev) => !prev);
      } else if (action.kind === "skill") {
        const slug = action.slug;
        setSelectedMentions((prev) =>
          prev.some((m) => m.id === `skill:${slug}`)
            ? prev
            : [...prev, { id: `skill:${slug}`, label: `/${slug}`, kind: "skill", uri: "" }],
        );
      }
    },
    [
      handleCompactContext,
      handleExportMarkdown,
      handleStartNewChat,
      setRoomPanelOpen,
      setSelectedMentions,
      setTaskMode,
    ],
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
      insertFileReferenceByPath(mention.id);
    },
    [
      agentProfiles,
      handleEmployeeChange,
      insertFileReferenceByPath,
      roomPanelOpen,
      toggleAgentMention,
    ],
  );

  return {
    deletingConv,
    promotingTarget,
    toggleAgentMention,
    renameConversationById,
    handleCommitSidebarRename,
    handleConfirmDelete,
    handlePromoteToKB,
    handleEditUserMessage,
    handleStartNewChat,
    handleSpaceSelectionChange,
    handleTogglePin,
    handlePreviewExport,
    handleApprovalModeChange,
    handleEmployeeChange,
    handleOpenSource,
    handleOpenArtifact,
    handleInspectDiff,
    handleSmartNavigateUri,
    handleEditLastUserMessage,
    handleExecuteRetry,
    handleSelectSkillPrompt,
    handleSelectSlashCommand,
    handleSelectMention,
  };
}
