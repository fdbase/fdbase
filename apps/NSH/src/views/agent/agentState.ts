/**
 * Core Agent Workbench reactive store composing `agentThreadOps`, `agentStreamOps`,
 * and `agentWorkspaceOps` cleanly under 420 lines.
 */
import { batch, computed, signal } from "nsh";
import { getApiOrigin } from "../../lib/api";
import { t } from "../../lib/i18n";
import {
  activeRouteParams,
  activeSpace,
  activeSpaceId,
  authToken,
  dataRefreshTick,
  inspectorOpen as globalInspectorOpen,
  pushToast,
  recordConversationActivity,
  setActiveConversationForUnread,
  unregisterActiveLocalRun,
} from "../../lib/store";
import type {
  ApprovalItem,
  BotItem,
  ChatMessage,
  ConversationItem,
  EdgeEventEnvelope,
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
import { createAgentStreamOps } from "./agentStreamOps";
import { createAgentThreadOps } from "./agentThreadOps";
import type {
  AgentWorkbenchStore,
  DiffFileEntry,
  DynamicInspectorTab,
  InspectorTab,
  PendingPermissionRequest,
  TimelineMarkerItem,
  TurnCheckpointEntry,
} from "./agentTypes";
import { createAgentWorkspaceOps } from "./agentWorkspaceOps";
import type { AskUserQuestionRequest } from "./AskUserQuestionCard";
import type { AssetPreviewTarget } from "./AssetPreviewPane";
import type { TurnDiagnosticMetric } from "./SessionDiagnosticsPane";
import {
  dequeueFollowUp,
  getSupportedEffortLevels,
  type QueuedMessageItem,
  type StreamRecoveryErrorInfo,
  type UnifiedToolStep,
} from "./zcodeChatModel";

export {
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
};
export type {
  AgentWorkbenchStore,
  DiffFileEntry,
  DynamicInspectorTab,
  EdgeEventApplyResult,
  FallbackNotice,
  FixedInspectorTab,
  InspectorTab,
  PendingPermissionRequest,
  PermissionDecision,
  SavedScrollPosition,
  TimelineMarkerItem,
  TurnCheckpointEntry,
} from "./agentTypes";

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
  const reasoningEffort = signal<ReasoningEffortLevel>("medium");
  const permissionMode = signal<ExecutionPermissionMode>("guarded");
  const memoryHubEnabled = signal<boolean>(true);
  const queuedMessages = signal<QueuedMessageItem[]>([]);
  const queuePaused = signal<boolean>(false);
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
  const sseConnectionState = signal<"connected" | "reconnecting" | "offline">("connected");
  const sseReconnectAttempt = signal<number>(0);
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
  const diffThreadId = signal<string | null>(null);
  const worktrees = signal<WorktreeInfo[]>([]);
  const worktreeAudit = signal<WorktreeAuditReport | null>(null);
  const loadingWorktreeAudit = signal<boolean>(false);
  const activeWorktreeThreadId = signal<string | null>(null);
  const diffPatch = signal<string>("");
  const diffLayout = signal<"split" | "unified">("split");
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
  const loadingDiff = signal<boolean>(false);
  const loadingWorktrees = signal<boolean>(false);

  let activeRunConversationId: string | null = null;
  let pendingModelChangeLabel: string | null = null;
  const localTranscripts = new Map<string, ChatMessage[]>();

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
      if (matched) return formatHarnessAgentName(matched);
      return agentId.toLowerCase() === BUILTIN_ZEROCLAW_ID ? "FDBase 内置" : agentId;
    }
    return bots().find((b) => b.id === id)?.name ?? t("agent.spaceModel");
  });

  const diffFiles = computed<DiffFileEntry[]>(() => {
    const st = gitStatus();
    if (!st || !st.isGitRepo) return [];
    const seen = new Set<string>();
    const out: DiffFileEntry[] = [];
    const unwrap = (item: unknown): { path: string; status?: string } | null => {
      if (typeof item === "string" && item.trim()) return { path: item };
      if (item && typeof item === "object" && "path" in item) {
        const rec = item as { path?: unknown; status?: unknown };
        if (typeof rec.path === "string" && rec.path.trim()) {
          return { path: rec.path, status: typeof rec.status === "string" ? rec.status : undefined };
        }
      }
      return null;
    };
    for (const [list, kind, def] of [
      [(st.staged ?? []) as unknown[], "staged", "S"],
      [(st.unstaged ?? []) as unknown[], "modified", "M"],
      [(st.untracked ?? []) as unknown[], "untracked", "U"],
    ] as const) {
      for (const raw of list) {
        const entry = unwrap(raw);
        if (entry && !seen.has(entry.path)) {
          seen.add(entry.path);
          out.push({ path: entry.path, kind, status: entry.status ?? def });
        }
      }
    }
    return out;
  });

  const buildMemoryHubBridge = () => {
    if (!memoryHubEnabled()) return null;
    const space = activeSpace();
    const spaceId = space?.id ?? activeSpaceId();
    if (!spaceId) return null;
    const enabled = space?.enabled_plugins ?? [];
    if (enabled.length > 0 && !enabled.includes("core.memory") && !enabled.includes("core.kb")) {
      return null;
    }
    return {
      endpointUrl: `${getApiOrigin()}/api/v1/mcp/memory`,
      bearerToken: authToken() ?? undefined,
      spaceId,
    };
  };

  let streamOpsRef: ReturnType<typeof createAgentStreamOps> | null = null;

  const drainNextQueuedMessage = () => {
    if (streaming() || queuePaused()) return;
    const { next, rest } = dequeueFollowUp(queuedMessages());
    if (!next) return;
    queuedMessages.set(rest);
    queueMicrotask(() => {
      void streamOpsRef?.sendPrompt(next.text);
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
    supportedEffortLevels,
    localTranscripts,
    flushAndDisposeCoalescer: () => streamOpsRef?.flushAndDisposeCoalescer(),
    drainNextQueuedMessage,
    onModelSwitched: (label) => {
      pendingModelChangeLabel = label;
    },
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
    createNewThread: threadOps.createNewThread,
    selectGatewayModel: threadOps.selectGatewayModel,
    markConvRunning,
    persistLocalMessages,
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

  const handleEdgeEvent = (ev: EdgeEventEnvelope) => {
    if (ev.event_type === "voice_dictation_transcript" || ev.event_type === "asr_transcript") {
      const raw = String(ev.payload?.transcript ?? ev.payload?.text ?? "").trim();
      if (raw) void workspaceOps.dispatchVoiceDictation(raw);
      return;
    }
    if (ev.event_type === "voice_dictation_dispatched") {
      workspaceOps.handleVoiceDispatchedEvent(
        String(ev.payload?.prompt ?? ev.payload?.transcript ?? "").trim(),
      );
      return;
    }

    const payloadConvId =
      typeof ev.payload?.conversationId === "string" && ev.payload.conversationId.trim()
        ? ev.payload.conversationId.trim()
        : "";
    const targetConvId = payloadConvId || activeRunConversationId || activeConversationId();
    const isActiveConv = !targetConvId || targetConvId === activeConversationId();
    const baseMessages = isActiveConv ? messages() : (localTranscripts.get(targetConvId) ?? []);
    const applied = applyEdgeEventToMessages(baseMessages, pendingPermissions(), ev, targetConvId);

    batch(() => {
      if (applied.runtimeSnapshot) effectiveRuntime.set(applied.runtimeSnapshot);
      if (applied.configChangedEpoch !== undefined) {
        const curEpoch = effectiveRuntime()?.configEpoch ?? 0;
        if (activeRunId() && applied.configChangedEpoch > curEpoch) {
          staleConfigEpoch.set(applied.configChangedEpoch);
        }
      }
      if (applied.questionRequest) {
        pendingQuestions.update((prev) =>
          prev.some((q) => q.requestId === applied.questionRequest!.requestId)
            ? prev
            : [...prev, applied.questionRequest!],
        );
      }
      if (applied.messages !== baseMessages) {
        if (isActiveConv) messages.set(applied.messages);
        if (targetConvId) persistLocalMessages(targetConvId, applied.messages);
      }
      if (applied.permissions !== pendingPermissions()) pendingPermissions.set(applied.permissions);
      if (applied.diffPatch) diffPatch.set(applied.diffPatch);
      if (applied.streamError) streamError.set(applied.streamError);
      if (applied.finished) {
        const doneRunId = activeRunId();
        if (doneRunId) unregisterActiveLocalRun(doneRunId);
        streaming.set(false);
        activeRunId.set(null);
        activeRunConversationId = null;
        if (targetConvId) markConvRunning(targetConvId, false);
      }
    });

    if (applied.finished) {
      if (targetConvId) {
        recordConversationActivity({
          conversationId: targetConvId,
          title: activeConversation()?.title,
          severity: applied.streamError ? "failed" : "unread",
        });
      }
      drainNextQueuedMessage();
    }

    if (applied.fallbackNotice) {
      pushToast({
        title: t("agent.fallback.switched", {
          from: applied.fallbackNotice.fromEngine || "primary",
          to: applied.fallbackNotice.toEngine || "fallback",
        }),
        description: applied.fallbackNotice.reason || undefined,
        severity: "warning",
      });
      void workspaceOps.loadLimitsAndFallback();
    } else if (applied.usageUpdated) {
      void workspaceOps.loadLimitsAndFallback();
    }
  };

  const dispose = () => {
    streamOps.dispose();
    const runId = activeRunId();
    if (runId) unregisterActiveLocalRun(runId);
    setActiveConversationForUnread(null);
    threadOps.dispose();
    workspaceOps.dispose();
  };

  const loadAll = async () => {
    void dataRefreshTick();
    await Promise.all([
      threadOps.loadThreads(),
      threadOps.loadGatewayModels(),
      workspaceOps.loadLimitsAndFallback(),
    ]);
    if (repoRoot()) {
      await Promise.all([
        workspaceOps.loadWorktrees(),
        workspaceOps.auditWorktrees(),
        workspaceOps.loadDiff(),
      ]);
    }
  };

  return {
    conversations,
    activeConversationId,
    pinnedConversationIds,
    runningConversationIds,
    bots,
    selectedEngineId,
    harnesses,
    gatewayModels,
    selectedModelId,
    recentModelIds,
    reasoningEffort,
    permissionMode,
    memoryHubEnabled,
    queuedMessages,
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
    sseConnectionState,
    sseReconnectAttempt,
    streaming,
    activeRunId,
    effectiveRuntime,
    loadingRuntime,
    staleConfigEpoch,
    repoRoot,
    terminalCwd,
    pendingTerminalInsert,
    gitStatus,
    selectedDiffPath,
    diffThreadId,
    worktrees,
    worktreeAudit,
    loadingWorktreeAudit,
    activeWorktreeThreadId,
    diffPatch,
    diffLayout,
    diffStats,
    fallbackProfiles,
    usageLimits,
    voiceDictationActive,
    voiceDictationTranscript,
    threadError,
    inspectorOpen,
    inspectorTab,
    openDynamicTabs,
    previewTarget,
    selectedBgTaskId,
    inspectedSubagent,
    loadingThreads,
    loadingDiff,
    loadingWorktrees,
    invertedMessages,
    activeConversation,
    availableHarnesses,
    selectedModel,
    supportedEffortLevels,
    selectedEngineLabel,
    diffFiles,
    loadAll,
    ...threadOps,
    ...workspaceOps,
    ...streamOps,
    handleEdgeEvent,
    dispose,
  };
}
