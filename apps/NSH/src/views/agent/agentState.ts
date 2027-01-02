/**
 * Core Agent Workbench reactive store composing `agentThreadOps`, `agentStreamOps`,
 * `agentWorkspaceOps`, `agentAttachmentsOps`, and `agentDiffAndCompactionOps`.
 */
import { type Accessor, batch, computed, effect, linkedSignal, type Signal, signal } from "nsh";
import {
  aiConfigRevision,
  defaultReasoningEffort,
  hydrateAiSettingsPrefs,
  preferredDefaultModelId,
} from "../../lib/aiSettingsPrefs";
import { apiClient, getApiOrigin } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  activeRouteParams,
  activeSpace,
  activeSpaceId,
  authToken,
  dataRefreshTick,
  inspectorOpen as globalInspectorOpen,
  pushToast,
  setActiveConversationForUnread,
  sseConnectionState as globalSseConnectionState,
  unregisterActiveLocalRun,
} from "../../lib/store";
import { setActiveSessionScope } from "../../shell/sidepane";
import { createAgentSidePaneBridge } from "../../shell/sidepane/sidePaneAgentBridge";
import type {
  ApprovalItem,
  BotItem,
  ChatMessage,
  ConversationItem,
  EffectiveRuntimeSnapshot,
  ExecutionPermissionMode,
  FallbackProfile,
  GatewayModelItem,
  GitStatusInfo,
  HarnessAgentInfo,
  ReasoningEffortLevel,
  UsageLimitInfo,
  WorktreeAuditReport,
  WorktreeInfo,
} from "../../lib/types";
import { copyTextSafe, runAgentThreadAndMessageSearch } from "./agentAssetOps";
import {
  type AgentAttachmentItem,
  createAgentAttachmentsOps,
} from "./agentAttachmentsOps";
import {
  buildCloudTurnPayload,
  createConvIsolationRegistry,
  encodeServerCompactionMessage,
} from "./agentConvIsolation";
import {
  computeDiffFiles,
  createAgentDiffAndCompactionOps,
} from "./agentDiffAndCompactionOps";
import {
  appendMentionToken,
  applyEdgeEventToMessages,
  BUILTIN_ZEROCLAW_ENGINE_ID,
  BUILTIN_ZEROCLAW_ID,
  extractMentions,
  formatHarnessAgentName,
  isBuiltinZeroClawHarness,
  mergeConversationMessages,
  PREFERRED_ENGINE_STORAGE_KEY,
  resolveAgentEngineIconId,
  resolveDefaultEngineSelection,
  sortAvailableHarnesses,
  writePersistedTranscript,
} from "./agentEdgeReducer";
import { createAgentHubOps, type AgentHubOps } from "./agentHubOps";
import { createCommHubStore, type CommHubStore } from "./commHubStore";
import { createAgentStreamOps } from "./agentStreamOps";
import { createAgentThreadOps } from "./agentThreadOps";
import type {
  AgentWorkbenchStore as BaseAgentWorkbenchStore,
  DiffFileEntry,
  DynamicInspectorTab,
  InspectorTab,
  PendingMessageJump,
  PendingPermissionRequest,
  SelectionReferenceItem,
  TimelineMarkerItem,
  TurnCheckpointEntry,
} from "./agentTypes";
import { createAgentWorkspaceOps } from "./agentWorkspaceOps";
import type { AskUserQuestionRequest } from "./AskUserQuestionCard";
import type { AssetPreviewTarget, PreviewAssetItem } from "./AssetPreviewPane";
import {
  deriveAutoConversationTitle,
  extractFdbResourceRefs,
  type FdbResourceRef,
  formatConversationAsMarkdown,
  isDefaultConversationTitle,
  type MentionCandidate,
} from "./chatWorkspaceRefs";
import {
  appendCompactionRecord,
  type AppendCompactionInput,
  type AppendCompactionResult,
  clearPersistedTranscript,
  type CompactionRecord,
  type EditTruncateResult,
  extractCompactionRecords,
  isCompactionMessage,
  LOCAL_TRANSCRIPT_PREFIX,
  MAX_PERSISTED_LOCAL_MESSAGES,
  prepareMessagesForRegenerate,
  readPersistedTranscript,
  type RegeneratePrepareResult,
  truncateMessagesForEdit,
} from "./edgeEventReducer";
import {
  clearThreadDraft,
  MAX_PERSISTED_THREAD_DRAFTS,
  PINNED_THREADS_STORAGE_KEY,
  readPinnedThreadIds,
  readPreferredEngine,
  readThreadDraft,
  THREAD_DRAFTS_STORAGE_KEY,
  togglePinnedThreadId,
  writePinnedThreadIds,
  writePreferredEngine,
  writeThreadDraft,
} from "./engineSelection";
import type { TurnDiagnosticMetric } from "./SessionDiagnosticsPane";
import type { StreamStage } from "./StreamStatusStrip";
import type { ThreadSearchHit } from "./ThreadSearchHitList";
import {
  appendSelectionReference,
  dequeueFollowUp,
  getSupportedEffortLevels,
  prependSelectionReferences,
  type QueuedMessageItem,
  removeSelectionReference,
  resolveDefaultGatewayModel,
  type StreamRecoveryErrorInfo,
  syncEffortForModel,
  type UnifiedToolStep,
} from "./zcodeChatModel";

export {
  appendCompactionRecord, appendMentionToken, applyEdgeEventToMessages,
  BUILTIN_ZEROCLAW_ENGINE_ID, BUILTIN_ZEROCLAW_ID, clearPersistedTranscript,
  clearThreadDraft, computeDiffFiles, extractCompactionRecords, extractMentions,
  formatHarnessAgentName, isBuiltinZeroClawHarness, isCompactionMessage,
  LOCAL_TRANSCRIPT_PREFIX, MAX_PERSISTED_LOCAL_MESSAGES, MAX_PERSISTED_THREAD_DRAFTS,
  mergeConversationMessages, PINNED_THREADS_STORAGE_KEY, PREFERRED_ENGINE_STORAGE_KEY,
  prepareMessagesForRegenerate, readPersistedTranscript, readPinnedThreadIds,
  readPreferredEngine, readThreadDraft, resolveAgentEngineIconId,
  resolveDefaultEngineSelection, sortAvailableHarnesses, THREAD_DRAFTS_STORAGE_KEY,
  togglePinnedThreadId, truncateMessagesForEdit, writePersistedTranscript,
  writePinnedThreadIds, writePreferredEngine, writeThreadDraft,
};
export type {
  AgentAttachmentItem, AppendCompactionInput, AppendCompactionResult,
  CompactionRecord, EditTruncateResult, RegeneratePrepareResult,
};
export type {
  DiffFileEntry, DynamicInspectorTab, EdgeEventApplyResult, FallbackNotice,
  FixedInspectorTab, InspectorTab, PendingMessageJump, PendingPermissionRequest,
  PermissionDecision, SavedScrollPosition, SelectionReferenceItem,
  TimelineMarkerItem, TurnCheckpointEntry,
} from "./agentTypes";

export interface AgentWorkbenchStore extends BaseAgentWorkbenchStore {
  hub: AgentHubOps;
  comm: CommHubStore;
  attachments: Signal<AgentAttachmentItem[]>;
  workspaceMentions: Signal<MentionCandidate[]>;
  previewAsset: Signal<PreviewAssetItem | null>;
  previewLoading: Signal<boolean>;
  previewError: Signal<string | null>;
  pinnedThreadIds: Signal<string[]>;
  activeDraft: Signal<string>;
  streamStartedAt: Signal<number | null>;
  compactions: Accessor<CompactionRecord[]>;
  streamStage: Accessor<StreamStage>;
  activeToolName: Accessor<string | null>;
  loadWorkspaceMentions(): Promise<void>;
  pickAndAttachLocalFile(): Promise<AgentAttachmentItem | null>;
  addAttachmentPaths(paths: string[]): Promise<void>;
  addAttachmentFiles(
    files: {
      name?: string;
      size?: number;
      type?: string;
      textContent?: string;
      kind?: AgentAttachmentItem["kind"];
      uri?: string;
    }[],
  ): void;
  removeAttachment(id: string): void;
  clearAttachments(): void;
  openFdbAssetPreview(ref: FdbResourceRef): Promise<void>;
  refreshAssetPreview(): Promise<void>;
  openPreviewInWorkspace(): void;
  editMessageAndResend(messageId: string, nextContent: string): Promise<void>;
  regenerateLastReply(assistantMessageId?: string): Promise<void>;
  compactActiveConversation(): Promise<CompactionRecord | null>;
  setActiveDraft(text: string): void;
  searchThreadsAndMessages(query: string): Promise<ThreadSearchHit[]>;
  exportActiveConversationMarkdown(): Promise<string>;
  acceptCurrentDiff(): Promise<void>;
  rejectCurrentDiff(): Promise<void>;
}

export function createAgentWorkbenchStore(): AgentWorkbenchStore {
  const conversations = signal<ConversationItem[]>([]);
  const activeConversationId = signal<string>(activeRouteParams().conversationId ?? "");
  const pinnedConversationIds = signal<string[]>([]);
  const runningConversationIds = signal<string[]>([]);
  const bots = signal<BotItem[]>([]);
  const harnesses = signal<HarnessAgentInfo[]>([]);
  const selectedEngineId = signal<string>("space:default");
  const preferredEngineId = signal<string | null>(null);
  const gatewayModels = signal<GatewayModelItem[]>([]);
  const selectedModelId = signal<string | null>(null);
  const recentModelIds = signal<string[]>([]);
  const reasoningEffort = signal<ReasoningEffortLevel>(defaultReasoningEffort());
  const permissionMode = signal<ExecutionPermissionMode>("guarded");
  const memoryHubEnabled = signal<boolean>(true);
  const queuedMessages = signal<QueuedMessageItem[]>([]);
  const queuePaused = signal<boolean>(false);
  const selectionReferences = signal<SelectionReferenceItem[]>([]);
  const contextUsedTokens = signal<number>(0);
  const messages = signal<ChatMessage[]>([]);
  const timelineMarkers = signal<TimelineMarkerItem[]>([]);
  const turnCheckpoints = signal<Record<string, TurnCheckpointEntry>>({});
  const turnMetrics = signal<TurnDiagnosticMetric[]>([]);
  const pendingPermissions = signal<PendingPermissionRequest[]>([]);
  const pendingQuestions = signal<AskUserQuestionRequest[]>([]);
  const serverApprovals = signal<ApprovalItem[]>([]);
  const editingMessage = signal<ChatMessage | null>(null);
  const streamError = signal<StreamRecoveryErrorInfo | null>(null);
  let sseReconnectCount = 0;
  let lastGlobalSseState = globalSseConnectionState();
  const sseConnectionState = linkedSignal<"connected" | "reconnecting" | "offline">(() => {
    const raw = globalSseConnectionState();
    if (raw === "reconnecting") return "reconnecting";
    if (raw === "offline" || raw === "unauthorized") return "offline";
    return "connected";
  });
  const sseReconnectAttempt = linkedSignal<number>(() => {
    const raw = globalSseConnectionState();
    if (raw === "connected") sseReconnectCount = 0;
    else if (raw === "reconnecting" && lastGlobalSseState !== "reconnecting") sseReconnectCount += 1;
    lastGlobalSseState = raw;
    return sseReconnectCount;
  });
  const streaming = signal<boolean>(false);
  const activeRunId = signal<string | null>(null);
  const effectiveRuntime = signal<EffectiveRuntimeSnapshot | null>(null);
  const loadingRuntime = signal<boolean>(false);
  const staleConfigEpoch = signal<number | null>(null);
  const repoRoot = signal<string>("");
  const terminalCwd = signal<string>("");
  const pendingTerminalInsert = signal<{ seq: number; command: string } | null>(null);
  const gitStatus = signal<GitStatusInfo | null>(null);
  const selectedDiffPath = signal<string | null>(null);
  const selectedDiffKind = signal<DiffFileEntry["kind"] | null>(null);
  const diffThreadId = signal<string | null>(null);
  const worktrees = signal<WorktreeInfo[]>([]);
  const worktreeAudit = signal<WorktreeAuditReport | null>(null);
  const loadingWorktreeAudit = signal<boolean>(false);
  const activeWorktreeThreadId = signal<string | null>(null);
  const diffPatch = signal<string>("");
  const diffLayout = signal<"split" | "unified">("unified");
  const diffStats = signal<{ added: number; deleted: number }>({ added: 0, deleted: 0 });
  const fallbackProfiles = signal<FallbackProfile[]>([]);
  const usageLimits = signal<UsageLimitInfo[]>([]);
  const voiceDictationActive = signal<boolean>(false);
  const voiceDictationTranscript = signal<{ seq: number; text: string } | null>(null);
  const threadError = signal<string | null>(null);
  const inspectorOpen = globalInspectorOpen;
  const inspectorTab = signal<InspectorTab>("diff");
  const openDynamicTabs = signal<DynamicInspectorTab[]>([]);
  const previewTarget = signal<AssetPreviewTarget | null>(null);
  const selectedBgTaskId = signal<string | null>(null);
  const inspectedSubagent = signal<UnifiedToolStep | null>(null);
  const loadingThreads = signal<boolean>(false);
  const loadingOlderMessages = signal<boolean>(false);
  const hasMoreMessages = signal<boolean>(false);
  const loadingDiff = signal<boolean>(false);
  const loadingWorktrees = signal<boolean>(false);
  const compacting = signal<boolean>(false);
  const pendingJumpMessage = signal<PendingMessageJump | null>(null);
  const attachments = signal<AgentAttachmentItem[]>([]);
  const workspaceMentions = signal<MentionCandidate[]>([]);
  const previewAsset = signal<PreviewAssetItem | null>(null);
  const previewLoading = signal<boolean>(false);
  const previewError = signal<string | null>(null);
  const activeDraft = signal<string>("");
  const streamStartedAt = signal<number | null>(null);

  let activeRunConversationId: string | null = null;
  let pendingModelChangeLabel: string | null = null;
  let jumpSeq = 0;
  let disposed = false;
  const localTranscripts = new Map<string, ChatMessage[]>();
  const draftCache = new Map<string, string>();
  const endedRunIds = new Set<string>();
  const convIsolation = createConvIsolationRegistry();
  const isEn = () => resolvedLocale() === "en";

  const markConvRunning = (convId: string, isRunning: boolean) => {
    if (!convId) return;
    runningConversationIds.update((list) =>
      isRunning
        ? list.includes(convId)
          ? list
          : [...list, convId]
        : list.filter((id) => id !== convId),
    );
  };

  const persistLocalMessages = (convId: string, list: ChatMessage[]) => {
    if (!convId) return;
    localTranscripts.set(convId, list);
    writePersistedTranscript(convId, list);
  };

  const invertedMessages = computed<ChatMessage[]>(() => [...messages()].reverse());
  const activeConversation = computed<ConversationItem | null>(
    () => conversations().find((c) => c.id === activeConversationId()) ?? conversations()[0] ?? null,
  );
  const availableHarnesses = computed<HarnessAgentInfo[]>(() =>
    sortAvailableHarnesses(harnesses(), preferredEngineId()),
  );
  const selectedModel = computed<GatewayModelItem | null>(() => {
    const id = selectedModelId();
    return id ? gatewayModels().find((m) => m.id === id) ?? null : null;
  });
  const supportedEffortLevels = computed<ReasoningEffortLevel[]>(() => {
    if (selectedEngineId().startsWith("harness:")) return ["off", "low", "medium", "high"];
    const model = selectedModel();
    if (!model) return gatewayModels().length > 0 ? [] : ["off", "low", "medium", "high"];
    return getSupportedEffortLevels(model);
  });
  const selectedEngineLabel = computed<string>(() => {
    const id = selectedEngineId();
    if (id === "space:default") {
      const model = selectedModel();
      return model ? model.display_name || model.id : t("agent.spaceModel");
    }
    if (id.startsWith("harness:")) {
      const agentId = id.slice("harness:".length);
      const matched = harnesses().find((h) => h.id === agentId);
      return matched
        ? formatHarnessAgentName(matched)
        : agentId.toLowerCase() === BUILTIN_ZEROCLAW_ID
          ? "FDBase 内置"
          : agentId;
    }
    return bots().find((b) => b.id === id)?.name ?? t("agent.spaceModel");
  });

  const compactions = computed<CompactionRecord[]>(() => extractCompactionRecords(messages()));
  const activeToolName = computed<string | null>(() => {
    const list = messages();
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const m = list[i];
      if (m.role !== "assistant") continue;
      const calls = m.tool_calls ?? [];
      for (let j = calls.length - 1; j >= 0; j -= 1) {
        if (calls[j].status === "running") return calls[j].name;
      }
      if (!m.streaming) break;
    }
    return null;
  });
  const streamStage = computed<StreamStage>(() => {
    if (!streaming()) return queuedMessages().length > 0 ? "queued" : "responding";
    if (activeToolName()) return "tooling";
    const last = messages()[messages().length - 1];
    return last && last.role === "assistant" && last.thinking && !last.thinking_done && !last.content
      ? "thinking"
      : "responding";
  });

  const diffFiles = computed<DiffFileEntry[]>(() => computeDiffFiles(gitStatus()));

  const buildMemoryHubBridge = () => {
    if (!memoryHubEnabled()) return null;
    const space = activeSpace();
    const spaceId = space?.id ?? activeSpaceId();
    if (!spaceId) return null;
    const enabled = space?.enabled_plugins ?? [];
    if (enabled.length > 0 && !enabled.includes("core.memory") && !enabled.includes("core.workspace")) {
      return null;
    }
    return {
      endpointUrl: `${getApiOrigin()}/api/v1/mcp/memory`,
      bearerToken: authToken() ?? undefined,
      spaceId,
    };
  };

  let streamOpsRef: ReturnType<typeof createAgentStreamOps> | null = null;
  let selectConversationRef: ((id: string) => Promise<void>) | null = null;

  const reloadConversationMessages = async (convId: string) => {
    if (!convId) return;
    try {
      const serverRes = await apiClient.listMessages(convId);
      const localMsgs = localTranscripts.get(convId) ?? [];
      const merged = mergeConversationMessages(serverRes.messages, localMsgs);
      localTranscripts.set(convId, merged);
      if (activeConversationId() === convId) messages.set(merged);
    } catch {
      // keep existing messages when reload fails transiently
    }
  };

  const drainNextQueuedMessage = () => {
    if (streaming() || queuePaused()) return;
    const { next, rest } = dequeueFollowUp(queuedMessages());
    if (!next) return;
    queuedMessages.set(rest);
    queueMicrotask(() => {
      void sendPromptWithMeta(next.text);
    });
  };

  const threadOps = createAgentThreadOps({
    conversations,
    activeConversationId,
    pinnedConversationIds,
    runningConversationIds,
    bots,
    harnesses,
    selectedEngineId,
    preferredEngineId,
    gatewayModels,
    selectedModelId,
    recentModelIds,
    reasoningEffort,
    permissionMode,
    queuedMessages,
    queuePaused,
    contextUsedTokens,
    messages,
    timelineMarkers,
    serverApprovals,
    editingMessage,
    streamError,
    repoRoot,
    terminalCwd,
    threadError,
    loadingThreads,
    loadingOlderMessages,
    hasMoreMessages,
    supportedEffortLevels,
    localTranscripts,
    flushAndDisposeCoalescer: () => streamOpsRef?.flushAndDisposeCoalescer(activeConversationId()),
    drainNextQueuedMessage,
    onModelSwitched: (label) => {
      pendingModelChangeLabel = label;
    },
    onSelectConversation: (id) =>
      selectConversationRef ? selectConversationRef(id) : Promise.resolve(),
  });

  const streamOps = createAgentStreamOps({
    activeConversationId,
    selectedEngineId,
    gatewayModels,
    selectedModelId,
    reasoningEffort,
    permissionMode,
    memoryHubEnabled,
    queuePaused,
    contextUsedTokens,
    messages,
    timelineMarkers,
    turnCheckpoints,
    turnMetrics,
    pendingPermissions,
    pendingQuestions,
    serverApprovals,
    editingMessage,
    streamError,
    streaming,
    activeRunId,
    repoRoot,
    activeWorktreeThreadId,
    activeConversation,
    selectedModel,
    supportedEffortLevels,
    selectedEngineLabel,
    localTranscripts,
    convIsolation,
    createNewThread: threadOps.createNewThread,
    selectGatewayModel: threadOps.selectGatewayModel,
    markConvRunning,
    persistLocalMessages,
    reloadConversationMessages,
    buildMemoryHubBridge,
    drainNextQueuedMessage,
    consumePendingModelChangeLabel: () => {
      const label = pendingModelChangeLabel;
      pendingModelChangeLabel = null;
      return label;
    },
    setActiveRunConversationId: (convId) => {
      activeRunConversationId = convId;
    },
    getActiveRunConversationId: () => activeRunConversationId,
  });
  streamOpsRef = streamOps;

  const workspaceOps = createAgentWorkspaceOps({
    activeConversationId,
    selectedEngineId,
    selectedModelId,
    reasoningEffort,
    permissionMode,
    memoryHubEnabled,
    activeRunId,
    effectiveRuntime,
    loadingRuntime,
    staleConfigEpoch,
    repoRoot,
    terminalCwd,
    pendingTerminalInsert,
    gitStatus,
    selectedDiffPath,
    selectedDiffKind,
    diffThreadId,
    worktrees,
    worktreeAudit,
    loadingWorktreeAudit,
    activeWorktreeThreadId,
    diffPatch,
    diffStats,
    fallbackProfiles,
    usageLimits,
    voiceDictationActive,
    voiceDictationTranscript,
    inspectorOpen,
    inspectorTab,
    openDynamicTabs,
    previewTarget,
    selectedBgTaskId,
    inspectedSubagent,
    loadingDiff,
    loadingWorktrees,
    buildMemoryHubBridge,
    cancelActiveRun: streamOps.cancelActiveRun,
  });

  const attachmentOps = createAgentAttachmentsOps({
    attachments,
    workspaceMentions,
    previewAsset,
    previewLoading,
    previewError,
    previewTarget,
    openDynamicTabs,
    inspectorOpen,
    inspectorTab,
    openLocalFilePreview: workspaceOps.openFilePreview,
  });

  const diffAndCompactionOps = createAgentDiffAndCompactionOps({
    activeConversationId,
    activeConversation,
    messages,
    compacting,
    repoRoot,
    diffThreadId,
    selectedDiffPath,
    selectedDiffKind,
    diffFiles,
    diffPatch,
    voiceDictationActive,
    activeRunId,
    streaming,
    streamStartedAt,
    effectiveRuntime,
    staleConfigEpoch,
    pendingPermissions,
    pendingQuestions,
    streamError,
    localTranscripts,
    endedRunIds,
    convIsolation,
    getActiveRunConversationId: () => activeRunConversationId,
    setActiveRunConversationId: (id) => {
      activeRunConversationId = id;
    },
    markConvRunning,
    persistLocalMessages,
    drainNextQueuedMessage,
    workspaceOps,
  });

  const loadGatewayModels = async () => {
    try {
      await hydrateAiSettingsPrefs().catch(() => undefined);
      const list = (await apiClient.listGatewayModels()).models ?? [];
      batch(() => {
        gatewayModels.set(list);
        if (list.length > 0) {
          const curId = selectedModelId();
          const current = curId ? list.find((m) => m.id === curId) : null;
          const preferredId = preferredDefaultModelId();
          const preferred =
            !current && preferredId ? list.find((m) => m.id === preferredId) ?? null : null;
          const nextModel = current ?? preferred ?? resolveDefaultGatewayModel(list);
          if (nextModel) {
            selectedModelId.set(nextModel.id);
            const baseEffort = current ? reasoningEffort() : defaultReasoningEffort();
            reasoningEffort.set(syncEffortForModel(nextModel, baseEffort));
          }
        }
      });
    } catch {
      // keep existing catalog if unavailable
    }
  };

  let lastAiConfigRev = aiConfigRevision();
  const stopAiConfigEffect: unknown = effect(() => {
    const rev = aiConfigRevision();
    if (disposed || rev === 0 || rev === lastAiConfigRev) {
      lastAiConfigRev = rev;
      return;
    }
    lastAiConfigRev = rev;
    queueMicrotask(() => {
      if (!disposed) void loadGatewayModels();
    });
  });

  const setActiveDraft = (text: string) => {
    activeDraft.set(text);
    const convId = activeConversationId();
    if (!convId) return;
    if (text.trim()) draftCache.set(convId, text);
    else draftCache.delete(convId);
    void writeThreadDraft(convId, text);
  };

  const addSelectionReference = (item: SelectionReferenceItem): boolean => {
    const res = appendSelectionReference(selectionReferences(), item);
    if (res.added) selectionReferences.set(res.list);
    return res.added;
  };
  const removeSelectionReferenceById = (id: string) => {
    selectionReferences.set(removeSelectionReference(selectionReferences(), id));
  };
  const clearSelectionReferences = () => selectionReferences.set([]);

  const swapConversationIsolation = (prevId: string, nextId: string) => {
    if (prevId && prevId !== nextId) {
      convIsolation.save(prevId, {
        pendingPermissions: pendingPermissions(),
        pendingQuestions: pendingQuestions(),
        queuedMessages: queuedMessages(),
        queuePaused: queuePaused(),
        streamError: streamError(),
        turnMetrics: turnMetrics(),
        contextUsedTokens: contextUsedTokens(),
        timelineMarkers: timelineMarkers(),
        turnCheckpoints: turnCheckpoints(),
        editingMessage: editingMessage(),
      });
    }
    const nextIso = convIsolation.get(nextId);
    batch(() => {
      pendingPermissions.set(nextIso.pendingPermissions);
      pendingQuestions.set(nextIso.pendingQuestions);
      queuedMessages.set(nextIso.queuedMessages);
      queuePaused.set(nextIso.queuePaused);
      selectionReferences.set([]);
      streamError.set(nextIso.streamError);
      turnMetrics.set(nextIso.turnMetrics);
      contextUsedTokens.set(nextIso.contextUsedTokens);
      timelineMarkers.set(nextIso.timelineMarkers);
      turnCheckpoints.set(nextIso.turnCheckpoints);
      editingMessage.set(nextIso.editingMessage);
      streaming.set(Boolean(nextId && runningConversationIds().includes(nextId)));
    });
  };

  const selectConversation = async (id: string) => {
    const prevId = activeConversationId();
    if (prevId !== id) swapConversationIsolation(prevId, id);
    const cachedDraft = id ? draftCache.get(id) : "";
    if (cachedDraft !== undefined) activeDraft.set(cachedDraft);
    const [, compactionRes, persistedDraft] = await Promise.all([
      threadOps.selectConversation(id),
      id
        ? apiClient.listCompactions(id).catch(() => ({ compactions: [] }))
        : Promise.resolve({ compactions: [] }),
      !id
        ? Promise.resolve("")
        : cachedDraft !== undefined
          ? Promise.resolve(cachedDraft)
          : readThreadDraft(id),
    ]);
    if (!id) {
      activeDraft.set("");
      return;
    }
    if (cachedDraft === undefined && persistedDraft) draftCache.set(id, persistedDraft);
    if (activeConversationId() !== id) return;
    const serverCompactionMsgs = (compactionRes.compactions ?? []).map((c, idx) =>
      encodeServerCompactionMessage(id, c, idx),
    );
    batch(() => {
      if (serverCompactionMsgs.length > 0) {
        const merged = mergeConversationMessages(serverCompactionMsgs, messages());
        localTranscripts.set(id, merged);
        messages.set(merged);
      }
      activeDraft.set(persistedDraft);
    });
    setActiveSessionScope(id || null);
  };
  selectConversationRef = selectConversation;

  const jumpToConversationMessage = async (convId: string, messageId?: string) => {
    if (!convId) return;
    if (activeConversationId() !== convId || messages().length === 0) {
      await selectConversation(convId);
    }
    if (messageId && activeConversationId() === convId) {
      jumpSeq += 1;
      pendingJumpMessage.set({ conversationId: convId, messageId, seq: jumpSeq });
    }
  };

  const clearPendingJumpMessage = () => pendingJumpMessage.set(null);

  const createNewThread = async (title?: string): Promise<ConversationItem | null> => {
    const prevId = activeConversationId();
    const created = await threadOps.createNewThread(title);
    if (created) {
      swapConversationIsolation(prevId, created.id);
      activeDraft.set("");
    }
    return created;
  };

  const sendPromptWithMeta = async (promptText: string) => {
    const rawTrimmed = promptText.trim();
    const pendingAttachments = attachments();
    const refsSnapshot = [...selectionReferences()];
    const trimmed = prependSelectionReferences(refsSnapshot, rawTrimmed, t("agent.quote.prefixTag"));
    if (!trimmed && pendingAttachments.length === 0) return;
    const isLocalHarness = selectedEngineId().startsWith("harness:");

    let cloudPayload: ReturnType<typeof buildCloudTurnPayload> | null = null;
    if (!isLocalHarness) {
      cloudPayload = buildCloudTurnPayload({
        promptText: trimmed,
        attachments: pendingAttachments,
        isEn: isEn(),
      });
      if (!cloudPayload.ok) {
        if (cloudPayload.reason !== "empty") {
          pushToast({
            title: isEn() ? "Attachment not ready" : "附件暂不可发送",
            description: cloudPayload.message,
            severity: "danger",
          });
        }
        return;
      }
    }

    const titleSeed = trimmed || pendingAttachments[0]?.name || "";
    let convId = activeConversationId();
    if (!convId) {
      const created = await createNewThread(
        deriveAutoConversationTitle(titleSeed) || titleSeed.slice(0, 28),
      );
      if (!created) return;
      convId = created.id;
    } else {
      const cur = conversations().find((c) => c.id === convId);
      if (cur && isDefaultConversationTitle(cur.title)) {
        const autoTitle = deriveAutoConversationTitle(titleSeed);
        if (autoTitle) {
          conversations.update((list) =>
            list.map((c) => (c.id === convId ? { ...c, title: autoTitle } : c)),
          );
          void apiClient.updateConversation(convId, { title: autoTitle }).catch(() => undefined);
        }
      }
      draftCache.delete(convId);
      void clearThreadDraft(convId);
    }

    const restoreSelectionRefsOnFailure = () => {
      if (refsSnapshot.length === 0) return;
      selectionReferences.update((cur) => (cur.length > 0 ? cur : refsSnapshot));
    };
    batch(() => {
      if (pendingAttachments.length > 0) attachments.set([]);
      if (refsSnapshot.length > 0) selectionReferences.set([]);
      activeDraft.set("");
      streamStartedAt.set(Date.now());
    });
    try {
      if (!isLocalHarness && cloudPayload && cloudPayload.ok) {
        await streamOps.sendPrompt(cloudPayload.content, {
          attachments: cloudPayload.attachments,
          workspaceRefs: cloudPayload.workspaceRefs,
          displayAttachments: cloudPayload.displayAttachments,
          onSendFailure: restoreSelectionRefsOnFailure,
        });
      } else {
        const localSuffix =
          pendingAttachments.length > 0
            ? `${trimmed ? "\n\n" : ""}${pendingAttachments
                .map((a) => `[Attachment: ${a.name} (${a.uri ?? a.localPath ?? a.id})]`)
                .join("\n")}`
            : "";
        await streamOps.sendPrompt(`${trimmed}${localSuffix}`, {
          onSendFailure: restoreSelectionRefsOnFailure,
        });
      }
    } catch (err) {
      restoreSelectionRefsOnFailure();
      throw err;
    } finally {
      if (!streaming()) streamStartedAt.set(null);
    }
  };

  const cancelActiveRun = async () => {
    hub.recordStoppedPrompt();
    const cancelledId = activeRunId();
    if (cancelledId) endedRunIds.add(cancelledId);
    try {
      await streamOps.cancelActiveRun();
    } finally {
      streamStartedAt.set(null);
    }
  };

  const editMessageAndResend = async (messageId: string, nextContent: string) => {
    const workspaceRefs = extractFdbResourceRefs(nextContent).map((r) => r.uri);
    streamStartedAt.set(Date.now());
    try {
      await streamOps.editMessageAndResend(messageId, nextContent, { workspaceRefs });
    } finally {
      if (!streaming()) streamStartedAt.set(null);
    }
  };

  const regenerateLastReply = async (assistantMessageId?: string) => {
    streamStartedAt.set(Date.now());
    try {
      await streamOps.regenerateLastReply(assistantMessageId);
    } finally {
      if (!streaming()) streamStartedAt.set(null);
    }
  };

  const searchThreadsAndMessages = (query: string): Promise<ThreadSearchHit[]> =>
    runAgentThreadAndMessageSearch({
      query,
      conversations: conversations(),
      activeConversationId: activeConversationId(),
      activeMessages: messages(),
      localTranscripts,
    });

  const exportActiveConversationMarkdown = async (): Promise<string> => {
    const conv = activeConversation() ?? {
      title: t("common.newConversation"),
      updated_at: new Date().toISOString(),
    };
    const markdown = formatConversationAsMarkdown(conv, messages(), {
      includeThinking: false,
      includeToolCalls: true,
    });
    await copyTextSafe(markdown);
    pushToast({
      title: isEn() ? "Copied conversation as Markdown" : "已复制对话为 Markdown",
      severity: "success",
    });
    return markdown;
  };

  const dispose = () => {
    disposed = true;
    if (typeof stopAiConfigEffect === "function") (stopAiConfigEffect as () => void)();
    streamOps.dispose();
    const runId = activeRunId();
    if (runId) unregisterActiveLocalRun(runId);
    setActiveConversationForUnread(null);
    threadOps.dispose();
    workspaceOps.dispose();
  };

  const hub = createAgentHubOps({
    conversations, activeConversationId, messages, bots, selectedEngineId,
    selectedModelId, reasoningEffort, permissionMode, serverApprovals,
    pendingPermissions, timelineMarkers, activeDraft, streaming,
    runningConversationIds, selectedModel, selectConversation, createNewThread,
    persistLocalMessages, setActiveDraft,
  });
  const comm = createCommHubStore({
    conversations, activeConversationId, pinnedConversationIds,
    selectConversation, createNewThread, onSwitchToChatMode: () => hub.setHubSubMode("chat"),
  });

  const selectGatewayModelWithHandoff = (model: GatewayModelItem) => {
    threadOps.selectGatewayModel(model);
    if (activeConversationId() && messages().length > 0) {
      void hub.switchExecutorMidSession({
        engine: "zeroclaw",
        provider_id: model.provider_id,
        model: model.id,
      });
    }
  };

  const selectEngineWithHandoff = (engineId: string) => {
    threadOps.selectEngine(engineId);
    if (activeConversationId() && messages().length > 0) {
      const isHarness = engineId.startsWith("harness:");
      void hub.switchExecutorMidSession({
        engine: isHarness ? engineId.slice("harness:".length) : "zeroclaw",
        project_root: isHarness ? repoRoot() || null : null,
      });
    }
  };

  const loadAll = async () => {
    void dataRefreshTick();
    await Promise.all([
      threadOps.loadThreads(),
      loadGatewayModels(),
      workspaceOps.loadLimitsAndFallback(),
      attachmentOps.loadWorkspaceMentions(),
      hub.loadHubOverview(),
    ]);
    if (repoRoot()) {
      await Promise.all([
        workspaceOps.loadWorktrees(),
        workspaceOps.auditWorktrees(),
        workspaceOps.loadDiff(),
      ]);
    }
  };

  const sidePaneBridge = createAgentSidePaneBridge({
    getActiveConversationId: () => activeConversationId(),
    openLocalFilePreview: attachmentOps.openFilePreview,
    openFdbAssetPreview: attachmentOps.openFdbAssetPreview,
    openWorktreeInTerminal: workspaceOps.openWorktreeInTerminal,
    sendCodeToTerminal: workspaceOps.sendCodeToTerminal,
    openBackgroundTask: workspaceOps.openBackgroundTask,
    openSubagentInspector: workspaceOps.openSubagentInspector,
    openDiagnosticsInspector: workspaceOps.openDiagnosticsInspector,
    openRuntimeInspector: workspaceOps.openRuntimeInspector,
  });

  return {
    hub,
    comm,
    conversations, activeConversationId, pinnedConversationIds,
    pinnedThreadIds: pinnedConversationIds, runningConversationIds,
    bots, selectedEngineId, harnesses, gatewayModels, selectedModelId,
    recentModelIds, reasoningEffort, permissionMode, memoryHubEnabled,
    queuedMessages, queuePaused, selectionReferences, contextUsedTokens,
    messages, timelineMarkers, turnCheckpoints, turnMetrics,
    pendingPermissions, pendingQuestions, serverApprovals, editingMessage,
    streamError, sseConnectionState, sseReconnectAttempt, streaming,
    activeRunId, effectiveRuntime, loadingRuntime, staleConfigEpoch,
    repoRoot, terminalCwd, pendingTerminalInsert, gitStatus,
    selectedDiffPath, selectedDiffKind, diffThreadId, worktrees,
    worktreeAudit, loadingWorktreeAudit, activeWorktreeThreadId,
    diffPatch, diffLayout, diffStats, fallbackProfiles, usageLimits,
    voiceDictationActive, voiceDictationTranscript, threadError,
    inspectorOpen, inspectorTab, openDynamicTabs, previewTarget,
    selectedBgTaskId, inspectedSubagent, loadingThreads, loadingOlderMessages,
    hasMoreMessages, loadingDiff, loadingWorktrees, compacting,
    pendingJumpMessage, attachments, workspaceMentions, previewAsset,
    previewLoading, previewError, activeDraft, streamStartedAt,
    invertedMessages, activeConversation, availableHarnesses,
    selectedModel, supportedEffortLevels, selectedEngineLabel,
    diffFiles, compactions, streamStage, activeToolName,
    loadAll, ...threadOps, ...workspaceOps, ...streamOps, ...attachmentOps,
    ...diffAndCompactionOps, ...sidePaneBridge,
    selectGatewayModel: selectGatewayModelWithHandoff,
    selectEngine: selectEngineWithHandoff,
    loadGatewayModels, selectConversation, jumpToConversationMessage,
    clearPendingJumpMessage, addSelectionReference,
    removeSelectionReference: removeSelectionReferenceById,
    clearSelectionReferences, createNewThread, sendPrompt: sendPromptWithMeta,
    cancelActiveRun, editMessageAndResend, regenerateLastReply, setActiveDraft,
    searchThreadsAndMessages, exportActiveConversationMarkdown, dispose,
  };
}
