/**
 * Reactive state, real server + zero-IPC harness/Git/worktree/PTY controllers,
 * Scroll-Aware adaptive delta batching (ZC-02), unified HITL/AskUserQuestion/Queue/Attachments
 * (ZC-05, ZC-06, ZC-07, ZC-25), runningConversationIds + Space-scoped persistence + 20-thread
 * scroll LRU (ZC-08, ZC-17), MemoryHub MCP auto-bridge + Permission/Plan modes + Space model
 * self-heal + EffectiveRuntime/reconnect (ZC-11, ZC-12, ZC-15, ZC-16, ZC-32),
 * Turn checkpoints + structured StreamRecovery + SessionDiagnostics + OS notifications
 * (ZC-18, ZC-27, ZC-29, ZC-33) for the FDBase NSH Agent Workbench.
 */
import { type Accessor, batch, Clipboard, computed, effect, type Signal, signal, Storage } from "nsh";
import { FileDialog } from "nsh/desktop";
import {
  aiConfigRevision,
  defaultReasoningEffort,
  hydrateAiSettingsPrefs,
  preferredDefaultModelId,
} from "../../lib/aiSettingsPrefs";
import { apiClient, ApiError, getApiOrigin } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import {
  type MemoryHubMcpBridgeConfig,
  nativeBridge,
  type OwnMemoryMode,
} from "../../lib/native";
import {
  activeRecording,
  activeRouteParams,
  activeServerId,
  activeSpace,
  activeSpaceId,
  dataRefreshTick,
  emitDesktopNotificationEvent,
  inspectorOpen as globalInspectorOpen,
  navigate,
  pushNotification,
  pushToast,
  setActiveRunCount,
  toastUndo,
} from "../../lib/store";
import type {
  ApprovalItem,
  BotItem,
  ChatMessage,
  ChatMessageAttachment,
  ConversationItem,
  EdgeEventEnvelope,
  FallbackProfile,
  GatewayModelItem,
  GitStatusInfo,
  HarnessAgentInfo,
  ReasoningEffortLevel,
  SkillSummary,
  UsageLimitInfo,
  WorktreeInfo,
} from "../../lib/types";
import type { AskUserQuestionAnswers } from "./AskUserQuestionCard";
import type { PreviewAssetItem, PreviewTableColumn, PreviewTableRow } from "./AssetPreviewPane";
import {
  buildLocalFileMentionCandidates,
  deriveAutoConversationTitle,
  extractFdbResourceRefs,
  type FdbResourceKind,
  type FdbResourceRef,
  formatConversationAsMarkdown,
  isDefaultConversationTitle,
  type MentionCandidate,
} from "./chatWorkspaceRefs";
import {
  appendAttachmentsWithCap,
  type ComposerAttachmentItem,
  evaluateComposerSendReadiness,
  markAttachmentRetrying,
  MAX_COMPOSER_ATTACHMENTS,
  resolveAttachmentStatus,
} from "./composerAttachments";
import {
  clearComposerDraft,
  hydrateComposerDraftStore,
  readPinnedModelIds,
  readSpaceModelPref,
  resolveSelfHealedSpaceModel,
  setComposerDraft,
  togglePinnedModelId,
  writePinnedModelIds,
  writeSpaceModelPref,
} from "./composerDraftStore";
import {
  promoteQueuedMessage,
  type QueuePauseReason,
  reorderQueuedMessage,
  updateQueuedMessageText,
} from "./ComposerQueuePanel";
import {
  appendCompactionRecord,
  appendTimelineMarker,
  applyCoalescedDeltaToMessages,
  applyEdgeEventToMessages,
  clearPersistedTranscript,
  type CompactionRecord,
  extractCompactionRecords,
  isCoalesceableEdgeDelta,
  isCompactionMessage,
  isTimelineMarkerMessage,
  mergeConversationMessages,
  parseTimelineMarkerMessage,
  type PendingAskUserQuestionRequest,
  type PendingPermissionRequest,
  type PermissionDecision,
  prepareMessagesForRegenerate,
  readPersistedTranscript,
  truncateMessagesForEdit,
  writePersistedTranscript,
} from "./edgeEventReducer";
import type { EffectiveRuntimeSnapshot } from "./EffectiveRuntimePane";
import {
  BUILTIN_ZEROCLAW_ID,
  clearThreadDraft,
  extractMentions,
  formatHarnessAgentName,
  isBuiltinZeroClawHarness,
  readPinnedThreadIds,
  readPreferredEngine,
  readThreadDraft,
  resolveDefaultEngineSelection,
  sortAvailableHarnesses,
  togglePinnedThreadId,
  writePinnedThreadIds,
  writePreferredEngine,
  writeThreadDraft,
} from "./engineSelection";
import type { ExecutionPermissionMode } from "./ModeSwitchPopover";
import { animateAgentLayout } from "./motionPresets";
import { computeTurnCacheHitRate, type TurnDiagnosticEntry } from "./SessionDiagnosticsPane";
import { classifyStreamError, type StreamErrorInfo } from "./StreamRecoveryBanner";
import type { StreamStage } from "./StreamStatusStrip";
import type { ThreadSearchHit } from "./ThreadSearchHitList";
import type { TimelineMarkerData } from "./TimelineMarkerDivider";
import {
  classifyRewindPreflight,
  type RewindPreflightResult,
  type TurnChangedFile,
} from "./TurnFileSummaryCard";
import {
  createDeltaCoalescer,
  cycleNextEffort,
  DEFAULT_FOLLOWING_COALESCE_MS,
  type DeltaCoalescer,
  dequeueFollowUp,
  enqueueFollowUp,
  getSupportedEffortLevels,
  type QueuedMessageItem,
  removeQueuedFollowUp,
  resolveDefaultGatewayModel,
  SCROLLED_UP_COALESCE_MS,
  syncEffortForModel,
} from "./zcodeChatModel";

export * from "./edgeEventReducer";
export * from "./engineSelection";

export type InspectorTab =
  | "preview"
  | "diff"
  | "terminal"
  | "worktrees"
  | "subagent"
  | "runtime"
  | "diagnostics"
  | "background";

export interface DiffFileEntry {
  path: string;
  kind: "staged" | "modified" | "untracked";
  status?: string;
}

export interface AgentAttachmentItem extends ComposerAttachmentItem {
  id: string;
  name: string;
  sizeBytes?: number;
  kind?: "image" | "pdf" | "code" | "text" | "file";
  uploading?: boolean;
  uri?: string;
  localPath?: string;
}

export interface SavedConversationScrollPosition {
  index: number;
  offset: number;
  atBottom: boolean;
  updatedAt: number;
}

interface SpacePanePersistenceEntry {
  lastConversationId?: string;
  inspectorOpen?: boolean;
  inspectorTab?: InspectorTab;
  updatedAt: number;
}

const SPACE_PANE_STATE_STORAGE_KEY = "fdbase.agent.spacePaneState.v1";
const MAX_SAVED_SCROLL_POSITIONS = 20;

export interface AgentWorkbenchStore {
  conversations: Signal<ConversationItem[]>;
  activeConversationId: Signal<string>;
  bots: Signal<BotItem[]>;
  selectedEngineId: Signal<string>;
  harnesses: Signal<HarnessAgentInfo[]>;
  gatewayModels: Signal<GatewayModelItem[]>;
  selectedModelId: Signal<string | null>;
  recentModelIds: Signal<string[]>;
  pinnedModelIds: Signal<string[]>;
  reasoningEffort: Signal<ReasoningEffortLevel>;
  queuedMessages: Signal<QueuedMessageItem[]>;
  queuePaused: Signal<boolean>;
  queuePauseReason: Signal<QueuePauseReason | null>;
  queuePromptClearConfirm: Signal<boolean>;
  contextUsedTokens: Signal<number>;
  contextInputTokens: Signal<number>;
  contextOutputTokens: Signal<number>;
  contextCacheReadTokens: Signal<number>;
  contextCacheHitRatePct: Accessor<number | null>;
  messages: Signal<ChatMessage[]>;
  pendingPermissions: Signal<PendingPermissionRequest[]>;
  pendingQuestions: Signal<PendingAskUserQuestionRequest[]>;
  serverApprovals: Signal<ApprovalItem[]>;
  streaming: Signal<boolean>;
  activeRunId: Signal<string | null>;
  runningConversationIds: Signal<string[]>;
  streamFollowingBottom: Signal<boolean>;
  streamError: Signal<StreamErrorInfo | null>;
  interruptedPartialMessageId: Signal<string | null>;
  planMode: Signal<boolean>;
  permissionMode: Signal<ExecutionPermissionMode>;
  ownMemoryMode: Signal<OwnMemoryMode>;
  memoryHubBridgeEnabled: Signal<boolean>;
  keepaliveViaShim: Signal<boolean>;
  spaceSkills: Signal<SkillSummary[]>;
  effectiveRuntime: Signal<EffectiveRuntimeSnapshot | null>;
  effectiveRuntimeLoading: Signal<boolean>;
  effectiveRuntimeError: Signal<string | null>;
  latestConfigEpoch: Signal<number>;
  reconnectRequired: Accessor<boolean>;
  reconnectingRuntime: Signal<boolean>;
  turnDiagnostics: Signal<TurnDiagnosticEntry[]>;
  turnFilesByTurnId: Signal<Record<string, TurnChangedFile[]>>;
  repoRoot: Signal<string>;
  terminalCwd: Signal<string>;
  gitStatus: Signal<GitStatusInfo | null>;
  selectedDiffPath: Signal<string | null>;
  diffThreadId: Signal<string | null>;
  worktrees: Signal<WorktreeInfo[]>;
  activeWorktreeThreadId: Signal<string | null>;
  diffPatch: Signal<string>;
  diffLayout: Signal<"split" | "unified">;
  diffStats: Signal<{ added: number; deleted: number }>;
  fallbackProfiles: Signal<FallbackProfile[]>;
  usageLimits: Signal<UsageLimitInfo[]>;
  voiceDictationActive: Signal<boolean>;
  voiceDictationTranscript: Signal<{ seq: number; text: string } | null>;
  threadError: Signal<string | null>;
  inspectorOpen: Signal<boolean>;
  inspectorTab: Signal<InspectorTab>;
  loadingThreads: Signal<boolean>;
  loadingDiff: Signal<boolean>;
  loadingWorktrees: Signal<boolean>;
  attachments: Signal<AgentAttachmentItem[]>;
  workspaceMentions: Signal<MentionCandidate[]>;
  localFileMentions: Signal<MentionCandidate[]>;
  allMentions: Accessor<MentionCandidate[]>;
  previewAsset: Signal<PreviewAssetItem | null>;
  previewLoading: Signal<boolean>;
  previewError: Signal<string | null>;
  pinnedThreadIds: Signal<string[]>;
  activeDraft: Signal<string>;
  streamStartedAt: Signal<number | null>;
  invertedMessages: Accessor<ChatMessage[]>;
  activeConversation: Accessor<ConversationItem | null>;
  availableHarnesses: Accessor<HarnessAgentInfo[]>;
  selectedModel: Accessor<GatewayModelItem | null>;
  supportedEffortLevels: Accessor<ReasoningEffortLevel[]>;
  selectedEngineLabel: Accessor<string>;
  diffFiles: Accessor<DiffFileEntry[]>;
  compactions: Accessor<CompactionRecord[]>;
  timelineMarkers: Accessor<Map<string, TimelineMarkerData>>;
  streamStage: Accessor<StreamStage>;
  activeToolName: Accessor<string | null>;
  loadAll(): Promise<void>;
  loadThreads(): Promise<void>;
  loadGatewayModels(): Promise<void>;
  loadWorkspaceMentions(): Promise<void>;
  loadLocalFileMentions(): Promise<void>;
  loadSpaceSkills(): Promise<void>;
  selectGatewayModel(model: GatewayModelItem): void;
  selectEngine(engineId: string): void;
  togglePinModel(modelId: string): void;
  setReasoningEffort(effort: ReasoningEffortLevel): void;
  cycleReasoningEffort(): void;
  setPlanMode(enabled: boolean): void;
  setPermissionMode(mode: ExecutionPermissionMode): void;
  setStreamFollowingBottom(following: boolean): void;
  saveScrollPosition(
    conversationId: string,
    pos: { index: number; offset: number; atBottom: boolean },
  ): void;
  getScrollPosition(conversationId: string): SavedConversationScrollPosition | null;
  enqueueMessage(promptText: string): void;
  removeQueuedMessage(id: string): void;
  moveQueuedUp(id: string): void;
  moveQueuedDown(id: string): void;
  promoteQueued(id: string): void;
  steerQueued(id: string): Promise<void>;
  editQueued(id: string, nextText: string): void;
  pauseQueue(reason?: QueuePauseReason): void;
  resumeQueue(): void;
  clearQueued(): void;
  dismissQueueClearConfirm(): void;
  selectConversation(id: string): Promise<void>;
  createNewThread(title?: string): Promise<ConversationItem | null>;
  renameThread(id: string, title: string): Promise<void>;
  deleteThread(id: string): void;
  sendPrompt(promptText: string): Promise<void>;
  steerActiveRun(promptText: string): Promise<void>;
  cancelActiveRun(): Promise<void>;
  respondPermission(
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ): Promise<void>;
  decideServerApproval(
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    reason?: string,
  ): Promise<void>;
  submitAskUserAnswers(
    requestId: string,
    answers: AskUserQuestionAnswers,
    autoContinued?: boolean,
  ): Promise<void>;
  dismissAskUserQuestion(requestId: string): void;
  dismissStreamError(): void;
  continuePartialResponse(): Promise<void>;
  switchToFallbackModel(): GatewayModelItem | null;
  inspectEffectiveRuntime(): Promise<EffectiveRuntimeSnapshot | null>;
  reconnectLocalRuntime(): Promise<void>;
  runSlashSkill(skillSlug: string, args?: string): Promise<void>;
  captureTurnCheckpoint(turnId: string, files: string[]): Promise<void>;
  preflightTurnRewind(turnId: string): Promise<RewindPreflightResult>;
  confirmTurnRewind(
    turnId: string,
    options: { includeUnsafe: boolean; safePaths: string[]; unsafePaths: string[] },
  ): Promise<void>;
  toggleVoiceDictation(): Promise<void>;
  dispatchVoiceDictation(transcript: string): Promise<string | null>;
  onVoiceTranscript(listener: (text: string) => void): () => void;
  loadWorktrees(): Promise<void>;
  createWorktree(threadId: string, baseRef?: string): Promise<void>;
  loadDiff(threadId?: string | null, filePath?: string | null): Promise<void>;
  cleanupWorktree(threadId: string, force?: boolean): Promise<void>;
  openWorktreeInTerminal(worktreePath: string): void;
  loadLimitsAndFallback(): Promise<void>;
  handleEdgeEvent(ev: EdgeEventEnvelope): void;
  pickAndAttachLocalFile(): Promise<AgentAttachmentItem | null>;
  addAttachments(items: readonly ComposerAttachmentItem[]): Promise<void>;
  retryAttachment(id: string): Promise<void>;
  removeAttachment(id: string): void;
  clearAttachments(): void;
  openFdbAssetPreview(ref: FdbResourceRef): Promise<void>;
  refreshAssetPreview(): Promise<void>;
  openPreviewInWorkspace(): void;
  editMessageAndResend(messageId: string, nextContent: string): Promise<void>;
  regenerateLastReply(assistantMessageId?: string): Promise<void>;
  compactActiveConversation(): Promise<CompactionRecord | null>;
  togglePinThread(id: string): void;
  setActiveDraft(text: string): void;
  searchThreadsAndMessages(query: string): Promise<ThreadSearchHit[]>;
  exportActiveConversationMarkdown(): Promise<string>;
  acceptCurrentDiff(): Promise<void>;
  rejectCurrentDiff(): Promise<void>;
  dispose(): void;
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
function makeSlug(raw: string, fallback: string): string {
  return (
    raw.trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, "-").replace(/^-+|-+$/g, "") ||
    fallback
  );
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
    /* ignore headless clipboard unavailability */
  }
}
function buildCompactionSummary(regular: readonly ChatMessage[], isEn: boolean): string {
  const samples = regular
    .slice(-4)
    .map((m) => {
      const snippet = m.content.replace(/\s+/g, " ").trim().slice(0, 56);
      return snippet
        ? `${m.role === "user" ? (isEn ? "Q" : "问") : isEn ? "A" : "答"}: ${snippet}`
        : "";
    })
    .filter(Boolean);
  return samples.length > 0
    ? samples.join(" · ")
    : isEn
      ? `Compacted ${regular.length} earlier messages.`
      : `已整理 ${regular.length} 条历史消息。`;
}
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function readSpacePaneState(spaceId: string): Promise<SpacePanePersistenceEntry | null> {
  const key = spaceId.trim();
  if (!key) return null;
  try {
    const raw = await Storage.getItem(SPACE_PANE_STATE_STORAGE_KEY);
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<string, SpacePanePersistenceEntry>;
    return map[`space:${key}`] ?? null;
  } catch {
    return null;
  }
}

function writeSpacePaneState(
  spaceId: string,
  patch: Partial<Omit<SpacePanePersistenceEntry, "updatedAt">>,
): void {
  const key = spaceId.trim();
  if (!key) return;
  void (async () => {
    try {
      const raw = await Storage.getItem(SPACE_PANE_STATE_STORAGE_KEY);
      const map: Record<string, SpacePanePersistenceEntry> = raw ? JSON.parse(raw) : {};
      const prev = map[`space:${key}`] ?? { updatedAt: Date.now() };
      map[`space:${key}`] = { ...prev, ...patch, updatedAt: Date.now() };
      await Storage.setItem(SPACE_PANE_STATE_STORAGE_KEY, JSON.stringify(map));
    } catch {
      /* ignore storage unavailability */
    }
  })();
}

/** Optional best-effort server call for Wave 1 edit/truncate/regenerate routes. */
async function postServerChatMutation(path: string, body?: Record<string, unknown>): Promise<void> {
  const origin = getApiOrigin();
  if (!origin) return;
  try {
    await fetch(`${origin}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    /* ignore offline / local-only transcripts */
  }
}

export function createAgentWorkbenchStore(): AgentWorkbenchStore {
  const conversations = signal<ConversationItem[]>([]);
  const activeConversationId = signal<string>(activeRouteParams().conversationId ?? "");
  const bots = signal<BotItem[]>([]);
  const harnesses = signal<HarnessAgentInfo[]>([]);
  const selectedEngineId = signal<string>("space:default");
  const preferredEngineId = signal<string | null>(null);
  const gatewayModels = signal<GatewayModelItem[]>([]);
  const selectedModelId = signal<string | null>(null);
  const recentModelIds = signal<string[]>([]);
  const pinnedModelIds = signal<string[]>([]);
  const reasoningEffort = signal<ReasoningEffortLevel>(defaultReasoningEffort());
  const queuedMessages = signal<QueuedMessageItem[]>([]);
  const queuePaused = signal<boolean>(false);
  const queuePauseReason = signal<QueuePauseReason | null>(null);
  const queuePromptClearConfirm = signal<boolean>(false);
  const contextUsedTokens = signal<number>(0);
  const contextInputTokens = signal<number>(0);
  const contextOutputTokens = signal<number>(0);
  const contextCacheReadTokens = signal<number>(0);
  const messages = signal<ChatMessage[]>([]);
  const pendingPermissions = signal<PendingPermissionRequest[]>([]);
  const pendingQuestions = signal<PendingAskUserQuestionRequest[]>([]);
  const serverApprovals = signal<ApprovalItem[]>([]);
  const streaming = signal<boolean>(false);
  const activeRunId = signal<string | null>(null);
  const runningConversationIds = signal<string[]>([]);
  const streamFollowingBottom = signal<boolean>(true);
  const streamError = signal<StreamErrorInfo | null>(null);
  const interruptedPartialMessageId = signal<string | null>(null);
  const planMode = signal<boolean>(false);
  const permissionMode = signal<ExecutionPermissionMode>("ask");
  const ownMemoryMode = signal<OwnMemoryMode>("fdbase_managed");
  const memoryHubBridgeEnabled = signal<boolean>(true);
  const keepaliveViaShim = signal<boolean>(false);
  const spaceSkills = signal<SkillSummary[]>([]);
  const effectiveRuntime = signal<EffectiveRuntimeSnapshot | null>(null);
  const effectiveRuntimeLoading = signal<boolean>(false);
  const effectiveRuntimeError = signal<string | null>(null);
  const latestConfigEpoch = signal<number>(0);
  const reconnectingRuntime = signal<boolean>(false);
  const turnDiagnostics = signal<TurnDiagnosticEntry[]>([]);
  const turnFilesByTurnId = signal<Record<string, TurnChangedFile[]>>({});
  const repoRoot = signal<string>("");
  const terminalCwd = signal<string>("");
  const gitStatus = signal<GitStatusInfo | null>(null);
  const selectedDiffPath = signal<string | null>(null);
  const diffThreadId = signal<string | null>(null);
  const worktrees = signal<WorktreeInfo[]>([]);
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
  const loadingThreads = signal<boolean>(false);
  const loadingDiff = signal<boolean>(false);
  const loadingWorktrees = signal<boolean>(false);
  const attachments = signal<AgentAttachmentItem[]>([]);
  const workspaceMentions = signal<MentionCandidate[]>([]);
  const localFileMentions = signal<MentionCandidate[]>([]);
  const previewAsset = signal<PreviewAssetItem | null>(null);
  const previewLoading = signal<boolean>(false);
  const previewError = signal<string | null>(null);
  const pinnedThreadIds = signal<string[]>([]);
  const activeDraft = signal<string>("");
  const streamStartedAt = signal<number | null>(null);

  let streamAbort: AbortController | null = null;
  let activeRunConversationId: string | null = null;
  let engineTouched = false;
  let voiceSeq = 0;
  let previewSeq = 0;
  let lastPreviewRef: FdbResourceRef | null = null;
  let lastDispatchedPrompt = "";
  let lastDispatchedAt = 0;
  let activeCoalescer: DeltaCoalescer | null = null;
  let edgeCoalescer: DeltaCoalescer | null = null;
  let edgeCoalescerMeta: { runId: string; convId: string; thinkingElapsedMs?: number } | null = null;
  let currentTurnStartedAt = 0;
  let currentTurnFirstTokenAt: number | null = null;
  let currentTurnId = "";

  const voiceTranscriptListeners = new Set<(text: string) => void>();
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const localTranscripts = new Map<string, ChatMessage[]>();
  const draftCache = new Map<string, string>();
  const scrollPositionLru = new Map<string, SavedConversationScrollPosition>();
  const lastCommittedModelByConv = new Map<string, string>();
  const externalSessionIdByConv = new Map<string, string>();

  const isEn = () => resolvedLocale() === "en";
  const failToast = (title: string, err: unknown) =>
    pushToast({ title, description: errorMessage(err), severity: "danger" });
  const patchMsg = (id: string, fn: (m: ChatMessage) => ChatMessage) =>
    messages.update((list) => list.map((m) => (m.id === id ? fn(m) : m)));

  /* ── ZC-08 / ZC-17: runningConversationIds & activeRunCount sync ────── */
  const markConversationRunning = (convId: string, isRunning: boolean) => {
    if (!convId) return;
    runningConversationIds.update((prev) => {
      const has = prev.includes(convId);
      if (isRunning && !has) {
        const next = [...prev, convId];
        setActiveRunCount(next.length);
        return next;
      }
      if (!isRunning && has) {
        const next = prev.filter((id) => id !== convId);
        setActiveRunCount(next.length);
        return next;
      }
      return prev;
    });
  };

  /* ── ZC-02: Scroll-Aware Coalescer lifecycle ────────────────────────── */
  const flushAndDisposeCoalescer = (kind: "server" | "edge" | "both" = "both") => {
    if ((kind === "server" || kind === "both") && activeCoalescer) {
      activeCoalescer.flush();
      activeCoalescer.dispose();
      activeCoalescer = null;
    }
    if ((kind === "edge" || kind === "both") && edgeCoalescer) {
      edgeCoalescer.flush();
      edgeCoalescer.dispose();
      edgeCoalescer = null;
      edgeCoalescerMeta = null;
    }
  };

  const setStreamFollowingBottom = (following: boolean) => {
    streamFollowingBottom.set(Boolean(following));
    activeCoalescer?.setFollowingBottom(Boolean(following));
    edgeCoalescer?.setFollowingBottom(Boolean(following));
  };

  /* ── ZC-17: Scroll Position 20-entry LRU ────────────────────────────── */
  const saveScrollPosition = (
    conversationId: string,
    pos: { index: number; offset: number; atBottom: boolean },
  ) => {
    const key = conversationId.trim();
    if (!key) return;
    if (scrollPositionLru.has(key)) scrollPositionLru.delete(key);
    scrollPositionLru.set(key, {
      index: pos.index,
      offset: pos.offset,
      atBottom: Boolean(pos.atBottom),
      updatedAt: Date.now(),
    });
    while (scrollPositionLru.size > MAX_SAVED_SCROLL_POSITIONS) {
      const oldest = scrollPositionLru.keys().next().value;
      if (!oldest) break;
      scrollPositionLru.delete(oldest);
    }
  };

  const getScrollPosition = (conversationId: string): SavedConversationScrollPosition | null => {
    const key = conversationId.trim();
    if (!key) return null;
    return scrollPositionLru.get(key) ?? null;
  };

  const emitVoiceTranscript = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    voiceSeq += 1;
    voiceDictationTranscript.set({ seq: voiceSeq, text: clean });
    for (const listener of voiceTranscriptListeners) listener(clean);
  };
  const onVoiceTranscript = (listener: (text: string) => void): (() => void) => {
    voiceTranscriptListeners.add(listener);
    return () => {
      voiceTranscriptListeners.delete(listener);
    };
  };
  const persistLocalMessages = (convId: string, list: ChatMessage[]) => {
    if (!convId) return;
    localTranscripts.set(convId, list);
    writePersistedTranscript(convId, list);
  };

  /* ── ZC-11: Default Space MemoryHub Auto-Bridge ─────────────────────── */
  const buildMemoryHubMcpConfig = (): MemoryHubMcpBridgeConfig | null => {
    if (!memoryHubBridgeEnabled()) return null;
    const spaceId = activeSpaceId();
    const origin = getApiOrigin();
    if (!spaceId || !origin) return null;
    const sp = activeSpace();
    if (Array.isArray(sp?.enabled_plugins) && !sp.enabled_plugins.includes("core.memory")) {
      return null;
    }
    return {
      endpointUrl: `${origin.replace(/\/+$/, "")}/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/mcp`,
      bearerToken: null,
      spaceId,
    };
  };

  /* ── Computed Signals ───────────────────────────────────────────────── */
  const invertedMessages = computed<ChatMessage[]>(() => [...messages()].reverse());
  const activeConversation = computed<ConversationItem | null>(
    () => conversations().find((c) => c.id === activeConversationId()) ?? conversations()[0] ?? null,
  );
  // ZC-11: Pin built-in `zeroclaw` first among L1 engines by default, while still
  // honoring an explicit user-selected preferred harness engine (`harness:<id>`).
  const availableHarnesses = computed<HarnessAgentInfo[]>(() => {
    const pref = preferredEngineId();
    const prefAgentId =
      pref && pref.startsWith("harness:") ? pref.slice("harness:".length).toLowerCase() : null;
    const sorted = sortAvailableHarnesses(harnesses(), pref);
    const preferred = prefAgentId
      ? sorted.filter((h) => h.id.toLowerCase() === prefAgentId)
      : [];
    const rest = prefAgentId
      ? sorted.filter((h) => h.id.toLowerCase() !== prefAgentId)
      : sorted;
    const builtin = rest.filter((h) => isBuiltinZeroClawHarness(h));
    const others = rest.filter((h) => !isBuiltinZeroClawHarness(h));
    return [...preferred, ...builtin, ...others];
  });
  const selectedModel = computed<GatewayModelItem | null>(() => {
    const id = selectedModelId();
    return id ? gatewayModels().find((m) => m.id === id) ?? null : null;
  });
  const supportedEffortLevels = computed<ReasoningEffortLevel[]>(() => {
    if (selectedEngineId().startsWith("harness:")) return ["off", "low", "medium", "high"];
    const model = selectedModel();
    return model
      ? getSupportedEffortLevels(model)
      : gatewayModels().length > 0
        ? []
        : ["off", "low", "medium", "high"];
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
          ? isEn()
            ? "FDBase Built-in"
            : "FDBase 内置"
          : agentId;
    }
    return bots().find((b) => b.id === id)?.name ?? t("agent.spaceModel");
  });
  const compactions = computed<CompactionRecord[]>(() => extractCompactionRecords(messages()));
  const timelineMarkers = computed<Map<string, TimelineMarkerData>>(() => {
    const map = new Map<string, TimelineMarkerData>();
    for (const m of messages()) {
      const parsed = parseTimelineMarkerMessage(m);
      if (parsed) map.set(m.id, parsed);
    }
    return map;
  });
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
    const pushBucket = (rawList: unknown[], kind: DiffFileEntry["kind"], fallback: string) => {
      for (const raw of rawList) {
        const filePath =
          typeof raw === "string"
            ? raw
            : raw && typeof raw === "object" && "path" in raw
              ? String((raw as { path?: unknown }).path ?? "")
              : "";
        const status =
          raw &&
          typeof raw === "object" &&
          "status" in raw &&
          typeof (raw as { status?: unknown }).status === "string"
            ? (raw as { status: string }).status
            : fallback;
        if (filePath.trim() && !seen.has(filePath)) {
          seen.add(filePath);
          out.push({ path: filePath, kind, status });
        }
      }
    };
    pushBucket((st.staged ?? []) as unknown[], "staged", "S");
    pushBucket((st.unstaged ?? []) as unknown[], "modified", "M");
    pushBucket((st.untracked ?? []) as unknown[], "untracked", "U");
    return out;
  });
  const allMentions = computed<MentionCandidate[]>(() => [
    ...workspaceMentions(),
    ...localFileMentions(),
  ]);
  const reconnectRequired = computed<boolean>(() => {
    const snap = effectiveRuntime();
    if (!snap) return false;
    return latestConfigEpoch() > snap.configEpoch;
  });
  const contextCacheHitRatePct = computed<number | null>(() =>
    computeTurnCacheHitRate({
      promptTokens: contextInputTokens() || contextUsedTokens(),
      cacheReadTokens: contextCacheReadTokens(),
    }),
  );

  /* ── Data Loaders ───────────────────────────────────────────────────── */
  const loadGatewayModels = async () => {
    try {
      await Promise.all([
        hydrateAiSettingsPrefs().catch(() => undefined),
        hydrateComposerDraftStore().catch(() => undefined),
      ]);
      const [modelsRes, spacePref, savedPins] = await Promise.all([
        apiClient.listGatewayModels(),
        readSpaceModelPref(activeSpaceId()).catch(() => null),
        readPinnedModelIds().catch(() => [] as string[]),
      ]);
      const list = modelsRes.models ?? [];
      batch(() => {
        gatewayModels.set(list);
        pinnedModelIds.set(savedPins);
        if (list.length > 0) {
          const curId = selectedModelId();
          const current = curId ? list.find((m) => m.id === curId) : null;
          if (current) {
            reasoningEffort.set(syncEffortForModel(current, reasoningEffort()));
            return;
          }
          const savedCandidate = spacePref?.modelId ?? preferredDefaultModelId();
          const { model: nextModel, healed } = resolveSelfHealedSpaceModel(savedCandidate, list);
          const resolved = nextModel ?? resolveDefaultGatewayModel(list);
          if (resolved) {
            selectedModelId.set(resolved.id);
            const baseEffort = spacePref?.effort ?? defaultReasoningEffort();
            const syncedEffort = syncEffortForModel(resolved, baseEffort);
            reasoningEffort.set(syncedEffort);
            if (healed && activeSpaceId()) {
              void writeSpaceModelPref(activeSpaceId(), {
                modelId: resolved.id,
                effort: syncedEffort,
              });
            }
          }
        }
      });
    } catch {
      /* keep existing catalog if unavailable */
    }
  };

  const loadSpaceSkills = async () => {
    const spaceId = activeSpaceId();
    if (!spaceId) {
      spaceSkills.set([]);
      return;
    }
    try {
      const list = await apiClient.listSkills(spaceId);
      spaceSkills.set(list.filter((s) => s.enabled));
    } catch {
      /* keep existing skills */
    }
  };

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
      const uri =
        (uriHint ? extractFdbResourceRefs(uriHint)[0]?.uri : undefined) ?? `fdb://${kind}/${id}`;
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
      if (
        !n.archived_at &&
        (n.node_kind === "page" || n.node_kind === "table" || n.node_kind === "file")
      ) {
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

  const loadLocalFileMentions = async () => {
    const root = repoRoot().trim();
    if (!root) {
      localFileMentions.set([]);
      return;
    }
    const files: { path: string; gitChanged?: boolean; status?: string }[] = [];
    for (const df of diffFiles()) {
      files.push({ path: df.path, gitChanged: true, status: df.status });
    }
    try {
      const entries = await nativeBridge.workspaceListDir(root, "");
      for (const entry of entries) {
        if (!entry.isDir && entry.path) {
          files.push({ path: entry.path, gitChanged: false });
        }
      }
    } catch {
      /* ignore if workspace dir listing unavailable */
    }
    localFileMentions.set(buildLocalFileMentionCandidates(files, resolvedLocale()));
  };

  let disposed = false;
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

  // Persist inspectorOpen & inspectorTab per Space (ZC-17)
  const stopPanePersistEffect: unknown = effect(() => {
    const spaceId = activeSpaceId();
    const isOpen = inspectorOpen();
    const tab = inspectorTab();
    if (disposed || !spaceId) return;
    writeSpacePaneState(spaceId, { inspectorOpen: isOpen, inspectorTab: tab });
  });

  /* ── Model / Engine / Mode / Queue Controls ─────────────────────────── */
  const selectGatewayModel = (model: GatewayModelItem) => {
    engineTouched = true;
    writePreferredEngine("space:default");
    const syncedEffort = syncEffortForModel(model, reasoningEffort());
    batch(() => {
      preferredEngineId.set("space:default");
      selectedEngineId.set("space:default");
      selectedModelId.set(model.id);
      recentModelIds.update((prev) => [model.id, ...prev.filter((id) => id !== model.id)].slice(0, 5));
      reasoningEffort.set(syncedEffort);
    });
    if (activeSpaceId()) {
      void writeSpaceModelPref(activeSpaceId(), {
        engineId: "space:default",
        modelId: model.id,
        effort: syncedEffort,
      });
    }
  };

  // ZC-15: Selecting `space:default` restores the default/persisted gateway model & syncs effort.
  const selectEngine = (engineId: string) => {
    engineTouched = true;
    writePreferredEngine(engineId);
    batch(() => {
      preferredEngineId.set(engineId);
      selectedEngineId.set(engineId);
      if (engineId === "space:default") {
        const current = selectedModel();
        if (!current) {
          const fallback = resolveDefaultGatewayModel(gatewayModels());
          if (fallback) {
            selectedModelId.set(fallback.id);
            reasoningEffort.set(syncEffortForModel(fallback, reasoningEffort()));
          }
        } else {
          reasoningEffort.set(syncEffortForModel(current, reasoningEffort()));
        }
      }
    });
    if (activeSpaceId()) {
      void writeSpaceModelPref(activeSpaceId(), {
        engineId,
        modelId: selectedModelId(),
        effort: reasoningEffort(),
      });
    }
  };

  const togglePinModel = (modelId: string) => {
    const next = togglePinnedModelId(pinnedModelIds(), modelId);
    pinnedModelIds.set(next);
    void writePinnedModelIds(next);
  };

  const setReasoningEffort = (effort: ReasoningEffortLevel) => {
    reasoningEffort.set(effort);
    if (activeSpaceId()) {
      void writeSpaceModelPref(activeSpaceId(), { effort });
    }
  };

  const cycleReasoningEffort = () => {
    const s = supportedEffortLevels();
    if (s.length > 0) {
      setReasoningEffort(cycleNextEffort(s, reasoningEffort()));
    }
  };

  const setPlanMode = (enabled: boolean) => {
    planMode.set(Boolean(enabled));
  };

  const setPermissionMode = (mode: ExecutionPermissionMode) => {
    permissionMode.set(mode);
  };

  const enqueueMessage = (promptText: string) => {
    const trimmed = promptText.trim();
    if (trimmed) queuedMessages.update((p) => enqueueFollowUp(p, trimmed));
  };
  const removeQueuedMessage = (id: string) => {
    queuedMessages.update((p) => removeQueuedFollowUp(p, id));
    if (queuedMessages().length === 0) {
      queuePaused.set(false);
      queuePauseReason.set(null);
      queuePromptClearConfirm.set(false);
    }
  };
  const moveQueuedUp = (id: string) =>
    queuedMessages.update((q) => reorderQueuedMessage(q, id, "up"));
  const moveQueuedDown = (id: string) =>
    queuedMessages.update((q) => reorderQueuedMessage(q, id, "down"));
  const promoteQueued = (id: string) =>
    queuedMessages.update((q) => promoteQueuedMessage(q, id));
  const editQueued = (id: string, nextText: string) =>
    queuedMessages.update((q) => updateQueuedMessageText(q, id, nextText));
  const pauseQueue = (reason: QueuePauseReason = "manual") => {
    batch(() => {
      queuePaused.set(true);
      queuePauseReason.set(reason);
    });
  };
  const dismissQueueClearConfirm = () => {
    queuePromptClearConfirm.set(false);
  };
  const clearQueued = () => {
    batch(() => {
      queuedMessages.set([]);
      queuePaused.set(false);
      queuePauseReason.set(null);
      queuePromptClearConfirm.set(false);
    });
  };
  const drainNextQueuedMessage = () => {
    if (streaming() || queuePaused()) return;
    const { next, rest } = dequeueFollowUp(queuedMessages());
    if (!next) return;
    queuedMessages.set(rest);
    queueMicrotask(() => {
      void sendPrompt(next.text);
    });
  };
  const resumeQueue = () => {
    batch(() => {
      queuePaused.set(false);
      queuePauseReason.set(null);
      queuePromptClearConfirm.set(false);
    });
    drainNextQueuedMessage();
  };
  const steerQueued = async (id: string) => {
    const target = queuedMessages().find((q) => q.id === id);
    if (!target) return;
    queuedMessages.update((q) => removeQueuedFollowUp(q, id));
    if (streaming() && activeRunId()) {
      await steerActiveRun(target.text);
    } else if (!streaming()) {
      await sendPrompt(target.text);
    } else {
      queuedMessages.update((q) => [target, ...q]);
    }
  };

  const setActiveDraft = (text: string) => {
    activeDraft.set(text);
    const convId = activeConversationId();
    if (!convId) return;
    if (text.trim()) draftCache.set(convId, text);
    else draftCache.delete(convId);
    setComposerDraft(convId, text);
    void writeThreadDraft(convId, text);
  };
  const togglePinThread = (id: string) => {
    const next = togglePinnedThreadId(pinnedThreadIds(), id);
    pinnedThreadIds.set(next);
    void writePinnedThreadIds(next);
  };

  /* ── Conversation & Thread Lifecycle ────────────────────────────────── */
  const selectConversation = async (id: string) => {
    flushAndDisposeCoalescer("both");
    activeConversationId.set(id);
    if (activeSpaceId() && id) {
      writeSpacePaneState(activeSpaceId(), { lastConversationId: id });
    }
    conversations.update((list) => list.map((c) => (c.id === id ? { ...c, unread: false } : c)));
    batch(() => {
      streamError.set(null);
      interruptedPartialMessageId.set(null);
    });
    if (!id) {
      batch(() => {
        messages.set([]);
        activeDraft.set("");
      });
      return;
    }
    const cachedDraft = draftCache.get(id);
    if (cachedDraft !== undefined) activeDraft.set(cachedDraft);
    const cachedLocal = localTranscripts.get(id);
    const [serverRes, persistedLocal, persistedDraft] = await Promise.all([
      apiClient.listMessages(id).catch(() => ({ messages: [] as ChatMessage[] })),
      cachedLocal !== undefined ? Promise.resolve(cachedLocal) : readPersistedTranscript(id),
      cachedDraft !== undefined ? Promise.resolve(cachedDraft) : readThreadDraft(id),
    ]);
    if (cachedLocal === undefined && persistedLocal.length > 0) {
      localTranscripts.set(id, persistedLocal);
    }
    if (cachedDraft === undefined && persistedDraft) draftCache.set(id, persistedDraft);
    if (activeConversationId() !== id) return;
    batch(() => {
      messages.set(mergeConversationMessages(serverRes.messages, persistedLocal));
      activeDraft.set(persistedDraft);
    });
  };

  const loadThreads = async () => {
    loadingThreads.set(true);
    try {
      const spaceId = activeSpaceId();
      const [
        convRes,
        botRes,
        harnessList,
        approvalsRes,
        trustedFolders,
        savedPreferred,
        savedPinned,
        savedPaneState,
      ] = await Promise.all([
        apiClient.listConversations(spaceId).catch(() => ({ conversations: [] as ConversationItem[] })),
        apiClient.listBots(spaceId).catch(() => ({ bots: [] as BotItem[] })),
        nativeBridge.harnessRegistry().catch(() => [] as HarnessAgentInfo[]),
        apiClient.listApprovals(spaceId).catch(() => ({ approvals: [] as ApprovalItem[] })),
        nativeBridge.trustList().catch(() => []),
        readPreferredEngine(),
        readPinnedThreadIds(),
        readSpacePaneState(spaceId),
      ]);
      const nextRepoRoot = repoRoot() || trustedFolders[0]?.path || "";
      const effectivePreferred = preferredEngineId() ?? savedPreferred;
      const nextEngine = resolveDefaultEngineSelection({
        harnesses: harnessList,
        hasLocalWorkspace: Boolean(nextRepoRoot.trim()),
        preferredEngineId: effectivePreferred,
        currentEngineId: selectedEngineId(),
        userTouched: engineTouched,
      });
      batch(() => {
        conversations.set(convRes.conversations);
        bots.set(botRes.bots);
        harnesses.set(harnessList);
        serverApprovals.set(approvalsRes.approvals.filter((a) => a.status === "pending"));
        pinnedThreadIds.set(savedPinned);
        if (!repoRoot() && trustedFolders.length > 0) {
          repoRoot.set(trustedFolders[0].path);
          if (!terminalCwd()) terminalCwd.set(trustedFolders[0].path);
        }
        if (effectivePreferred !== preferredEngineId()) preferredEngineId.set(effectivePreferred);
        if (nextEngine !== selectedEngineId()) selectedEngineId.set(nextEngine);
        if (savedPaneState?.inspectorTab) inspectorTab.set(savedPaneState.inspectorTab);
        if (typeof savedPaneState?.inspectorOpen === "boolean") {
          inspectorOpen.set(savedPaneState.inspectorOpen);
        }
      });
      const paramId = activeRouteParams().conversationId;
      const savedLastId = savedPaneState?.lastConversationId;
      const targetId =
        paramId && convRes.conversations.some((c) => c.id === paramId)
          ? paramId
          : convRes.conversations.some((c) => c.id === activeConversationId())
            ? activeConversationId()
            : savedLastId && convRes.conversations.some((c) => c.id === savedLastId)
              ? savedLastId
              : convRes.conversations[0]?.id ?? "";
      if (targetId && (targetId !== activeConversationId() || messages().length === 0)) {
        await selectConversation(targetId);
      }
    } finally {
      loadingThreads.set(false);
    }
  };

  const createNewThread = async (title?: string): Promise<ConversationItem | null> => {
    const label = title?.trim() || t("common.newConversation");
    threadError.set(null);
    try {
      const created = await apiClient.createConversation(activeSpaceId(), { title: label });
      animateAgentLayout(160);
      batch(() => {
        conversations.update((list) => [created, ...list]);
        activeConversationId.set(created.id);
        messages.set([]);
        activeDraft.set("");
        streamError.set(null);
        interruptedPartialMessageId.set(null);
      });
      if (activeSpaceId()) {
        writeSpacePaneState(activeSpaceId(), { lastConversationId: created.id });
      }
      return created;
    } catch (err) {
      threadError.set(errorMessage(err));
      failToast(t("agent.err.createThreadFailed"), err);
      return null;
    }
  };

  const renameThread = async (id: string, title: string) => {
    const clean = title.trim();
    if (!clean) return;
    const prev = conversations();
    conversations.update((list) => list.map((c) => (c.id === id ? { ...c, title: clean } : c)));
    try {
      const updated = await apiClient.updateConversation(id, { title: clean });
      conversations.update((list) => list.map((c) => (c.id === id ? { ...c, ...updated } : c)));
    } catch {
      if (prev.length === 0) conversations.set(prev);
    }
  };

  const deleteThread = (id: string) => {
    if (runningConversationIds().includes(id)) {
      pushToast({
        title: isEn() ? "Cannot delete an active conversation" : "运行中的对话无法删除",
        severity: "warning",
      });
      return;
    }
    const target = conversations().find((c) => c.id === id);
    if (!target) return;
    const prevList = conversations();
    const prevActive = activeConversationId();
    const prevMessages = messages();
    const remaining = prevList.filter((c) => c.id !== id);
    animateAgentLayout(160);
    batch(() => {
      conversations.set(remaining);
      if (prevActive === id) {
        activeConversationId.set(remaining[0]?.id ?? "");
        messages.set([]);
      }
    });
    const existingTimer = pendingDeleteTimers.get(id);
    if (existingTimer) clearTimeout(existingTimer);
    pendingDeleteTimers.set(
      id,
      setTimeout(() => {
        pendingDeleteTimers.delete(id);
        localTranscripts.delete(id);
        draftCache.delete(id);
        scrollPositionLru.delete(id);
        clearPersistedTranscript(id);
        clearComposerDraft(id, { immediate: true });
        void clearThreadDraft(id);
        void apiClient.deleteConversation(id).catch(() => undefined);
      }, 5500),
    );
    toastUndo(t("pages.deletedToast", { title: target.title }), () => {
      const pending = pendingDeleteTimers.get(id);
      if (pending) {
        clearTimeout(pending);
        pendingDeleteTimers.delete(id);
      }
      animateAgentLayout(160);
      batch(() => {
        conversations.set(prevList);
        activeConversationId.set(prevActive);
        messages.set(prevMessages);
      });
    });
    if (activeConversationId() && activeConversationId() !== prevActive) {
      void selectConversation(activeConversationId());
    }
  };

  /* ── Attachments Upload / Retry (ZC-07) ─────────────────────────────── */
  const uploadAttachmentItem = async (item: AgentAttachmentItem): Promise<AgentAttachmentItem> => {
    if (!item.localPath || item.uri || item.source === "clipboard-text") {
      const ready: AgentAttachmentItem = { ...item, status: "ready", uploading: false, error: null };
      attachments.update((list) => list.map((a) => (a.id === item.id ? ready : a)));
      return ready;
    }
    try {
      const node = await apiClient.uploadKbLocalFile(activeSpaceId(), item.localPath, null, {
        serverId: activeServerId() || undefined,
        filename: item.name,
      });
      const resolved: AgentAttachmentItem = {
        ...item,
        id: node.id,
        name: node.title || item.name,
        sizeBytes: node.size_bytes ?? item.sizeBytes,
        kind: inferAttachmentKind(node.title || item.name),
        status: "ready",
        uploading: false,
        error: null,
        uri: `fdb://file/${node.id}`,
      };
      attachments.update((list) => list.map((a) => (a.id === item.id ? resolved : a)));
      return resolved;
    } catch (err) {
      const failed: AgentAttachmentItem = {
        ...item,
        status: "failed",
        uploading: false,
        error: errorMessage(err),
      };
      attachments.update((list) => list.map((a) => (a.id === item.id ? failed : a)));
      return failed;
    }
  };

  const addAttachments = async (items: readonly ComposerAttachmentItem[]): Promise<void> => {
    if (items.length === 0) return;
    const { next, droppedCount } = appendAttachmentsWithCap(
      attachments(),
      items,
      MAX_COMPOSER_ATTACHMENTS,
    );
    if (droppedCount > 0) {
      pushToast({
        title: isEn()
          ? `Max ${MAX_COMPOSER_ATTACHMENTS} attachments allowed`
          : `最多附加 ${MAX_COMPOSER_ATTACHMENTS} 个附件`,
        severity: "warning",
      });
    }
    const existingIds = new Set(attachments().map((a) => a.id));
    const newlyAdded = next.filter((a) => !existingIds.has(a.id));
    attachments.set(next as AgentAttachmentItem[]);
    await Promise.all(
      newlyAdded
        .filter((a) => a.localPath && !a.uri && resolveAttachmentStatus(a) === "uploading")
        .map((a) => uploadAttachmentItem(a as AgentAttachmentItem)),
    );
  };

  const retryAttachment = async (id: string): Promise<void> => {
    attachments.update((list) => markAttachmentRetrying(list, id) as AgentAttachmentItem[]);
    const target = attachments().find((a) => a.id === id);
    if (target) {
      await uploadAttachmentItem(target);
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
    const filename = picked.split(/[/\\]/).pop()?.trim() || picked;
    const tempId = `att-${Date.now()}-${attachments().length}`;
    const optimistic: AgentAttachmentItem = {
      id: tempId,
      name: filename,
      kind: inferAttachmentKind(filename),
      status: "uploading",
      uploading: true,
      localPath: picked,
      source: "picker",
    };
    attachments.update((list) => [...list, optimistic]);
    try {
      const node = await apiClient.uploadKbLocalFile(activeSpaceId(), picked, null, {
        serverId: activeServerId() || undefined,
        filename,
      });
      const resolved: AgentAttachmentItem = {
        id: node.id,
        name: node.title || filename,
        sizeBytes: node.size_bytes ?? undefined,
        kind: inferAttachmentKind(node.title || filename),
        status: "ready",
        uploading: false,
        error: null,
        uri: `fdb://file/${node.id}`,
        localPath: picked,
        source: "picker",
      };
      attachments.update((list) => list.map((item) => (item.id === tempId ? resolved : item)));
      pushToast({
        title: isEn() ? `Attached ${resolved.name}` : `已添加附件：${resolved.name}`,
        severity: "success",
      });
      return resolved;
    } catch (err) {
      const fallback: AgentAttachmentItem = {
        ...optimistic,
        status: "ready",
        uploading: false,
      };
      attachments.update((list) => list.map((item) => (item.id === tempId ? fallback : item)));
      pushToast({
        title: isEn() ? `Attached locally (${filename})` : `已附加本地文件引用（${filename}）`,
        description: errorMessage(err),
        severity: "warning",
      });
      return fallback;
    }
  };
  const removeAttachment = (id: string) =>
    attachments.update((list) => list.filter((item) => item.id !== id));
  const clearAttachments = () => attachments.set([]);

  /* ── Diagnostics Recorder (ZC-27) ───────────────────────────────────── */
  const recordTurnDiagnostic = (entry: Omit<TurnDiagnosticEntry, "turnIndex">) => {
    turnDiagnostics.update((prev) => {
      const idx = prev.findIndex((t) => t.turnId === entry.turnId);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], ...entry };
        return next;
      }
      return [...prev, { ...entry, turnIndex: prev.length }];
    });
  };

  /* ── Effective Runtime Inspection & Reconnect (ZC-32) ───────────────── */
  const inspectEffectiveRuntime = async (): Promise<EffectiveRuntimeSnapshot | null> => {
    const engine = selectedEngineId();
    const agentId = engine.startsWith("harness:")
      ? engine.slice("harness:".length)
      : BUILTIN_ZEROCLAW_ID;
    effectiveRuntimeLoading.set(true);
    effectiveRuntimeError.set(null);
    try {
      const snap = await nativeBridge.harnessInspectEffectiveRuntime({
        engine: agentId,
        cwd: repoRoot().trim() || ".",
        model: selectedModelId() || undefined,
        reasoningEffort: reasoningEffort(),
        planMode: planMode(),
        permissionMode: permissionMode(),
        ownMemoryMode: ownMemoryMode(),
        memoryHubMcp: buildMemoryHubMcpConfig(),
      });
      const normalized: EffectiveRuntimeSnapshot = {
        ...snap,
        warnings: snap.warnings ?? [],
      };
      batch(() => {
        effectiveRuntime.set(normalized);
        if (normalized.configEpoch > latestConfigEpoch()) {
          latestConfigEpoch.set(normalized.configEpoch);
        }
      });
      return normalized;
    } catch (err) {
      effectiveRuntimeError.set(errorMessage(err));
      return null;
    } finally {
      effectiveRuntimeLoading.set(false);
    }
  };

  const reconnectLocalRuntime = async (): Promise<void> => {
    if (reconnectingRuntime()) return;
    reconnectingRuntime.set(true);
    try {
      if (activeRunId()) {
        await cancelActiveRun();
      }
      const snap = await inspectEffectiveRuntime();
      if (snap) {
        latestConfigEpoch.set(snap.configEpoch);
        pushToast({
          title: isEn() ? "Local runtime reconnected" : "已平滑重连本地引擎",
          severity: "success",
        });
      }
    } finally {
      reconnectingRuntime.set(false);
    }
  };

  /* ── Core Send & Stream Engine (ZC-02, ZC-11, ZC-12, ZC-16, ZC-29) ──── */
  const sendPrompt = async (promptText: string) => {
    const trimmed = promptText.trim();
    const readiness = evaluateComposerSendReadiness(trimmed, attachments());
    if (!readiness.allowed) return;

    const effectivePrompt =
      trimmed ||
      attachments()
        .map((a) => (a.textContent ? a.textContent : `[Attachment: ${a.name}]`))
        .join("\n\n");

    let convId = activeConversationId();
    if (!convId) {
      const created = await createNewThread(
        deriveAutoConversationTitle(effectivePrompt) || effectivePrompt.slice(0, 28),
      );
      if (!created) return;
      convId = created.id;
    } else {
      const cur = conversations().find((c) => c.id === convId);
      if (cur && isDefaultConversationTitle(cur.title)) {
        const autoTitle = deriveAutoConversationTitle(effectivePrompt);
        if (autoTitle) {
          conversations.update((list) =>
            list.map((c) => (c.id === convId ? { ...c, title: autoTitle } : c)),
          );
          void apiClient.updateConversation(convId, { title: autoTitle }).catch(() => undefined);
        }
      }
    }

    const activeModelLabel = selectedModel()?.display_name ?? selectedModelId() ?? selectedEngineLabel();
    const prevModelLabel = lastCommittedModelByConv.get(convId);
    const hasExistingTurns = messages().some((m) => m.role === "user" || m.role === "assistant");
    if (prevModelLabel && prevModelLabel !== activeModelLabel && hasExistingTurns) {
      const marked = appendTimelineMarker(messages(), {
        conversationId: convId,
        kind: "model_change",
        fromModel: prevModelLabel,
        toModel: activeModelLabel,
      });
      messages.set(marked.messages);
    }
    lastCommittedModelByConv.set(convId, activeModelLabel);

    const pendingAttachments = attachments();
    const msgAttachments: ChatMessageAttachment[] = pendingAttachments.map((a) => ({
      id: a.id,
      name: a.name,
      ...(a.sizeBytes !== undefined ? { size_bytes: a.sizeBytes } : {}),
      ...(a.uri ? { uri: a.uri } : {}),
    }));
    const refSet = new Set<string>(extractFdbResourceRefs(effectivePrompt).map((r) => r.uri));
    for (const a of pendingAttachments) if (a.uri) refSet.add(a.uri);
    const workspaceRefs = [...refSet];
    const mentions = extractMentions(effectivePrompt);
    const nowIso = new Date().toISOString();
    const turnId = `turn-${Date.now()}`;
    currentTurnId = turnId;
    currentTurnStartedAt = Date.now();
    currentTurnFirstTokenAt = null;

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      conversation_id: convId,
      role: "user",
      content: effectivePrompt,
      created_at: nowIso,
      ...(msgAttachments.length > 0 ? { attachments: msgAttachments } : {}),
      ...(workspaceRefs.length > 0 ? { workspace_refs: workspaceRefs } : {}),
    };
    const assistantId = `asst-${Date.now() + 1}`;
    const engine = selectedEngineId();
    const isLocalHarness = engine.startsWith("harness:");
    const agentId = isLocalHarness ? engine.slice("harness:".length) : engine;
    const placeholder: ChatMessage = {
      id: assistantId,
      conversation_id: convId,
      role: "assistant",
      bot_name: selectedEngineLabel(),
      content: "",
      streaming: true,
      tool_calls: [],
      created_at: nowIso,
    };

    draftCache.delete(convId);
    clearComposerDraft(convId, { immediate: true });
    void clearThreadDraft(convId);
    batch(() => {
      if (pendingAttachments.length > 0) attachments.set([]);
      activeDraft.set("");
      streamError.set(null);
      interruptedPartialMessageId.set(null);
      messages.update((list) => [...list, userMsg, placeholder]);
      streaming.set(true);
      streamStartedAt.set(currentTurnStartedAt);
    });
    markConversationRunning(convId, true);

    if (isLocalHarness) {
      activeRunConversationId = convId;
      persistLocalMessages(convId, messages());
      const suffix =
        pendingAttachments.length > 0
          ? `\n\n${pendingAttachments
              .map((a) =>
                a.textContent
                  ? `[Clipboard Text: ${a.name}]\n${a.textContent}`
                  : `[Attachment: ${a.name} (${a.uri ?? a.localPath ?? a.id})]`,
              )
              .join("\n")}`
          : "";
      const cwd = repoRoot().trim() || ".";
      if (cwd && cwd !== ".") {
        void nativeBridge
          .turnCheckpointCapture({ repoRoot: cwd, turnId, files: diffFiles().map((d) => d.path) })
          .catch(() => undefined);
      }
      try {
        const res = await nativeBridge.runStart({
          agentId,
          prompt: `${effectivePrompt}${suffix}`,
          cwd,
          threadId: activeWorktreeThreadId() ?? convId,
          conversationId: convId,
          serverId: activeServerId() || undefined,
          model: selectedModelId() || undefined,
          reasoningEffort: reasoningEffort(),
          planMode: planMode(),
          permissionMode: permissionMode(),
          ownMemoryMode: ownMemoryMode(),
          memoryHubMcp: buildMemoryHubMcpConfig(),
          externalSessionId: externalSessionIdByConv.get(convId) ?? null,
          keepaliveViaShim: keepaliveViaShim(),
        });
        activeRunId.set(res.runId);
      } catch (err) {
        const errInfo = classifyStreamError({
          message: errorMessage(err),
          providerName: selectedEngineLabel(),
          modelId: selectedModelId(),
          hasPartialContent: false,
        });
        const failed = messages().map((m) =>
          m.id === assistantId
            ? { ...m, streaming: false, metadata: { ...(m.metadata ?? {}), streamError: errInfo } }
            : m,
        );
        batch(() => {
          messages.set(failed);
          streamError.set(errInfo);
          streaming.set(false);
          streamStartedAt.set(null);
          activeRunId.set(null);
        });
        if (queuedMessages().length > 0) {
          queuePaused.set(true);
          queuePauseReason.set("error");
          queuePromptClearConfirm.set(true);
        }
        markConversationRunning(convId, false);
        activeRunConversationId = null;
        persistLocalMessages(convId, failed);
        failToast(t("agent.err.engineStartToast"), err);
        emitDesktopNotificationEvent({
          kind: "run_failed",
          conversationId: convId,
          title: activeConversation()?.title,
          body: errInfo.message ?? undefined,
        });
      }
      return;
    }

    streamAbort?.abort();
    streamAbort = new AbortController();
    flushAndDisposeCoalescer("server");

    let thinkingStartedAt: number | null = null;
    const coalescer = createDeltaCoalescer(
      (chunk) => {
        if (currentTurnFirstTokenAt === null && (chunk.text || chunk.thinking)) {
          currentTurnFirstTokenAt = Date.now();
        }
        const elapsedMs =
          thinkingStartedAt !== null ? Math.max(100, Date.now() - thinkingStartedAt) : undefined;
        patchMsg(assistantId, (m) => ({
          ...m,
          content: chunk.text ? `${m.content}${chunk.text}` : m.content,
          thinking: chunk.thinking ? `${m.thinking ?? ""}${chunk.thinking}` : m.thinking,
          thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms,
          thinking_done:
            Boolean(chunk.text) && Boolean(m.thinking || chunk.thinking) ? true : m.thinking_done,
        }));
      },
      {
        followingWindowMs: DEFAULT_FOLLOWING_COALESCE_MS,
        scrolledUpWindowMs: SCROLLED_UP_COALESCE_MS,
        isFollowingBottom: () => streamFollowingBottom(),
      },
    );
    activeCoalescer = coalescer;

    try {
      const supportedEfforts = supportedEffortLevels();
      const activeModel = selectedModel();
      await apiClient.streamChat(
        convId,
        {
          content: effectivePrompt,
          bot_id: engine === "space:default" ? null : agentId,
          mentions,
          provider_id: activeModel?.provider_id ?? undefined,
          model_override: activeModel?.id ?? selectedModelId() ?? undefined,
          reasoning_effort: supportedEfforts.length > 0 ? reasoningEffort() : undefined,
          ...(msgAttachments.length > 0 ? { attachments: msgAttachments } : {}),
          ...(workspaceRefs.length > 0 ? { workspace_refs: workspaceRefs } : {}),
        },
        (ev) => {
          if (ev.type === "thinking_delta") {
            const chunk = ev.delta ?? ev.text ?? "";
            if (thinkingStartedAt === null) thinkingStartedAt = Date.now() - (ev.elapsed_ms ?? 0);
            if (chunk) coalescer.pushThinking(chunk);
          } else if (ev.type === "delta") {
            if (ev.thinking) {
              if (thinkingStartedAt === null) thinkingStartedAt = Date.now();
              coalescer.pushThinking(ev.thinking);
            }
            if (ev.text) coalescer.pushText(ev.text);
          } else if (ev.type === "tool_started") {
            coalescer.flush();
            patchMsg(assistantId, (m) => ({
              ...m,
              tool_calls: [
                ...(m.tool_calls ?? []),
                { ...ev.tool, started_at: ev.tool.started_at ?? Date.now() },
              ],
            }));
          } else if (ev.type === "tool_completed") {
            coalescer.flush();
            patchMsg(assistantId, (m) => ({
              ...m,
              tool_calls: (m.tool_calls ?? []).map((tc) =>
                tc.id === ev.tool.id
                  ? {
                      ...tc,
                      ...ev.tool,
                      duration_ms:
                        ev.tool.duration_ms ??
                        (tc.started_at ? Math.max(1, Date.now() - tc.started_at) : tc.duration_ms),
                    }
                  : tc,
              ),
            }));
          } else if (ev.type === "approval_required") {
            coalescer.flush();
            patchMsg(assistantId, (m) => ({ ...m, approval: ev.approval }));
            pushNotification({
              title: ev.approval.title,
              body: ev.approval.tool_name,
              severity: "needs-you",
              category: "approvals",
              approvalId: ev.approval.id,
              route: "agent",
              params: { conversationId: convId },
            });
            emitDesktopNotificationEvent({
              kind: "approval",
              requestId: ev.approval.id,
              title: ev.approval.title,
              body: ev.approval.tool_name,
              conversationId: convId,
            });
          } else if (ev.type === "compaction") {
            coalescer.flush();
            const next = appendCompactionRecord(messages(), {
              conversationId: convId,
              summary: ev.summary ?? "",
              compactedCount: ev.compacted_count,
              createdAt: ev.created_at,
            });
            messages.set(next.messages);
            persistLocalMessages(convId, next.messages);
          } else if (ev.type === "completed") {
            coalescer.flush();
            const elapsedMs =
              thinkingStartedAt !== null ? Math.max(100, Date.now() - thinkingStartedAt) : undefined;
            const usage = ev.usage ?? {};
            const promptTok = usage.prompt_tokens ?? usage.input_tokens ?? 0;
            const completionTok = usage.completion_tokens ?? usage.output_tokens ?? 0;
            const cacheReadTok = usage.cache_read_tokens ?? usage.cached_tokens ?? 0;
            const totalUsed = usage.total_tokens ?? promptTok + completionTok;
            const totalLatencyMs = Math.max(1, Date.now() - currentTurnStartedAt);
            const ttftMs =
              currentTurnFirstTokenAt !== null
                ? Math.max(1, currentTurnFirstTokenAt - currentTurnStartedAt)
                : null;

            batch(() => {
              patchMsg(assistantId, (m) => ({
                ...m,
                content: ev.message?.content ?? m.content,
                thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms,
                thinking_done: m.thinking ? true : m.thinking_done,
                streaming: false,
              }));
              if (typeof totalUsed === "number" && Number.isFinite(totalUsed) && totalUsed > 0) {
                contextUsedTokens.set(totalUsed);
              }
              if (promptTok > 0) contextInputTokens.set(promptTok);
              if (completionTok > 0) contextOutputTokens.set(completionTok);
              if (cacheReadTok > 0) contextCacheReadTokens.set(cacheReadTok);
              streaming.set(false);
              streamStartedAt.set(null);
            });
            recordTurnDiagnostic({
              turnId,
              model: activeModel?.id ?? selectedModelId(),
              provider: activeModel?.provider_name ?? null,
              promptTokens: promptTok,
              completionTokens: completionTok,
              cacheReadTokens: cacheReadTok,
              ttftMs,
              totalLatencyMs,
              status: "completed",
              createdAt: new Date().toISOString(),
            });
            emitDesktopNotificationEvent({
              kind: "run_completed",
              conversationId: convId,
              title: activeConversation()?.title,
            });
          } else if (ev.type === "error") {
            coalescer.flush();
            const rawEv = ev as Record<string, unknown>;
            const currentMsg = messages().find((m) => m.id === assistantId);
            const hasPartial = Boolean(
              currentMsg && (currentMsg.content.trim().length > 0 || (currentMsg.thinking?.trim().length ?? 0) > 0),
            );
            const errInfo = classifyStreamError({
              errorCode: typeof rawEv.error_code === "string" ? rawEv.error_code : undefined,
              httpStatus: typeof rawEv.http_status === "number" ? rawEv.http_status : undefined,
              retryAfterSec: typeof rawEv.retry_after_sec === "number" ? rawEv.retry_after_sec : undefined,
              providerId:
                typeof rawEv.provider_id === "string" ? rawEv.provider_id : activeModel?.provider_id,
              providerName: activeModel?.provider_name ?? null,
              modelId: activeModel?.id ?? selectedModelId(),
              traceId: typeof rawEv.trace_id === "string" ? rawEv.trace_id : undefined,
              rawDetail: typeof rawEv.raw_detail === "string" ? rawEv.raw_detail : undefined,
              message: ev.message,
              hasPartialContent: hasPartial,
            });
            // ZC-29: NEVER append error string into `message.content`!
            batch(() => {
              patchMsg(assistantId, (m) => ({
                ...m,
                thinking_done: m.thinking ? true : m.thinking_done,
                streaming: false,
                metadata: {
                  ...(m.metadata ?? {}),
                  streamError: errInfo,
                  interruptedPartial: hasPartial,
                },
              }));
              streamError.set(errInfo);
              if (hasPartial) interruptedPartialMessageId.set(assistantId);
              streaming.set(false);
              streamStartedAt.set(null);
            });
            if (queuedMessages().length > 0) {
              queuePaused.set(true);
              queuePauseReason.set("error");
              queuePromptClearConfirm.set(true);
            }
            emitDesktopNotificationEvent({
              kind: "run_failed",
              conversationId: convId,
              title: activeConversation()?.title,
              body: errInfo.message ?? undefined,
            });
          }
        },
        streamAbort.signal,
      );
      flushAndDisposeCoalescer("server");
      batch(() => {
        streaming.set(false);
        streamStartedAt.set(null);
      });
      markConversationRunning(convId, false);
      if (!streamError()) drainNextQueuedMessage();
    } catch (err) {
      flushAndDisposeCoalescer("server");
      const isAbort =
        err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message));
      const currentMsg = messages().find((m) => m.id === assistantId);
      const hasPartial = Boolean(
        currentMsg && (currentMsg.content.trim().length > 0 || (currentMsg.thinking?.trim().length ?? 0) > 0),
      );
      if (!isAbort) {
        const activeModel = selectedModel();
        const httpStatus = err instanceof ApiError ? err.status : undefined;
        const errInfo = classifyStreamError({
          httpStatus,
          message: errorMessage(err),
          providerId: activeModel?.provider_id ?? null,
          providerName: activeModel?.provider_name ?? null,
          modelId: activeModel?.id ?? selectedModelId(),
          hasPartialContent: hasPartial,
        });
        batch(() => {
          patchMsg(assistantId, (m) => ({
            ...m,
            thinking_done: m.thinking ? true : m.thinking_done,
            streaming: false,
            metadata: {
              ...(m.metadata ?? {}),
              streamError: errInfo,
              interruptedPartial: hasPartial,
            },
          }));
          streamError.set(errInfo);
          if (hasPartial) interruptedPartialMessageId.set(assistantId);
          streaming.set(false);
          streamStartedAt.set(null);
        });
        if (queuedMessages().length > 0) {
          queuePaused.set(true);
          queuePauseReason.set("error");
          queuePromptClearConfirm.set(true);
        }
        emitDesktopNotificationEvent({
          kind: "run_failed",
          conversationId: convId,
          title: activeConversation()?.title,
          body: errInfo.message ?? undefined,
        });
      } else {
        batch(() => {
          patchMsg(assistantId, (m) => ({
            ...m,
            thinking_done: m.thinking ? true : m.thinking_done,
            streaming: false,
          }));
          streaming.set(false);
          streamStartedAt.set(null);
        });
      }
      markConversationRunning(convId, false);
    }
  };

  const steerActiveRun = async (promptText: string) => {
    const trimmed = promptText.trim();
    const runId = activeRunId();
    if (!trimmed || !runId) return;
    try {
      await nativeBridge.runSteer(runId, trimmed, "append");
      const convId = activeRunConversationId ?? activeConversationId();
      const steerMsg: ChatMessage = {
        id: `steer-${Date.now()}`,
        conversation_id: convId,
        role: "user",
        content: trimmed,
        created_at: new Date().toISOString(),
      };
      if (convId === activeConversationId()) {
        const next = [...messages(), steerMsg];
        messages.set(next);
        persistLocalMessages(convId, next);
      } else if (convId) {
        persistLocalMessages(convId, [...(localTranscripts.get(convId) ?? []), steerMsg]);
      }
    } catch (err) {
      failToast(t("agent.err.steerFailed"), err);
    }
  };

  const cancelActiveRun = async () => {
    flushAndDisposeCoalescer("both");
    const runId = activeRunId();
    const convId = activeRunConversationId ?? activeConversationId();
    streamAbort?.abort();
    streamAbort = null;
    try {
      if (runId) await nativeBridge.runCancel(runId, "user_cancelled");
      else if (convId) await apiClient.stopConversation(convId).catch(() => undefined);
    } finally {
      const finishedConv = activeRunConversationId;
      activeRunConversationId = null;
      const settled = messages().map((m) => (m.streaming ? { ...m, streaming: false } : m));
      batch(() => {
        streaming.set(false);
        streamStartedAt.set(null);
        activeRunId.set(null);
        messages.set(settled);
        if (queuedMessages().length > 0) {
          queuePaused.set(true);
          queuePauseReason.set("stopped");
          queuePromptClearConfirm.set(true);
        }
      });
      if (convId) markConversationRunning(convId, false);
      if (finishedConv && finishedConv === activeConversationId()) {
        persistLocalMessages(finishedConv, settled);
      }
    }
  };

  /* ── Stream Recovery Actions (ZC-29) ────────────────────────────────── */
  const dismissStreamError = () => {
    batch(() => {
      streamError.set(null);
      interruptedPartialMessageId.set(null);
    });
  };

  const continuePartialResponse = async () => {
    const partialId = interruptedPartialMessageId();
    const partialMsg = partialId ? messages().find((m) => m.id === partialId) : null;
    dismissStreamError();
    if (partialMsg && partialMsg.content.trim()) {
      const continuePrompt = isEn()
        ? "Please continue directly from where your previous response was interrupted."
        : "请从上一条被中断的回复末尾直接继续生成，不要重复前文。";
      await sendPrompt(continuePrompt);
    } else {
      await regenerateLastReply();
    }
  };

  const switchToFallbackModel = (): GatewayModelItem | null => {
    const list = gatewayModels();
    if (list.length <= 1) return null;
    const curId = selectedModelId();
    const curIdx = list.findIndex((m) => m.id === curId);
    const candidate = list[(curIdx + 1) % list.length] ?? null;
    if (!candidate) return null;
    selectGatewayModel(candidate);
    dismissStreamError();
    pushToast({
      title: isEn()
        ? `Switched to ${candidate.display_name || candidate.id}`
        : `已切换至备用模型：${candidate.display_name || candidate.id}`,
      severity: "neutral",
    });
    return candidate;
  };

  /* ── Edit-and-Resend, Regenerate, Slash Skills & Compaction (ZC-16/18) ─ */
  const editMessageAndResend = async (messageId: string, nextContent: string) => {
    const res = truncateMessagesForEdit(messages(), messageId, nextContent);
    if (!res.found || !res.editedMessage) return;
    if (streaming()) await cancelActiveRun();
    const convId = activeConversationId();
    if (convId && !messageId.startsWith("user-")) {
      await postServerChatMutation(
        `/api/v1/conversations/${encodeURIComponent(convId)}/messages/${encodeURIComponent(messageId)}/edit`,
        { content: res.editedMessage.content },
      );
    }
    messages.set(res.prefixMessages);
    if (convId) persistLocalMessages(convId, res.prefixMessages);
    await sendPrompt(res.editedMessage.content);
  };

  const regenerateLastReply = async (assistantMessageId?: string) => {
    const res = prepareMessagesForRegenerate(messages(), assistantMessageId);
    if (!res.ok || !res.prompt) return;
    if (streaming()) await cancelActiveRun();
    const convId = activeConversationId();
    if (convId) {
      await postServerChatMutation(
        `/api/v1/conversations/${encodeURIComponent(convId)}/regenerate`,
        assistantMessageId ? { assistant_message_id: assistantMessageId } : undefined,
      );
    }
    messages.set(res.prefixMessages);
    if (convId) persistLocalMessages(convId, res.prefixMessages);
    await sendPrompt(res.prompt);
  };

  const compactActiveConversation = async (): Promise<CompactionRecord | null> => {
    const convId = activeConversationId();
    const regular = messages().filter((m) => !isCompactionMessage(m) && !isTimelineMarkerMessage(m));
    if (!convId || regular.length === 0) return null;
    const next = appendCompactionRecord(messages(), {
      conversationId: convId,
      summary: buildCompactionSummary(regular, isEn()),
      compactedCount: regular.length,
    });
    messages.set(next.messages);
    persistLocalMessages(convId, next.messages);
    pushToast({
      title: isEn()
        ? `Compacted ${regular.length} messages`
        : `已压缩 ${regular.length} 条历史消息`,
      severity: "neutral",
    });
    return next.record;
  };

  const runSlashSkill = async (skillSlug: string, args?: string): Promise<void> => {
    const cleanSlug = skillSlug.trim();
    if (!cleanSlug) return;
    const matched = spaceSkills().find((s) => s.slug === cleanSlug || s.id === cleanSlug);
    const tail = args?.trim() ? `\n\n${args.trim()}` : "";
    const prompt = matched
      ? `[Skill: ${matched.name} (/${matched.slug})]${tail || `\n\n${matched.description || matched.name}`}`
      : `/${cleanSlug}${args?.trim() ? ` ${args.trim()}` : ""}`;
    await sendPrompt(prompt);
  };

  /* ── Turn Checkpoint Preflight & Rollback (ZC-18) ───────────────────── */
  const captureTurnCheckpoint = async (turnId: string, files: string[]): Promise<void> => {
    const root = repoRoot().trim();
    if (!root || !turnId || files.length === 0) return;
    await nativeBridge.turnCheckpointCapture({ repoRoot: root, turnId, files }).catch(() => undefined);
  };

  const preflightTurnRewind = async (turnId: string): Promise<RewindPreflightResult> => {
    const root = repoRoot().trim();
    const localFiles = turnFilesByTurnId()[turnId] ?? [];
    if (!root) {
      return classifyRewindPreflight(localFiles);
    }
    try {
      const res = await nativeBridge.turnCheckpointPreflight({ repoRoot: root, turnId });
      const byPath = new Map(localFiles.map((f) => [f.path, f]));
      const mapEntry = (
        e: { path: string; preSha256?: string | null; expectedSha256?: string | null; currentSha256?: string | null },
        ignored = false,
      ): TurnChangedFile => {
        const prev = byPath.get(e.path);
        return {
          path: e.path,
          status: prev?.status ?? "modified",
          addedLines: prev?.addedLines ?? 0,
          deletedLines: prev?.deletedLines ?? 0,
          baselineHash: e.preSha256 ?? prev?.baselineHash ?? null,
          expectedHash: e.expectedSha256 ?? prev?.expectedHash ?? null,
          currentHash: e.currentSha256 ?? prev?.currentHash ?? null,
          ignored,
        };
      };
      const safeFiles = res.safeFiles.map((e) => mapEntry(e, false));
      const unsafeFiles = res.unsafeFiles.map((e) => mapEntry(e, false));
      const ignoredFiles = res.ignoredFiles.map((p) => mapEntry({ path: p }, true));
      return {
        safeFiles,
        unsafeFiles,
        ignoredFiles,
        hasConflicts: unsafeFiles.length > 0,
      };
    } catch {
      return classifyRewindPreflight(localFiles);
    }
  };

  const confirmTurnRewind = async (
    turnId: string,
    options: { includeUnsafe: boolean; safePaths: string[]; unsafePaths: string[] },
  ): Promise<void> => {
    const root = repoRoot().trim();
    if (!root || !turnId) return;
    try {
      const res = await nativeBridge.turnCheckpointRollback({
        repoRoot: root,
        turnId,
        forcePaths: options.includeUnsafe ? options.unsafePaths : [],
      });
      await loadDiff();
      const restored = res.restoredFiles.length + res.removedFiles.length;
      pushToast({
        title: isEn()
          ? `Rewound ${restored} file(s)`
          : `已安全回滚 ${restored} 个文件`,
        severity: "success",
      });
    } catch (err) {
      failToast(isEn() ? "Checkpoint rewind failed" : "回滚检查点失败", err);
    }
  };

  /* ── Workspace Asset Preview, Search & Markdown Export ──────────────── */
  const openFdbAssetPreview = async (ref: FdbResourceRef) => {
    lastPreviewRef = ref;
    const seq = ++previewSeq;
    animateAgentLayout(180);
    batch(() => {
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
          ? await apiClient
              .fetchKbFileText(ref.id)
              .catch(() => node.content_markdown ?? node.excerpt ?? "")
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
        if (isCompactionMessage(m) || isTimelineMarkerMessage(m) || !m.content.toLowerCase().includes(lower)) {
          continue;
        }
        const key = `msg:${convId}:${m.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({
          id: key,
          conversationId: convId,
          conversationTitle: conv?.title ?? convId,
          snippet: buildExcerptSnippet(m.content, lower),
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
    const remote = await apiClient.search(q, activeSpaceId()).catch(() => ({ items: [] }));
    for (const item of remote.items) {
      if (item.kind !== "conversation") continue;
      const convId = item.params?.conversationId ?? item.id;
      const key = `remote:${convId}`;
      if (!convId || seen.has(`title:${convId}`) || seen.has(key)) continue;
      seen.add(key);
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

  /* ── HITL Permissions, Server Approvals & AskUserQuestion (ZC-05/26) ── */
  const respondPermission = async (
    requestId: string,
    decision: PermissionDecision,
    reason?: string,
  ) => {
    const target = pendingPermissions().find((p) => p.requestId === requestId);
    if (!target) return;
    pendingPermissions.update((list) =>
      list.map((p) => (p.requestId === requestId ? { ...p, status: "submitting", error: null } : p)),
    );
    try {
      await nativeBridge.runRespondPermission({
        runId: target.runId,
        requestId,
        decision,
        ...(reason ? { reason } : {}),
      });
      animateAgentLayout(160);
      pendingPermissions.update((list) =>
        list.map((p) => (p.requestId === requestId ? { ...p, status: decision } : p)),
      );
    } catch (err) {
      pendingPermissions.update((list) =>
        list.map((p) =>
          p.requestId === requestId ? { ...p, status: "pending", error: errorMessage(err) } : p,
        ),
      );
    }
  };

  const decideServerApproval = async (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
    reason?: string,
  ) => {
    try {
      const updated = await apiClient.decideApproval(approval.id, decision, reason);
      animateAgentLayout(160);
      batch(() => {
        messages.update((list) =>
          list.map((m) => (m.approval?.id === approval.id ? { ...m, approval: updated } : m)),
        );
        serverApprovals.update((list) => list.filter((a) => a.id !== approval.id));
      });
    } catch (err) {
      failToast(t("agent.err.approvalFailed"), err);
    }
  };

  const submitAskUserAnswers = async (
    requestId: string,
    answers: AskUserQuestionAnswers,
    autoContinued = false,
  ): Promise<void> => {
    const target = pendingQuestions().find((q) => q.requestId === requestId);
    if (!target) return;
    pendingQuestions.update((list) =>
      list.map((q) =>
        q.requestId === requestId
          ? { ...q, status: autoContinued ? "auto_continued" : "submitted" }
          : q,
      ),
    );
    const formatted = target.questions
      .map((q) => {
        const a = answers[q.id];
        const chosen = (a?.selectedOptionIds ?? [])
          .map((oid) => q.options.find((o) => o.id === oid)?.label ?? oid)
          .join(", ");
        const custom = a?.customText?.trim();
        const combined = [chosen, custom].filter(Boolean).join(" · ");
        return `${q.question}: ${combined || (autoContinued ? "(auto-continued)" : "(skipped)")}`;
      })
      .join("\n");

    if (target.runId && activeRunId() === target.runId) {
      await nativeBridge.runSteer(target.runId, formatted, "append").catch(() => undefined);
    } else if (!streaming()) {
      await sendPrompt(formatted);
    }
  };

  const dismissAskUserQuestion = (requestId: string) => {
    pendingQuestions.update((list) => list.filter((q) => q.requestId !== requestId));
  };

  /* ── Voice Dictation, Worktrees, Diff & Limits ──────────────────────── */
  const dispatchVoiceDictation = async (transcript: string): Promise<string | null> => {
    const clean = transcript.trim();
    if (!clean) return null;
    const engine = selectedEngineId().startsWith("harness:")
      ? selectedEngineId().slice("harness:".length)
      : undefined;
    try {
      const res = await nativeBridge.voiceDictationDispatch({
        transcript: clean,
        cwd: repoRoot().trim() || ".",
        engine,
        threadId: activeWorktreeThreadId() ?? (activeConversationId() || undefined),
      });
      if (!res.accepted || !res.prompt) return null;
      lastDispatchedPrompt = res.prompt;
      lastDispatchedAt = Date.now();
      emitVoiceTranscript(res.prompt);
      return res.prompt;
    } catch (err) {
      failToast(t("agent.voice.dispatchFailed"), err);
      return null;
    }
  };

  const toggleVoiceDictation = async () => {
    if (voiceDictationActive()) {
      try {
        const stopped = await nativeBridge.audioStop();
        const text =
          stopped && typeof (stopped as unknown as Record<string, unknown>).transcript === "string"
            ? String((stopped as unknown as Record<string, unknown>).transcript).trim()
            : "";
        if (text) await dispatchVoiceDictation(text);
      } finally {
        batch(() => {
          voiceDictationActive.set(false);
          activeRecording.set(false);
        });
      }
      return;
    }
    try {
      const st = await nativeBridge.voiceDictationStatus();
      if (!st.available || !st.readyForDispatch) {
        pushToast({
          title: t("agent.voiceStartA11y"),
          description: t("agent.voice.unavailable"),
          severity: "warning",
        });
        return;
      }
    } catch {
      pushToast({
        title: t("agent.voiceStartA11y"),
        description: t("agent.voice.unavailable"),
        severity: "warning",
      });
      return;
    }
    try {
      await nativeBridge.audioStart({
        mode: "mic",
        consentMode: "explicit_banner",
        enableCrossMeetingVoiceprint: false,
      });
      batch(() => {
        voiceDictationActive.set(true);
        activeRecording.set(true);
      });
    } catch (err) {
      failToast(t("agent.err.micFailed"), err);
    }
  };

  const loadWorktrees = async () => {
    const root = repoRoot().trim();
    if (!root) {
      worktrees.set([]);
      return;
    }
    loadingWorktrees.set(true);
    try {
      worktrees.set(await nativeBridge.worktreeList(root));
    } catch {
      /* keep current list */
    } finally {
      loadingWorktrees.set(false);
    }
  };

  const createWorktree = async (threadId: string, baseRef?: string) => {
    const cleanId = threadId.trim();
    const root = repoRoot().trim();
    if (!cleanId || !root) return;
    try {
      const created = await nativeBridge.worktreeCreate({
        repoRoot: root,
        threadId: cleanId,
        baseRef: baseRef?.trim() || undefined,
      });
      animateAgentLayout(160);
      batch(() => {
        worktrees.update((list) => [created, ...list.filter((w) => w.threadId !== created.threadId)]);
        activeWorktreeThreadId.set(created.threadId);
      });
      const convId = activeConversationId();
      if (convId) {
        const marked = appendTimelineMarker(messages(), {
          conversationId: convId,
          kind: "worktree_created",
          branch: created.branch,
          worktreePath: created.worktreePath,
        });
        messages.set(marked.messages);
        persistLocalMessages(convId, marked.messages);
      }
    } catch (err) {
      failToast(t("agent.err.createWorktreeFailed"), err);
    }
  };

  const loadDiff = async (threadId?: string | null, filePath?: string | null) => {
    const root = repoRoot().trim();
    if (!root) {
      batch(() => {
        gitStatus.set(null);
        diffPatch.set("");
        diffStats.set({ added: 0, deleted: 0 });
      });
      return;
    }
    const targetThread = threadId !== undefined ? threadId : diffThreadId();
    const targetFile = filePath !== undefined ? filePath : selectedDiffPath();
    batch(() => {
      diffThreadId.set(targetThread);
      selectedDiffPath.set(targetFile);
      loadingDiff.set(true);
    });
    try {
      if (!targetThread) {
        const [st, diff] = await Promise.all([
          nativeBridge.gitStatus(root).catch(() => null),
          nativeBridge.gitDiff(root, targetFile ? { path: targetFile } : undefined),
        ]);
        batch(() => {
          if (st) gitStatus.set(st);
          diffPatch.set(diff.patch ?? "");
          diffStats.set({
            added: diff.stats?.added ?? 0,
            deleted: diff.stats?.deleted ?? 0,
          });
        });
        void loadLocalFileMentions();
        return;
      }
      const res = await nativeBridge.worktreeDiff(root, targetThread);
      batch(() => {
        diffPatch.set(res.patch ?? "");
        diffStats.set(res.stats ?? { added: 0, deleted: 0 });
      });
    } catch {
      batch(() => {
        diffPatch.set("");
        diffStats.set({ added: 0, deleted: 0 });
      });
    } finally {
      loadingDiff.set(false);
    }
  };

  const cleanupWorktree = async (threadId: string, force = false) => {
    const root = repoRoot().trim();
    if (!root) return;
    try {
      await nativeBridge.worktreeCleanup({ repoRoot: root, threadId, force });
      animateAgentLayout(160);
      batch(() => {
        worktrees.update((list) => list.filter((w) => w.threadId !== threadId));
        if (activeWorktreeThreadId() === threadId) activeWorktreeThreadId.set(null);
        if (diffThreadId() === threadId) diffThreadId.set(null);
      });
    } catch (err) {
      failToast(t("agent.err.cleanupWorktreeFailed"), err);
    }
  };

  const acceptCurrentDiff = async () => {
    await loadDiff();
    pushToast({
      title: isEn() ? "Workspace changes accepted" : "已采纳当前工作区变更",
      severity: "success",
    });
  };
  const rejectCurrentDiff = async () => {
    const wtId = diffThreadId();
    if (wtId) {
      await cleanupWorktree(wtId, true);
      await loadDiff(null, null);
      pushToast({
        title: isEn() ? "Worktree changes discarded" : "已清理该 Worktree 变更",
        severity: "neutral",
      });
      return;
    }
    await loadDiff();
    pushToast({
      title: isEn()
        ? "Refreshed diff — revert main workspace in Terminal"
        : "已刷新差异，主工作区回退请在终端执行 git restore",
      severity: "warning",
    });
  };
  const openWorktreeInTerminal = (worktreePath: string) => {
    animateAgentLayout(180);
    batch(() => {
      terminalCwd.set(worktreePath);
      inspectorTab.set("terminal");
      inspectorOpen.set(true);
    });
  };

  const loadLimitsAndFallback = async () => {
    const [profiles, limits] = await Promise.all([
      nativeBridge.fallbackStatus().catch(() => [] as FallbackProfile[]),
      nativeBridge.usageLimits().catch(() => [] as UsageLimitInfo[]),
    ]);
    batch(() => {
      fallbackProfiles.set(profiles);
      usageLimits.set(limits);
    });
  };

  /* ── Zero-IPC EdgeEvent Handler (Scroll-Aware Coalescing + Full ZC Events) ─ */
  const ensureEdgeCoalescer = (convId: string, runId: string): DeltaCoalescer => {
    if (!edgeCoalescer || edgeCoalescerMeta?.convId !== convId) {
      flushAndDisposeCoalescer("edge");
      edgeCoalescerMeta = { convId, runId };
      edgeCoalescer = createDeltaCoalescer(
        (chunk) => {
          const meta = edgeCoalescerMeta;
          if (!meta) return;
          if (currentTurnFirstTokenAt === null && (chunk.text || chunk.thinking)) {
            currentTurnFirstTokenAt = Date.now();
          }
          const isActiveConv = !meta.convId || meta.convId === activeConversationId();
          const base = isActiveConv ? messages() : localTranscripts.get(meta.convId) ?? [];
          const next = applyCoalescedDeltaToMessages(
            base,
            chunk,
            meta.runId,
            meta.convId,
            meta.thinkingElapsedMs,
          );
          if (isActiveConv) messages.set(next);
          if (meta.convId) localTranscripts.set(meta.convId, next);
        },
        {
          followingWindowMs: DEFAULT_FOLLOWING_COALESCE_MS,
          scrolledUpWindowMs: SCROLLED_UP_COALESCE_MS,
          isFollowingBottom: () => streamFollowingBottom(),
        },
      );
    } else if (edgeCoalescerMeta) {
      edgeCoalescerMeta.runId = runId || edgeCoalescerMeta.runId;
    }
    return edgeCoalescer;
  };

  const handleEdgeEvent = (ev: EdgeEventEnvelope) => {
    if (ev.event_type === "voice_dictation_transcript" || ev.event_type === "asr_transcript") {
      const raw = String(ev.payload?.transcript ?? ev.payload?.text ?? "").trim();
      if (raw) void dispatchVoiceDictation(raw);
      return;
    }
    if (ev.event_type === "voice_dictation_dispatched") {
      const prompt = String(ev.payload?.prompt ?? ev.payload?.transcript ?? "").trim();
      if (prompt && !(prompt === lastDispatchedPrompt && Date.now() - lastDispatchedAt < 500)) {
        emitVoiceTranscript(prompt);
      }
      return;
    }

    const payloadConvId =
      typeof ev.payload?.conversationId === "string" && ev.payload.conversationId.trim()
        ? ev.payload.conversationId.trim()
        : "";
    const targetConvId = payloadConvId || activeRunConversationId || activeConversationId();

    // ZC-02: Coalesce rapid text & thinking deltas via Scroll-Aware batcher.
    const delta = isCoalesceableEdgeDelta(ev);
    if (delta && !delta.done) {
      const c = ensureEdgeCoalescer(targetConvId, delta.runId);
      if (edgeCoalescerMeta && delta.elapsedMs !== undefined) {
        edgeCoalescerMeta.thinkingElapsedMs = delta.elapsedMs;
      }
      if (delta.kind === "text") c.pushText(delta.chunk);
      else if (delta.chunk) c.pushThinking(delta.chunk);
      return;
    }

    // Flush any buffered deltas before applying structural events (tool / permission / done / error).
    if (edgeCoalescer) edgeCoalescer.flush();

    const isActiveConv = !targetConvId || targetConvId === activeConversationId();
    const baseMessages = isActiveConv ? messages() : localTranscripts.get(targetConvId) ?? [];
    const prevPermCount = pendingPermissions().length;
    const applied = applyEdgeEventToMessages(baseMessages, pendingPermissions(), ev, targetConvId);

    if (applied.externalSessionId && targetConvId) {
      externalSessionIdByConv.set(targetConvId, applied.externalSessionId);
    }

    batch(() => {
      if (applied.messages !== baseMessages) {
        if (isActiveConv) messages.set(applied.messages);
        if (targetConvId) persistLocalMessages(targetConvId, applied.messages);
      }
      if (applied.permissions !== pendingPermissions()) {
        pendingPermissions.set(applied.permissions);
      }
      if (applied.askUserQuestion) {
        pendingQuestions.update((prev) =>
          prev.some((q) => q.requestId === applied.askUserQuestion!.requestId)
            ? prev
            : [...prev, applied.askUserQuestion!],
        );
      }
      if (applied.runtimeSnapshot) {
        effectiveRuntime.set(applied.runtimeSnapshot);
        if (applied.runtimeSnapshot.configEpoch > latestConfigEpoch()) {
          latestConfigEpoch.set(applied.runtimeSnapshot.configEpoch);
        }
      }
      if (typeof applied.configEpochChanged === "number") {
        latestConfigEpoch.set(applied.configEpochChanged);
      }
      if (applied.turnFiles && applied.turnFiles.length > 0) {
        const tid = applied.checkpointTurnId ?? currentTurnId ?? `turn-${Date.now()}`;
        turnFilesByTurnId.update((prev) => ({ ...prev, [tid]: applied.turnFiles! }));
      }
      if (applied.diffPatch) diffPatch.set(applied.diffPatch);
      if (applied.streamError) {
        streamError.set(applied.streamError);
        if (applied.interruptedPartial) {
          const lastMsg = applied.messages[applied.messages.length - 1];
          if (lastMsg) interruptedPartialMessageId.set(lastMsg.id);
        }
      }
      if (applied.usageMetrics) {
        const u = applied.usageMetrics;
        if (u.promptTokens) contextInputTokens.set(u.promptTokens);
        if (u.completionTokens) contextOutputTokens.set(u.completionTokens);
        if (u.cacheReadTokens) contextCacheReadTokens.set(u.cacheReadTokens);
        const total = (u.promptTokens ?? 0) + (u.completionTokens ?? 0);
        if (total > 0) contextUsedTokens.set(total);
      }
      if (applied.finished) {
        streaming.set(false);
        streamStartedAt.set(null);
        activeRunId.set(null);
        activeRunConversationId = null;
        if (applied.streamError && queuedMessages().length > 0) {
          queuePaused.set(true);
          queuePauseReason.set("error");
          queuePromptClearConfirm.set(true);
        }
      }
    });

    if (applied.permissions.length > prevPermCount) {
      const latestPerm = applied.permissions[applied.permissions.length - 1];
      if (latestPerm) {
        emitDesktopNotificationEvent({
          kind: "approval",
          requestId: latestPerm.requestId,
          title: latestPerm.title,
          body: latestPerm.toolName,
          conversationId: targetConvId,
        });
      }
    }

    if (applied.finished) {
      flushAndDisposeCoalescer("edge");
      if (targetConvId) markConversationRunning(targetConvId, false);
      if (applied.usageMetrics || currentTurnStartedAt > 0) {
        const u = applied.usageMetrics;
        recordTurnDiagnostic({
          turnId: currentTurnId || `turn-${Date.now()}`,
          model: u?.model ?? selectedModelId() ?? selectedEngineLabel(),
          provider: u?.provider ?? selectedEngineLabel(),
          promptTokens: u?.promptTokens ?? 0,
          completionTokens: u?.completionTokens ?? 0,
          cacheReadTokens: u?.cacheReadTokens ?? 0,
          ttftMs:
            u?.ttftMs ??
            (currentTurnFirstTokenAt && currentTurnStartedAt
              ? Math.max(1, currentTurnFirstTokenAt - currentTurnStartedAt)
              : null),
          totalLatencyMs:
            u?.totalLatencyMs ??
            (currentTurnStartedAt ? Math.max(1, Date.now() - currentTurnStartedAt) : null),
          status: applied.streamError ? "failed" : "completed",
          createdAt: new Date().toISOString(),
        });
      }
      emitDesktopNotificationEvent({
        kind: applied.streamError ? "run_failed" : "run_completed",
        conversationId: targetConvId,
        title: activeConversation()?.title,
        body: applied.streamError?.message ?? undefined,
      });
      if (!applied.streamError) drainNextQueuedMessage();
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
      void loadLimitsAndFallback();
    } else if (applied.usageUpdated) {
      void loadLimitsAndFallback();
    }
  };

  const dispose = () => {
    disposed = true;
    flushAndDisposeCoalescer("both");
    if (typeof stopAiConfigEffect === "function") {
      (stopAiConfigEffect as () => void)();
    }
    if (typeof stopPanePersistEffect === "function") {
      (stopPanePersistEffect as () => void)();
    }
    streamAbort?.abort();
    streamAbort = null;
    runningConversationIds.set([]);
    setActiveRunCount(0);
    voiceTranscriptListeners.clear();
    for (const timer of pendingDeleteTimers.values()) clearTimeout(timer);
    pendingDeleteTimers.clear();
  };

  const loadAll = async () => {
    void dataRefreshTick();
    await Promise.all([
      loadThreads(),
      loadGatewayModels(),
      loadLimitsAndFallback(),
      loadWorkspaceMentions(),
      loadSpaceSkills(),
    ]);
    if (repoRoot()) {
      await Promise.all([loadWorktrees(), loadDiff(), loadLocalFileMentions()]);
    }
  };

  return {
    conversations,
    activeConversationId,
    bots,
    selectedEngineId,
    harnesses,
    gatewayModels,
    selectedModelId,
    recentModelIds,
    pinnedModelIds,
    reasoningEffort,
    queuedMessages,
    queuePaused,
    queuePauseReason,
    queuePromptClearConfirm,
    contextUsedTokens,
    contextInputTokens,
    contextOutputTokens,
    contextCacheReadTokens,
    contextCacheHitRatePct,
    messages,
    pendingPermissions,
    pendingQuestions,
    serverApprovals,
    streaming,
    activeRunId,
    runningConversationIds,
    streamFollowingBottom,
    streamError,
    interruptedPartialMessageId,
    planMode,
    permissionMode,
    ownMemoryMode,
    memoryHubBridgeEnabled,
    keepaliveViaShim,
    spaceSkills,
    effectiveRuntime,
    effectiveRuntimeLoading,
    effectiveRuntimeError,
    latestConfigEpoch,
    reconnectRequired,
    reconnectingRuntime,
    turnDiagnostics,
    turnFilesByTurnId,
    repoRoot,
    terminalCwd,
    gitStatus,
    selectedDiffPath,
    diffThreadId,
    worktrees,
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
    loadingThreads,
    loadingDiff,
    loadingWorktrees,
    attachments,
    workspaceMentions,
    localFileMentions,
    allMentions,
    previewAsset,
    previewLoading,
    previewError,
    pinnedThreadIds,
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
    timelineMarkers,
    streamStage,
    activeToolName,
    loadAll,
    loadThreads,
    loadGatewayModels,
    loadWorkspaceMentions,
    loadLocalFileMentions,
    loadSpaceSkills,
    selectGatewayModel,
    selectEngine,
    togglePinModel,
    setReasoningEffort,
    cycleReasoningEffort,
    setPlanMode,
    setPermissionMode,
    setStreamFollowingBottom,
    saveScrollPosition,
    getScrollPosition,
    enqueueMessage,
    removeQueuedMessage,
    moveQueuedUp,
    moveQueuedDown,
    promoteQueued,
    steerQueued,
    editQueued,
    pauseQueue,
    resumeQueue,
    clearQueued,
    dismissQueueClearConfirm,
    selectConversation,
    createNewThread,
    renameThread,
    deleteThread,
    sendPrompt,
    steerActiveRun,
    cancelActiveRun,
    respondPermission,
    decideServerApproval,
    submitAskUserAnswers,
    dismissAskUserQuestion,
    dismissStreamError,
    continuePartialResponse,
    switchToFallbackModel,
    inspectEffectiveRuntime,
    reconnectLocalRuntime,
    runSlashSkill,
    captureTurnCheckpoint,
    preflightTurnRewind,
    confirmTurnRewind,
    toggleVoiceDictation,
    dispatchVoiceDictation,
    onVoiceTranscript,
    loadWorktrees,
    createWorktree,
    loadDiff,
    cleanupWorktree,
    openWorktreeInTerminal,
    loadLimitsAndFallback,
    handleEdgeEvent,
    pickAndAttachLocalFile,
    addAttachments,
    retryAttachment,
    removeAttachment,
    clearAttachments,
    openFdbAssetPreview,
    refreshAssetPreview,
    openPreviewInWorkspace,
    editMessageAndResend,
    regenerateLastReply,
    compactActiveConversation,
    togglePinThread,
    setActiveDraft,
    searchThreadsAndMessages,
    exportActiveConversationMarkdown,
    acceptCurrentDiff,
    rejectCurrentDiff,
    dispose,
  };
}
