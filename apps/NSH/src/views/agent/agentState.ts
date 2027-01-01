/**
 * Core Agent Workbench reactive store composing `agentThreadOps`, `agentStreamOps`,
 * and `agentWorkspaceOps` with workspace asset preview (`fdb://`), attachments,
 * compaction, thread search, Markdown export, drafts, AI settings sync, and diff accept/reject.
 */
import { type Accessor, batch, Clipboard, computed, effect, type Signal, signal } from "nsh";
import { FileDialog } from "nsh/desktop";
import {
  aiConfigRevision,
  defaultReasoningEffort,
  hydrateAiSettingsPrefs,
  preferredDefaultModelId,
} from "../../lib/aiSettingsPrefs";
import { apiClient, getApiOrigin } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  activeRouteParams,
  activeServerId,
  activeSpace,
  activeSpaceId,
  authToken,
  dataRefreshTick,
  inspectorOpen as globalInspectorOpen,
  navigate,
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
  AgentWorkbenchStore as BaseAgentWorkbenchStore,
  DiffFileEntry,
  DynamicInspectorTab,
  InspectorTab,
  PendingPermissionRequest,
  TimelineMarkerItem,
  TurnCheckpointEntry,
} from "./agentTypes";
import { createAgentWorkspaceOps } from "./agentWorkspaceOps";
import type { AskUserQuestionRequest } from "./AskUserQuestionCard";
import type {
  AssetPreviewTarget,
  PreviewAssetItem,
  PreviewTableColumn,
  PreviewTableRow,
} from "./AssetPreviewPane";
import {
  deriveAutoConversationTitle,
  extractFdbResourceRefs,
  type FdbResourceKind,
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
import { animateAgentLayout } from "./motionPresets";
import type { TurnDiagnosticMetric } from "./SessionDiagnosticsPane";
import type { StreamStage } from "./StreamStatusStrip";
import type { ThreadSearchHit } from "./ThreadSearchHitList";
import {
  dequeueFollowUp,
  getSupportedEffortLevels,
  type QueuedMessageItem,
  resolveDefaultGatewayModel,
  type StreamRecoveryErrorInfo,
  syncEffortForModel,
  type UnifiedToolStep,
} from "./zcodeChatModel";

export {
  appendCompactionRecord,
  appendMentionToken,
  applyEdgeEventToMessages,
  BUILTIN_ZEROCLAW_ENGINE_ID,
  BUILTIN_ZEROCLAW_ID,
  clearPersistedTranscript,
  clearThreadDraft,
  extractCompactionRecords,
  extractMentions,
  formatHarnessAgentName,
  isBuiltinZeroClawHarness,
  isCompactionMessage,
  LOCAL_TRANSCRIPT_PREFIX,
  MAX_PERSISTED_LOCAL_MESSAGES,
  MAX_PERSISTED_THREAD_DRAFTS,
  mergeConversationMessages,
  PINNED_THREADS_STORAGE_KEY,
  PREFERRED_ENGINE_STORAGE_KEY,
  prepareMessagesForRegenerate,
  readPersistedTranscript,
  readPinnedThreadIds,
  readPreferredEngine,
  readThreadDraft,
  resolveAgentEngineIconId,
  resolveDefaultEngineSelection,
  sortAvailableHarnesses,
  THREAD_DRAFTS_STORAGE_KEY,
  togglePinnedThreadId,
  truncateMessagesForEdit,
  writePersistedTranscript,
  writePinnedThreadIds,
  writePreferredEngine,
  writeThreadDraft,
};
export type {
  AppendCompactionInput,
  AppendCompactionResult,
  CompactionRecord,
  EditTruncateResult,
  RegeneratePrepareResult,
};
export type {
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

export interface AgentAttachmentItem {
  id: string;
  name: string;
  sizeBytes?: number;
  kind?: "image" | "pdf" | "code" | "file";
  uploading?: boolean;
  uri?: string;
  localPath?: string;
}

export interface AgentWorkbenchStore extends BaseAgentWorkbenchStore {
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
  addAttachmentFiles(files: { name?: string; size?: number; type?: string }[]): void;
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

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "heic", "bmp"]);
const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "java", "kt", "swift", "c", "cc",
  "cpp", "h", "hpp", "cs", "rb", "php", "sh", "zsh", "bash", "sql", "json", "yaml", "yml",
  "toml", "xml", "html", "css", "scss", "md", "txt", "csv",
]);

function extractFileExt(name: string): string {
  const clean = name.trim().toLowerCase();
  const idx = clean.lastIndexOf(".");
  return idx > 0 && idx < clean.length - 1 ? clean.slice(idx + 1) : "";
}

function inferAttachmentKind(name: string): AgentAttachmentItem["kind"] {
  const ext = extractFileExt(name);
  return ext === "pdf" ? "pdf" : IMAGE_EXTS.has(ext) ? "image" : CODE_EXTS.has(ext) ? "code" : "file";
}

function normalizeLocalAttachmentPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith("file://")) return trimmed;
  const stripped = trimmed.replace(/^file:\/\//i, "");
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

function makeSlug(raw: string, fallback: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-").replace(/^-+|-+$/g, "") || fallback;
}

function buildExcerptSnippet(content: string, queryLower: string): string {
  const compact = content.replace(/\s+/g, " ").trim();
  const idx = compact.toLowerCase().indexOf(queryLower);
  if (idx < 0) return compact.slice(0, 96);
  const start = Math.max(0, idx - 24);
  const end = Math.min(compact.length, idx + queryLower.length + 56);
  return `${start > 0 ? "…" : ""}${compact.slice(start, end)}${end < compact.length ? "…" : ""}`;
}

async function copyTextSafe(text: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") await Clipboard.writeText(text);
    else if (typeof Clipboard.write === "function") await Clipboard.write({ text });
  } catch {
    // ignore headless clipboard unavailability
  }
}

function buildCompactionSummary(regular: readonly ChatMessage[], isEn: boolean): string {
  const samples = regular
    .slice(-4)
    .map((m) => {
      const snippet = m.content.replace(/\s+/g, " ").trim().slice(0, 56);
      return snippet ? `${m.role === "user" ? (isEn ? "Q" : "问") : (isEn ? "A" : "答")}: ${snippet}` : "";
    })
    .filter(Boolean);
  return samples.length > 0
    ? samples.join(" · ")
    : isEn
      ? `Compacted ${regular.length} earlier messages.`
      : `已整理 ${regular.length} 条历史消息。`;
}

function encodeServerCompactionMessage(
  conversationId: string,
  entry: { id?: string; summary: string; compacted_count: number; created_at: string },
  idx: number,
): ChatMessage {
  const meta = JSON.stringify({
    afterMessageId: "",
    compactedCount: entry.compacted_count,
  });
  return {
    id: entry.id ? `compaction-${entry.id}` : `compaction-srv-${idx}`,
    conversation_id: conversationId,
    role: "system",
    content: `<!-- fdb:compaction ${meta} -->\n${entry.summary}`,
    created_at: entry.created_at || new Date().toISOString(),
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
  const loadingDiff = signal<boolean>(false);
  const loadingWorktrees = signal<boolean>(false);
  const attachments = signal<AgentAttachmentItem[]>([]);
  const workspaceMentions = signal<MentionCandidate[]>([]);
  const previewAsset = signal<PreviewAssetItem | null>(null);
  const previewLoading = signal<boolean>(false);
  const previewError = signal<string | null>(null);
  const activeDraft = signal<string>("");
  const streamStartedAt = signal<number | null>(null);

  let activeRunConversationId: string | null = null;
  let activeSpeechGeneration = 0;
  let pendingModelChangeLabel: string | null = null;
  let disposed = false;
  let previewSeq = 0;
  let lastPreviewRef: FdbResourceRef | null = null;
  const localTranscripts = new Map<string, ChatMessage[]>();
  const draftCache = new Map<string, string>();
  const isEn = () => resolvedLocale() === "en";
  const failToast = (title: string, err: unknown) =>
    pushToast({ title, description: errorMessage(err), severity: "danger" });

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
      if (!disposed) {
        void loadGatewayModels();
      }
    });
  });

  const loadWorkspaceMentions = async () => {
    const spaceId = activeSpaceId();
    if (!spaceId) {
      workspaceMentions.set([]);
      return;
    }
    const [wsRes, kbRes, tblRes] = await Promise.all([
      apiClient.listWorkspaceNodes(spaceId).catch(() => ({ nodes: [] })),
      apiClient.listKbTree(spaceId).catch(() => ({ nodes: [] })),
      apiClient.listTables(spaceId).catch(() => ({ tables: [] })),
    ]);
    const seenUri = new Set<string>();
    const out: MentionCandidate[] = [];
    const add = (
      kind: FdbResourceKind,
      id: string,
      title: string,
      uriHint?: string,
      subtitle?: string,
    ) => {
      const uri = (uriHint ? extractFdbResourceRefs(uriHint)[0]?.uri : undefined) ?? `fdb://${kind}/${id}`;
      if (!id || seenUri.has(uri)) return;
      seenUri.add(uri);
      out.push({
        id: uri,
        group: "workspace",
        slug: makeSlug(title, id),
        label: title.trim() || id,
        subtitle: subtitle ?? kind,
        resourceKind: kind,
        insertText: `${uri} `,
      });
    };
    for (const n of wsRes.nodes) {
      if (!n.archived_at && (n.node_kind === "page" || n.node_kind === "table" || n.node_kind === "file")) {
        add(n.node_kind as FdbResourceKind, n.id, n.title_cache, n.target_uri);
      }
    }
    for (const kb of kbRes.nodes) {
      if (kb.kind === "page" || kb.kind === "file") add(kb.kind, kb.id, kb.title);
    }
    for (const tbl of tblRes.tables) {
      add("table", tbl.id, tbl.name, undefined, tbl.description ?? "table");
    }
    workspaceMentions.set(out);
  };

  const setActiveDraft = (text: string) => {
    activeDraft.set(text);
    const convId = activeConversationId();
    if (!convId) return;
    if (text.trim()) draftCache.set(convId, text);
    else draftCache.delete(convId);
    void writeThreadDraft(convId, text);
  };

  const selectConversation = async (id: string) => {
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
  };

  const createNewThread = async (title?: string): Promise<ConversationItem | null> => {
    const created = await threadOps.createNewThread(title);
    if (created) activeDraft.set("");
    return created;
  };

  const attachLocalPath = async (rawPath: string, showToast = true): Promise<AgentAttachmentItem | null> => {
    const picked = normalizeLocalAttachmentPath(rawPath);
    if (!picked) return null;
    const filename = picked.split(/[/\\]/).pop()?.trim() || picked;
    const tempId = `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const optimistic: AgentAttachmentItem = {
      id: tempId, name: filename, kind: inferAttachmentKind(filename), uploading: true, localPath: picked,
    };
    attachments.update((list) => [...list, optimistic]);
    try {
      const node = await apiClient.uploadKbLocalFile(activeSpaceId(), picked, null, {
        serverId: activeServerId() || undefined, filename,
      });
      const resolved: AgentAttachmentItem = {
        id: node.id, name: node.title || filename, sizeBytes: node.size_bytes ?? undefined,
        kind: inferAttachmentKind(node.title || filename), uploading: false, uri: `fdb://file/${node.id}`, localPath: picked,
      };
      attachments.update((list) => list.map((item) => (item.id === tempId ? resolved : item)));
      if (showToast) {
        pushToast({ title: isEn() ? `Attached ${resolved.name}` : `已添加附件：${resolved.name}`, severity: "success" });
      }
      return resolved;
    } catch (err) {
      const fallback: AgentAttachmentItem = { ...optimistic, uploading: false };
      attachments.update((list) => list.map((item) => (item.id === tempId ? fallback : item)));
      if (showToast) {
        pushToast({
          title: isEn() ? `Attached locally (${filename})` : `已附加本地文件引用（${filename}）`,
          description: errorMessage(err),
          severity: "warning",
        });
      }
      return fallback;
    }
  };

  const pickAndAttachLocalFile = async (): Promise<AgentAttachmentItem | null> => {
    let picked: string | null = null;
    try {
      picked = await FileDialog.openFile();
    } catch (err) {
      failToast(isEn() ? "Unable to open file picker" : "无法打开文件选择器", err);
      return null;
    }
    if (!picked) return null;
    return attachLocalPath(picked, true);
  };

  const addAttachmentPaths = async (paths: string[]) => {
    const cleanPaths = paths.map((p) => p.trim()).filter(Boolean);
    if (cleanPaths.length === 0) return;
    await Promise.all(cleanPaths.map((p) => attachLocalPath(p, cleanPaths.length === 1)));
  };

  const addAttachmentFiles = (files: { name?: string; size?: number; type?: string }[]) => {
    if (files.length === 0) return;
    const nextItems: AgentAttachmentItem[] = files.map((f, idx) => {
      const name = (f.name || "").trim() || `attachment-${Date.now()}-${idx}`;
      return {
        id: `att-file-${Date.now()}-${idx}`,
        name,
        sizeBytes: typeof f.size === "number" && Number.isFinite(f.size) ? f.size : undefined,
        kind: inferAttachmentKind(name),
        uploading: false,
      };
    });
    attachments.update((list) => [...list, ...nextItems]);
  };

  const removeAttachment = (id: string) =>
    attachments.update((list) => list.filter((item) => item.id !== id));
  const clearAttachments = () => attachments.set([]);

  const sendPromptWithMeta = async (promptText: string) => {
    const trimmed = promptText.trim();
    const pendingAttachments = attachments();
    if (!trimmed && pendingAttachments.length === 0) return;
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
    const attachmentSuffix =
      pendingAttachments.length > 0
        ? `${trimmed ? "\n\n" : ""}${pendingAttachments
            .map((a) => `[Attachment: ${a.name} (${a.uri ?? a.localPath ?? a.id})]`)
            .join("\n")}`
        : "";
    batch(() => {
      if (pendingAttachments.length > 0) attachments.set([]);
      activeDraft.set("");
      streamStartedAt.set(Date.now());
    });
    try {
      await streamOps.sendPrompt(`${trimmed}${attachmentSuffix}`);
    } finally {
      if (!streaming()) streamStartedAt.set(null);
    }
  };

  const cancelActiveRun = async () => {
    try {
      await streamOps.cancelActiveRun();
    } finally {
      streamStartedAt.set(null);
    }
  };

  const editMessageAndResend = async (messageId: string, nextContent: string) => {
    const res = truncateMessagesForEdit(messages(), messageId, nextContent);
    if (!res.found || !res.editedMessage) return;
    if (streaming()) await streamOps.cancelActiveRun();
    messages.set(res.prefixMessages);
    if (activeConversationId()) persistLocalMessages(activeConversationId(), res.prefixMessages);
    await sendPromptWithMeta(res.editedMessage.content);
  };

  const regenerateLastReply = async (assistantMessageId?: string) => {
    const res = prepareMessagesForRegenerate(messages(), assistantMessageId);
    if (!res.ok || !res.prompt) return;
    if (streaming()) await streamOps.cancelActiveRun();
    messages.set(res.prefixMessages);
    if (activeConversationId()) persistLocalMessages(activeConversationId(), res.prefixMessages);
    await sendPromptWithMeta(res.prompt);
  };

  const compactActiveConversation = async (): Promise<CompactionRecord | null> => {
    const convId = activeConversationId();
    const regular = messages().filter((m) => !isCompactionMessage(m));
    if (!convId || regular.length === 0) return null;
    const next = appendCompactionRecord(messages(), {
      conversationId: convId,
      summary: buildCompactionSummary(regular, isEn()),
      compactedCount: regular.length,
    });
    messages.set(next.messages);
    persistLocalMessages(convId, next.messages);
    pushToast({
      title: isEn() ? `Compacted ${regular.length} messages` : `已压缩 ${regular.length} 条历史消息`,
      severity: "neutral",
    });
    return next.record;
  };

  const openFilePreview = (relPath: string, line?: number | null, endLine?: number | null) => {
    batch(() => {
      previewAsset.set(null);
      previewLoading.set(false);
      previewError.set(null);
    });
    workspaceOps.openFilePreview(relPath, line, endLine);
  };

  const openFdbAssetPreview = async (ref: FdbResourceRef) => {
    lastPreviewRef = ref;
    const seq = ++previewSeq;
    animateAgentLayout(180);
    batch(() => {
      previewTarget.set(null);
      openDynamicTabs.update((tabs) => (tabs.includes("preview") ? tabs : [...tabs, "preview"]));
      inspectorOpen.set(true);
      inspectorTab.set("preview");
      previewLoading.set(true);
      previewError.set(null);
    });
    try {
      let item: PreviewAssetItem;
      if (ref.kind === "page") {
        const node = await apiClient.getKbNode(ref.id);
        item = {
          uri: ref.uri,
          kind: "page",
          id: node.id,
          title: node.title || ref.id,
          content: node.content_markdown ?? node.excerpt ?? "",
          updatedAt: node.updated_at,
        };
      } else if (ref.kind === "table") {
        const [table, recs] = await Promise.all([
          apiClient.getTable(ref.id),
          apiClient.listTableRecords(ref.id, { limit: 50 }),
        ]);
        const columns: PreviewTableColumn[] = table.fields.map((f) => ({
          key: f.key,
          label: f.name || f.key,
          align: f.type === "number" ? "right" : "left",
        }));
        const rows: PreviewTableRow[] = recs.records.map((r) => {
          const row: PreviewTableRow = {};
          for (const [k, v] of Object.entries(r.cells ?? {})) {
            row[k] = Array.isArray(v) ? v.join(", ") : v;
          }
          return row;
        });
        item = {
          uri: ref.uri,
          kind: "table",
          id: table.id,
          title: table.name || ref.id,
          subtitle: table.description,
          columns,
          rows,
          totalRows: recs.total,
          updatedAt: table.updated_at,
        };
      } else {
        const node = await apiClient.getKbNode(ref.id);
        const ext = extractFileExt(node.title || "");
        const isCode = CODE_EXTS.has(ext) || Boolean(node.mime_type?.startsWith("text/"));
        const content = isCode
          ? await apiClient.fetchKbFileText(ref.id).catch(() => node.content_markdown ?? node.excerpt ?? "")
          : node.content_markdown ?? node.excerpt ?? "";
        item = {
          uri: ref.uri,
          kind: isCode ? "code" : "file",
          id: node.id,
          title: node.title || ref.id,
          subtitle: node.mime_type ?? null,
          content,
          language: ext || null,
          sizeBytes: node.size_bytes ?? null,
          updatedAt: node.updated_at,
        };
      }
      if (seq === previewSeq) {
        batch(() => {
          previewAsset.set(item);
          previewLoading.set(false);
          previewError.set(null);
        });
      }
    } catch (err) {
      if (seq !== previewSeq) return;
      batch(() => {
        previewLoading.set(false);
        previewError.set(errorMessage(err));
      });
      failToast(isEn() ? "Failed to load asset preview" : "加载资产预览失败", err);
    }
  };

  const refreshAssetPreview = async () => {
    if (lastPreviewRef) await openFdbAssetPreview(lastPreviewRef);
  };

  const openPreviewInWorkspace = () => {
    const asset = previewAsset();
    if (!asset) return;
    if (asset.kind === "page") navigate("pages", { pageId: asset.id });
    else if (asset.kind === "table") navigate("tables", { tableId: asset.id });
    else navigate("files", { fileId: asset.id });
  };

  const searchThreadsAndMessages = async (query: string): Promise<ThreadSearchHit[]> => {
    const q = query.trim();
    if (!q) return [];
    const lower = q.toLowerCase();
    const convById = new Map(conversations().map((c) => [c.id, c]));
    const hits: ThreadSearchHit[] = [];
    const seen = new Set<string>();
    const seenSnippets = new Set<string>();
    const markSnippet = (convId: string, snippet?: string) => {
      const norm = snippet?.replace(/\s+/g, " ").trim().toLowerCase();
      if (norm) seenSnippets.add(`${convId}:${norm}`);
    };
    for (const c of conversations()) {
      if (c.title.toLowerCase().includes(lower)) {
        const key = `title:${c.id}`;
        seen.add(key);
        hits.push({
          id: key,
          conversationId: c.id,
          conversationTitle: c.title,
          matchedIn: "title",
          updatedAt: c.updated_at,
        });
      }
    }
    const scan = (convId: string, list: readonly ChatMessage[]) => {
      const conv = convById.get(convId);
      for (const m of list) {
        if (isCompactionMessage(m) || !m.content.toLowerCase().includes(lower)) continue;
        const key = `msg:${convId}:${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const snippet = buildExcerptSnippet(m.content, lower);
        markSnippet(convId, snippet);
        hits.push({
          id: key,
          conversationId: convId,
          conversationTitle: conv?.title ?? convId,
          snippet,
          matchedIn: "message",
          updatedAt: m.created_at || conv?.updated_at,
        });
      }
    };
    const activeId = activeConversationId();
    if (activeId) scan(activeId, messages());
    for (const [convId, list] of localTranscripts.entries()) {
      if (convId !== activeId) scan(convId, list);
    }
    const [chatMsgRes, remote] = await Promise.all([
      apiClient
        .searchChatMessages({ space_id: activeSpaceId(), q, limit: 20 })
        .catch(() => ({ hits: [], total: 0 })),
      apiClient.search(q, activeSpaceId()).catch(() => ({ items: [] })),
    ]);
    for (const item of chatMsgRes.hits ?? []) {
      const key = `msg:${item.conversation_id}:${item.message_id}`;
      const normSnippet = item.snippet?.replace(/\s+/g, " ").trim().toLowerCase();
      if (
        !item.conversation_id ||
        seen.has(key) ||
        (normSnippet && seenSnippets.has(`${item.conversation_id}:${normSnippet}`))
      ) {
        continue;
      }
      seen.add(key);
      markSnippet(item.conversation_id, item.snippet);
      hits.push({
        id: key,
        conversationId: item.conversation_id,
        conversationTitle:
          item.conversation_title || convById.get(item.conversation_id)?.title || item.conversation_id,
        snippet: item.snippet,
        matchedIn: "message",
        updatedAt: item.created_at || convById.get(item.conversation_id)?.updated_at,
      });
    }
    for (const item of remote.items) {
      if (item.kind !== "conversation") continue;
      const convId = item.params?.conversationId ?? item.id;
      const key = `remote:${convId}`;
      const normSnippet = item.subtitle?.replace(/\s+/g, " ").trim().toLowerCase();
      if (
        !convId ||
        seen.has(`title:${convId}`) ||
        seen.has(key) ||
        (normSnippet && seenSnippets.has(`${convId}:${normSnippet}`))
      ) {
        continue;
      }
      seen.add(key);
      markSnippet(convId, item.subtitle);
      hits.push({
        id: key,
        conversationId: convId,
        conversationTitle: item.title || convById.get(convId)?.title || convId,
        snippet: item.subtitle,
        matchedIn: item.subtitle ? "message" : "title",
        updatedAt: convById.get(convId)?.updated_at,
      });
    }
    return hits;
  };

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

  const emitVoiceTranscript = (text: string) => {
    workspaceOps.handleVoiceDispatchedEvent(text);
  };

  const toggleVoiceDictation = async () => {
    // Decoupled from `edge-audio` meeting recording: uses native `speechDictation*` exclusively
    // so dictation never writes `.wav` files into the meeting spool or toggles `activeRecording`.
    if (voiceDictationActive()) {
      try {
        const stopped = await nativeBridge.speechDictationStop();
        const finalText = typeof stopped?.transcript === "string" ? stopped.transcript.trim() : "";
        if (finalText) {
          emitVoiceTranscript(finalText);
        }
      } catch {
        await nativeBridge.speechDictationCancel().catch(() => undefined);
      } finally {
        activeSpeechGeneration += 1;
        voiceDictationActive.set(false);
      }
      return;
    }

    let nativeSpeechReady = false;
    try {
      const speechStatus = await nativeBridge.speechDictationStatus();
      nativeSpeechReady = Boolean(speechStatus?.available);
    } catch {
      nativeSpeechReady = false;
    }

    if (!nativeSpeechReady) {
      pushToast({
        title: t("agent.voiceStartA11y"),
        description: t("agent.voice.unavailable"),
        severity: "warning",
      });
      return;
    }

    try {
      const started = await nativeBridge.speechDictationStart();
      activeSpeechGeneration = started.generation || activeSpeechGeneration + 1;
      voiceDictationActive.set(true);
    } catch (err) {
      voiceDictationActive.set(false);
      failToast(t("agent.err.micFailed"), err);
    }
  };
  const acceptCurrentDiff = async () => {
    await workspaceOps.loadDiff();
    pushToast({
      title: isEn() ? "Workspace changes accepted" : "已采纳当前工作区变更",
      severity: "success",
    });
  };

  const rejectCurrentDiff = async () => {
    const wtId = diffThreadId();
    if (wtId) {
      await workspaceOps.cleanupWorktree(wtId, true);
      await workspaceOps.loadDiff(null, null);
      pushToast({
        title: isEn() ? "Worktree changes discarded" : "已清理该 Worktree 变更",
        severity: "neutral",
      });
      return;
    }
    await workspaceOps.loadDiff();
    pushToast({
      title: isEn()
        ? "Refreshed diff — revert main workspace in Terminal"
        : "已刷新差异，主工作区回退请在终端执行 git restore",
      severity: "warning",
    });
  };

  const handleEdgeEvent = (ev: EdgeEventEnvelope) => {
    if (ev.event_type === "speech_dictation_partial" || ev.event_type === "speech_dictation_final") {
      const evGen = typeof ev.payload?.generation === "number" ? ev.payload.generation : -1;
      if (!voiceDictationActive() || (activeSpeechGeneration > 0 && evGen !== activeSpeechGeneration)) {
        return;
      }
      const text = String(ev.payload?.text ?? "").trim();
      if (text && ev.event_type === "speech_dictation_final") {
        emitVoiceTranscript(text);
      }
      return;
    }
    if (ev.event_type === "speech_dictation_stopped" || ev.event_type === "speech_dictation_error") {
      const evGen = typeof ev.payload?.generation === "number" ? ev.payload.generation : -1;
      if (activeSpeechGeneration > 0 && evGen >= 0 && evGen !== activeSpeechGeneration) {
        return;
      }
      voiceDictationActive.set(false);
      if (ev.event_type === "speech_dictation_error") {
        const msg = String(ev.payload?.message ?? t("agent.voice.unavailable"));
        pushToast({ title: t("agent.voiceStartA11y"), description: msg, severity: "warning" });
      }
      return;
    }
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
        streamStartedAt.set(null);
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
    disposed = true;
    if (typeof stopAiConfigEffect === "function") {
      (stopAiConfigEffect as () => void)();
    }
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
      loadGatewayModels(),
      workspaceOps.loadLimitsAndFallback(),
      loadWorkspaceMentions(),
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
    pinnedThreadIds: pinnedConversationIds,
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
    attachments,
    workspaceMentions,
    previewAsset,
    previewLoading,
    previewError,
    activeDraft,
    streamStartedAt,
    invertedMessages,
    activeConversation,
    availableHarnesses,
    selectedModel,
    supportedEffortLevels,
    selectedEngineLabel,
    diffFiles,
    compactions,
    streamStage,
    activeToolName,
    loadAll,
    ...threadOps,
    ...workspaceOps,
    ...streamOps,
    toggleVoiceDictation,
    loadGatewayModels,
    loadWorkspaceMentions,
    selectConversation,
    createNewThread,
    sendPrompt: sendPromptWithMeta,
    cancelActiveRun,
    openFilePreview,
    pickAndAttachLocalFile,
    addAttachmentPaths,
    addAttachmentFiles,
    removeAttachment,
    clearAttachments,
    openFdbAssetPreview,
    refreshAssetPreview,
    openPreviewInWorkspace,
    editMessageAndResend,
    regenerateLastReply,
    compactActiveConversation,
    setActiveDraft,
    searchThreadsAndMessages,
    exportActiveConversationMarkdown,
    acceptCurrentDiff,
    rejectCurrentDiff,
    handleEdgeEvent,
    dispose,
  };
}
