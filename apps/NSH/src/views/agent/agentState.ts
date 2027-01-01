/**
 * Reactive state, real server + zero-IPC harness/Git/worktree/PTY controllers,
 * workspace asset preview, attachments, compaction, search & smart thread management
 * for the FDBase NSH Agent Workbench.
 */
import { type Accessor, batch, Clipboard, computed, effect, type Signal, signal } from "nsh";
import { FileDialog } from "nsh/desktop";
import {
  aiConfigRevision,
  defaultReasoningEffort,
  hydrateAiSettingsPrefs,
  preferredDefaultModelId,
} from "../../lib/aiSettingsPrefs";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  activeRecording, activeRouteParams, activeServerId, activeSpaceId, dataRefreshTick,
  inspectorOpen as globalInspectorOpen, navigate, pushNotification, pushToast, toastUndo,
} from "../../lib/store";
import type {
  ApprovalItem, BotItem, ChatMessage, ChatMessageAttachment, ConversationItem,
  EdgeEventEnvelope, FallbackProfile, GatewayModelItem, GitStatusInfo, HarnessAgentInfo,
  ReasoningEffortLevel, UsageLimitInfo, WorktreeInfo,
} from "../../lib/types";
import type { PreviewAssetItem, PreviewTableColumn, PreviewTableRow } from "./AssetPreviewPane";
import {
  deriveAutoConversationTitle, extractFdbResourceRefs, type FdbResourceKind, type FdbResourceRef,
  formatConversationAsMarkdown, isDefaultConversationTitle, type MentionCandidate,
} from "./chatWorkspaceRefs";
import {
  appendCompactionRecord, applyEdgeEventToMessages, clearPersistedTranscript, type CompactionRecord,
  extractCompactionRecords, isCompactionMessage, mergeConversationMessages,
  type PendingPermissionRequest, type PermissionDecision, prepareMessagesForRegenerate,
  readPersistedTranscript, truncateMessagesForEdit, writePersistedTranscript,
} from "./edgeEventReducer";
import {
  BUILTIN_ZEROCLAW_ID, clearThreadDraft, extractMentions, formatHarnessAgentName,
  readPinnedThreadIds, readPreferredEngine, readThreadDraft, resolveDefaultEngineSelection,
  sortAvailableHarnesses, togglePinnedThreadId, writePinnedThreadIds, writePreferredEngine,
  writeThreadDraft,
} from "./engineSelection";
import { animateAgentLayout } from "./motionPresets";
import type { StreamStage } from "./StreamStatusStrip";
import type { ThreadSearchHit } from "./ThreadSearchHitList";
import {
  cycleNextEffort, dequeueFollowUp, enqueueFollowUp, getSupportedEffortLevels,
  type QueuedMessageItem, removeQueuedFollowUp, resolveDefaultGatewayModel, syncEffortForModel,
} from "./zcodeChatModel";

export * from "./edgeEventReducer";
export * from "./engineSelection";

export type InspectorTab = "preview" | "diff" | "terminal" | "worktrees";
export interface DiffFileEntry { path: string; kind: "staged" | "modified" | "untracked"; status?: string; }
export interface AgentAttachmentItem {
  id: string; name: string; sizeBytes?: number; kind?: "image" | "pdf" | "code" | "file";
  uploading?: boolean; uri?: string; localPath?: string;
}

export interface AgentWorkbenchStore {
  conversations: Signal<ConversationItem[]>; activeConversationId: Signal<string>;
  bots: Signal<BotItem[]>; selectedEngineId: Signal<string>; harnesses: Signal<HarnessAgentInfo[]>;
  gatewayModels: Signal<GatewayModelItem[]>; selectedModelId: Signal<string | null>;
  recentModelIds: Signal<string[]>; reasoningEffort: Signal<ReasoningEffortLevel>;
  queuedMessages: Signal<QueuedMessageItem[]>; contextUsedTokens: Signal<number>;
  messages: Signal<ChatMessage[]>; pendingPermissions: Signal<PendingPermissionRequest[]>;
  serverApprovals: Signal<ApprovalItem[]>; streaming: Signal<boolean>; activeRunId: Signal<string | null>;
  repoRoot: Signal<string>; terminalCwd: Signal<string>; gitStatus: Signal<GitStatusInfo | null>;
  selectedDiffPath: Signal<string | null>; diffThreadId: Signal<string | null>;
  worktrees: Signal<WorktreeInfo[]>; activeWorktreeThreadId: Signal<string | null>;
  diffPatch: Signal<string>; diffLayout: Signal<"split" | "unified">;
  diffStats: Signal<{ added: number; deleted: number }>;
  fallbackProfiles: Signal<FallbackProfile[]>; usageLimits: Signal<UsageLimitInfo[]>;
  voiceDictationActive: Signal<boolean>;
  voiceDictationTranscript: Signal<{ seq: number; text: string } | null>;
  threadError: Signal<string | null>; inspectorOpen: Signal<boolean>; inspectorTab: Signal<InspectorTab>;
  loadingThreads: Signal<boolean>; loadingDiff: Signal<boolean>; loadingWorktrees: Signal<boolean>;
  attachments: Signal<AgentAttachmentItem[]>; workspaceMentions: Signal<MentionCandidate[]>;
  previewAsset: Signal<PreviewAssetItem | null>; previewLoading: Signal<boolean>;
  previewError: Signal<string | null>; pinnedThreadIds: Signal<string[]>;
  activeDraft: Signal<string>; streamStartedAt: Signal<number | null>;
  invertedMessages: Accessor<ChatMessage[]>; activeConversation: Accessor<ConversationItem | null>;
  availableHarnesses: Accessor<HarnessAgentInfo[]>; selectedModel: Accessor<GatewayModelItem | null>;
  supportedEffortLevels: Accessor<ReasoningEffortLevel[]>; selectedEngineLabel: Accessor<string>;
  diffFiles: Accessor<DiffFileEntry[]>; compactions: Accessor<CompactionRecord[]>;
  streamStage: Accessor<StreamStage>; activeToolName: Accessor<string | null>;
  loadAll(): Promise<void>; loadThreads(): Promise<void>; loadGatewayModels(): Promise<void>;
  loadWorkspaceMentions(): Promise<void>; selectGatewayModel(model: GatewayModelItem): void;
  selectEngine(engineId: string): void; cycleReasoningEffort(): void;
  enqueueMessage(promptText: string): void; removeQueuedMessage(id: string): void;
  selectConversation(id: string): Promise<void>;
  createNewThread(title?: string): Promise<ConversationItem | null>;
  renameThread(id: string, title: string): Promise<void>; deleteThread(id: string): void;
  sendPrompt(promptText: string): Promise<void>; steerActiveRun(promptText: string): Promise<void>;
  cancelActiveRun(): Promise<void>;
  respondPermission(requestId: string, decision: PermissionDecision): Promise<void>;
  decideServerApproval(approval: ApprovalItem, decision: "approved" | "rejected"): Promise<void>;
  toggleVoiceDictation(): Promise<void>;
  dispatchVoiceDictation(transcript: string): Promise<string | null>;
  onVoiceTranscript(listener: (text: string) => void): () => void;
  loadWorktrees(): Promise<void>; createWorktree(threadId: string, baseRef?: string): Promise<void>;
  loadDiff(threadId?: string | null, filePath?: string | null): Promise<void>;
  cleanupWorktree(threadId: string, force?: boolean): Promise<void>;
  openWorktreeInTerminal(worktreePath: string): void; loadLimitsAndFallback(): Promise<void>;
  handleEdgeEvent(ev: EdgeEventEnvelope): void;
  pickAndAttachLocalFile(): Promise<AgentAttachmentItem | null>;
  addAttachmentPaths(paths: string[]): Promise<void>;
  addAttachmentFiles(files: { name?: string; size?: number; type?: string }[]): void;
  removeAttachment(id: string): void; clearAttachments(): void;
  openFdbAssetPreview(ref: FdbResourceRef): Promise<void>;
  refreshAssetPreview(): Promise<void>; openPreviewInWorkspace(): void;
  editMessageAndResend(messageId: string, nextContent: string): Promise<void>;
  regenerateLastReply(assistantMessageId?: string): Promise<void>;
  compactActiveConversation(): Promise<CompactionRecord | null>;
  togglePinThread(id: string): void; setActiveDraft(text: string): void;
  searchThreadsAndMessages(query: string): Promise<ThreadSearchHit[]>;
  exportActiveConversationMarkdown(): Promise<string>;
  acceptCurrentDiff(): Promise<void>; rejectCurrentDiff(): Promise<void>;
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
  } catch { /* ignore headless clipboard unavailability */ }
}
function buildCompactionSummary(regular: readonly ChatMessage[], isEn: boolean): string {
  const samples = regular.slice(-4).map((m) => {
    const snippet = m.content.replace(/\s+/g, " ").trim().slice(0, 56);
    return snippet ? `${m.role === "user" ? (isEn ? "Q" : "问") : (isEn ? "A" : "答")}: ${snippet}` : "";
  }).filter(Boolean);
  return samples.length > 0
    ? samples.join(" · ")
    : isEn ? `Compacted ${regular.length} earlier messages.` : `已整理 ${regular.length} 条历史消息。`;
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
  const conversations = signal<ConversationItem[]>([]), activeConversationId = signal<string>(activeRouteParams().conversationId ?? "");
  const bots = signal<BotItem[]>([]), harnesses = signal<HarnessAgentInfo[]>([]);
  const selectedEngineId = signal<string>("space:default"), preferredEngineId = signal<string | null>(null);
  const gatewayModels = signal<GatewayModelItem[]>([]), selectedModelId = signal<string | null>(null);
  const recentModelIds = signal<string[]>([]), reasoningEffort = signal<ReasoningEffortLevel>(defaultReasoningEffort());
  const queuedMessages = signal<QueuedMessageItem[]>([]), contextUsedTokens = signal<number>(0);
  const messages = signal<ChatMessage[]>([]), pendingPermissions = signal<PendingPermissionRequest[]>([]);
  const serverApprovals = signal<ApprovalItem[]>([]), streaming = signal<boolean>(false);
  const activeRunId = signal<string | null>(null), repoRoot = signal<string>(""), terminalCwd = signal<string>("");
  const gitStatus = signal<GitStatusInfo | null>(null), selectedDiffPath = signal<string | null>(null);
  const diffThreadId = signal<string | null>(null), worktrees = signal<WorktreeInfo[]>([]);
  const activeWorktreeThreadId = signal<string | null>(null), diffPatch = signal<string>("");
  const diffLayout = signal<"split" | "unified">("split"), diffStats = signal<{ added: number; deleted: number }>({ added: 0, deleted: 0 });
  const fallbackProfiles = signal<FallbackProfile[]>([]), usageLimits = signal<UsageLimitInfo[]>([]);
  const voiceDictationActive = signal<boolean>(false), voiceDictationTranscript = signal<{ seq: number; text: string } | null>(null);
  const threadError = signal<string | null>(null), inspectorOpen = globalInspectorOpen, inspectorTab = signal<InspectorTab>("diff");
  const loadingThreads = signal<boolean>(false), loadingDiff = signal<boolean>(false), loadingWorktrees = signal<boolean>(false);
  const attachments = signal<AgentAttachmentItem[]>([]), workspaceMentions = signal<MentionCandidate[]>([]);
  const previewAsset = signal<PreviewAssetItem | null>(null), previewLoading = signal<boolean>(false), previewError = signal<string | null>(null);
  const pinnedThreadIds = signal<string[]>([]), activeDraft = signal<string>(""), streamStartedAt = signal<number | null>(null);
  let streamAbort: AbortController | null = null, activeRunConversationId: string | null = null, engineTouched = false;
  let voiceSeq = 0, previewSeq = 0, lastPreviewRef: FdbResourceRef | null = null, lastDispatchedPrompt = "", lastDispatchedAt = 0;
  const voiceTranscriptListeners = new Set<(text: string) => void>();
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const localTranscripts = new Map<string, ChatMessage[]>();
  const draftCache = new Map<string, string>();
  const isEn = () => resolvedLocale() === "en";
  const failToast = (title: string, err: unknown) =>
    pushToast({ title, description: errorMessage(err), severity: "danger" });
  const patchMsg = (id: string, fn: (m: ChatMessage) => ChatMessage) =>
    messages.update((list) => list.map((m) => (m.id === id ? fn(m) : m)));

  const emitVoiceTranscript = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    voiceSeq += 1;
    voiceDictationTranscript.set({ seq: voiceSeq, text: clean });
    for (const listener of voiceTranscriptListeners) listener(clean);
  };
  const onVoiceTranscript = (listener: (text: string) => void): (() => void) => {
    voiceTranscriptListeners.add(listener);
    return () => { voiceTranscriptListeners.delete(listener); };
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
  const availableHarnesses = computed<HarnessAgentInfo[]>(() => sortAvailableHarnesses(harnesses(), preferredEngineId()));
  const selectedModel = computed<GatewayModelItem | null>(() => {
    const id = selectedModelId();
    return id ? gatewayModels().find((m) => m.id === id) ?? null : null;
  });
  const supportedEffortLevels = computed<ReasoningEffortLevel[]>(() => {
    if (selectedEngineId().startsWith("harness:")) return ["off", "low", "medium", "high"];
    const model = selectedModel();
    return model ? getSupportedEffortLevels(model) : gatewayModels().length > 0 ? [] : ["off", "low", "medium", "high"];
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
      return matched ? formatHarnessAgentName(matched) : agentId.toLowerCase() === BUILTIN_ZEROCLAW_ID ? "FDBase 内置" : agentId;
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
      for (let j = calls.length - 1; j >= 0; j -= 1) if (calls[j].status === "running") return calls[j].name;
      if (!m.streaming) break;
    }
    return null;
  });
  const streamStage = computed<StreamStage>(() => {
    if (!streaming()) return queuedMessages().length > 0 ? "queued" : "responding";
    if (activeToolName()) return "tooling";
    const last = messages()[messages().length - 1];
    return last && last.role === "assistant" && last.thinking && !last.thinking_done && !last.content ? "thinking" : "responding";
  });
  const diffFiles = computed<DiffFileEntry[]>(() => {
    const st = gitStatus();
    if (!st || !st.isGitRepo) return [];
    const seen = new Set<string>(), out: DiffFileEntry[] = [];
    const pushBucket = (rawList: unknown[], kind: DiffFileEntry["kind"], fallback: string) => {
      for (const raw of rawList) {
        const path = typeof raw === "string" ? raw : raw && typeof raw === "object" && "path" in raw ? String((raw as { path?: unknown }).path ?? "") : "";
        const status = raw && typeof raw === "object" && "status" in raw && typeof (raw as { status?: unknown }).status === "string" ? (raw as { status: string }).status : fallback;
        if (path.trim() && !seen.has(path)) { seen.add(path); out.push({ path, kind, status }); }
      }
    };
    pushBucket((st.staged ?? []) as unknown[], "staged", "S");
    pushBucket((st.unstaged ?? []) as unknown[], "modified", "M");
    pushBucket((st.untracked ?? []) as unknown[], "untracked", "U");
    return out;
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
    } catch { /* keep existing catalog if unavailable */ }
  };

  const loadWorkspaceMentions = async () => {
    const spaceId = activeSpaceId();
    if (!spaceId) { workspaceMentions.set([]); return; }
    const [wsRes, kbRes, tblRes] = await Promise.all([
      apiClient.listWorkspaceNodes(spaceId).catch(() => ({ nodes: [] })),
      apiClient.listKbTree(spaceId).catch(() => ({ nodes: [] })),
      apiClient.listTables(spaceId).catch(() => ({ tables: [] })),
    ]);
    const seenUri = new Set<string>();
    const out: MentionCandidate[] = [];
    const add = (kind: FdbResourceKind, id: string, title: string, uriHint?: string, subtitle?: string) => {
      const uri = (uriHint ? extractFdbResourceRefs(uriHint)[0]?.uri : undefined) ?? `fdb://${kind}/${id}`;
      if (!id || seenUri.has(uri)) return;
      seenUri.add(uri);
      out.push({ id: uri, group: "workspace", slug: makeSlug(title, id), label: title.trim() || id, subtitle: subtitle ?? kind, resourceKind: kind, insertText: `${uri} ` });
    };
    for (const n of wsRes.nodes) {
      if (!n.archived_at && (n.node_kind === "page" || n.node_kind === "table" || n.node_kind === "file")) add(n.node_kind as FdbResourceKind, n.id, n.title_cache, n.target_uri);
    }
    for (const kb of kbRes.nodes) if (kb.kind === "page" || kb.kind === "file") add(kb.kind, kb.id, kb.title);
    for (const tbl of tblRes.tables) add("table", tbl.id, tbl.name, undefined, tbl.description ?? "table");
    workspaceMentions.set(out);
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
      if (!disposed) {
        void loadGatewayModels();
      }
    });
  });

  const selectGatewayModel = (model: GatewayModelItem) => {
    engineTouched = true; writePreferredEngine("space:default");
    batch(() => {
      preferredEngineId.set("space:default"); selectedEngineId.set("space:default"); selectedModelId.set(model.id);
      recentModelIds.update((prev) => [model.id, ...prev.filter((id) => id !== model.id)].slice(0, 5));
      reasoningEffort.set(syncEffortForModel(model, reasoningEffort()));
    });
  };
  const selectEngine = (engineId: string) => {
    engineTouched = true; writePreferredEngine(engineId);
    batch(() => { preferredEngineId.set(engineId); selectedEngineId.set(engineId); if (engineId === "space:default") selectedModelId.set(null); });
  };
  const cycleReasoningEffort = () => { const s = supportedEffortLevels(); if (s.length > 0) reasoningEffort.set(cycleNextEffort(s, reasoningEffort())); };
  const enqueueMessage = (promptText: string) => { const trimmed = promptText.trim(); if (trimmed) queuedMessages.update((p) => enqueueFollowUp(p, trimmed)); };
  const removeQueuedMessage = (id: string) => queuedMessages.update((p) => removeQueuedFollowUp(p, id));
  const drainNextQueuedMessage = () => {
    if (streaming()) return;
    const { next, rest } = dequeueFollowUp(queuedMessages());
    if (!next) return;
    queuedMessages.set(rest);
    queueMicrotask(() => { void sendPrompt(next.text); });
  };
  const setActiveDraft = (text: string) => {
    activeDraft.set(text);
    const convId = activeConversationId();
    if (!convId) return;
    if (text.trim()) draftCache.set(convId, text); else draftCache.delete(convId);
    void writeThreadDraft(convId, text);
  };
  const togglePinThread = (id: string) => { const next = togglePinnedThreadId(pinnedThreadIds(), id); pinnedThreadIds.set(next); void writePinnedThreadIds(next); };

  const selectConversation = async (id: string) => {
    activeConversationId.set(id);
    conversations.update((list) => list.map((c) => (c.id === id ? { ...c, unread: false } : c)));
    if (!id) { batch(() => { messages.set([]); activeDraft.set(""); }); return; }
    const cachedDraft = draftCache.get(id);
    if (cachedDraft !== undefined) activeDraft.set(cachedDraft);
    const cachedLocal = localTranscripts.get(id);
    const [serverRes, compactionRes, persistedLocal, persistedDraft] = await Promise.all([
      apiClient.listMessages(id).catch(() => ({ messages: [] as ChatMessage[] })),
      apiClient.listCompactions(id).catch(() => ({ compactions: [] })),
      cachedLocal !== undefined ? Promise.resolve(cachedLocal) : readPersistedTranscript(id),
      cachedDraft !== undefined ? Promise.resolve(cachedDraft) : readThreadDraft(id),
    ]);
    if (cachedLocal === undefined && persistedLocal.length > 0) localTranscripts.set(id, persistedLocal);
    if (cachedDraft === undefined && persistedDraft) draftCache.set(id, persistedDraft);
    if (activeConversationId() !== id) return;
    const serverCompactionMsgs = (compactionRes.compactions ?? []).map((c, idx) =>
      encodeServerCompactionMessage(id, c, idx),
    );
    const merged = mergeConversationMessages(
      [...serverCompactionMsgs, ...serverRes.messages],
      persistedLocal,
    );
    localTranscripts.set(id, merged);
    batch(() => { messages.set(merged); activeDraft.set(persistedDraft); });
  };

  const loadThreads = async () => {
    loadingThreads.set(true);
    try {
      const spaceId = activeSpaceId();
      const [convRes, botRes, harnessList, approvalsRes, trustedFolders, savedPreferred, savedPinned] = await Promise.all([
        apiClient.listConversations(spaceId).catch(() => ({ conversations: [] as ConversationItem[] })),
        apiClient.listBots(spaceId).catch(() => ({ bots: [] as BotItem[] })),
        nativeBridge.harnessRegistry().catch(() => [] as HarnessAgentInfo[]),
        apiClient.listApprovals(spaceId).catch(() => ({ approvals: [] as ApprovalItem[] })),
        nativeBridge.trustList().catch(() => []),
        readPreferredEngine(),
        readPinnedThreadIds(),
      ]);
      const nextRepoRoot = repoRoot() || trustedFolders[0]?.path || "";
      const effectivePreferred = preferredEngineId() ?? savedPreferred;
      const nextEngine = resolveDefaultEngineSelection({
        harnesses: harnessList, hasLocalWorkspace: Boolean(nextRepoRoot.trim()),
        preferredEngineId: effectivePreferred, currentEngineId: selectedEngineId(), userTouched: engineTouched,
      });
      batch(() => {
        conversations.set(convRes.conversations); bots.set(botRes.bots); harnesses.set(harnessList);
        serverApprovals.set(approvalsRes.approvals.filter((a) => a.status === "pending"));
        pinnedThreadIds.set(savedPinned);
        if (!repoRoot() && trustedFolders.length > 0) {
          repoRoot.set(trustedFolders[0].path);
          if (!terminalCwd()) terminalCwd.set(trustedFolders[0].path);
        }
        if (effectivePreferred !== preferredEngineId()) preferredEngineId.set(effectivePreferred);
        if (nextEngine !== selectedEngineId()) selectedEngineId.set(nextEngine);
      });
      const paramId = activeRouteParams().conversationId;
      const targetId =
        paramId && convRes.conversations.some((c) => c.id === paramId) ? paramId
          : convRes.conversations.some((c) => c.id === activeConversationId()) ? activeConversationId()
            : convRes.conversations[0]?.id ?? "";
      if (targetId && (targetId !== activeConversationId() || messages().length === 0)) await selectConversation(targetId);
    } finally { loadingThreads.set(false); }
  };

  const createNewThread = async (title?: string): Promise<ConversationItem | null> => {
    const label = title?.trim() || t("common.newConversation");
    threadError.set(null);
    try {
      const created = await apiClient.createConversation(activeSpaceId(), { title: label });
      animateAgentLayout(160);
      batch(() => { conversations.update((list) => [created, ...list]); activeConversationId.set(created.id); messages.set([]); activeDraft.set(""); });
      return created;
    } catch (err) { threadError.set(errorMessage(err)); failToast(t("agent.err.createThreadFailed"), err); return null; }
  };
  const renameThread = async (id: string, title: string) => {
    const clean = title.trim();
    if (!clean) return;
    const prev = conversations();
    conversations.update((list) => list.map((c) => (c.id === id ? { ...c, title: clean } : c)));
    try {
      const updated = await apiClient.updateConversation(id, { title: clean });
      conversations.update((list) => list.map((c) => (c.id === id ? { ...c, ...updated } : c)));
    } catch { if (prev.length === 0) conversations.set(prev); }
  };
  const deleteThread = (id: string) => {
    const target = conversations().find((c) => c.id === id);
    if (!target) return;
    const prevList = conversations(), prevActive = activeConversationId(), prevMessages = messages();
    const remaining = prevList.filter((c) => c.id !== id);
    animateAgentLayout(160);
    batch(() => { conversations.set(remaining); if (prevActive === id) { activeConversationId.set(remaining[0]?.id ?? ""); messages.set([]); } });
    const existingTimer = pendingDeleteTimers.get(id);
    if (existingTimer) clearTimeout(existingTimer);
    pendingDeleteTimers.set(id, setTimeout(() => {
      pendingDeleteTimers.delete(id); localTranscripts.delete(id); draftCache.delete(id);
      clearPersistedTranscript(id); void clearThreadDraft(id); void apiClient.deleteConversation(id).catch(() => undefined);
    }, 5500));
    toastUndo(t("pages.deletedToast", { title: target.title }), () => {
      const pending = pendingDeleteTimers.get(id);
      if (pending) { clearTimeout(pending); pendingDeleteTimers.delete(id); }
      animateAgentLayout(160);
      batch(() => { conversations.set(prevList); activeConversationId.set(prevActive); messages.set(prevMessages); });
    });
    if (activeConversationId() && activeConversationId() !== prevActive) void selectConversation(activeConversationId());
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
    try { picked = await FileDialog.openFile(); } catch (err) {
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

  const removeAttachment = (id: string) => attachments.update((list) => list.filter((item) => item.id !== id));
  const clearAttachments = () => attachments.set([]);

  const sendPrompt = async (promptText: string) => {
    const trimmed = promptText.trim();
    const pendingAttachments = attachments();
    if (!trimmed && pendingAttachments.length === 0) return;
    const titleSeed = trimmed || pendingAttachments[0]?.name || "";
    let convId = activeConversationId();
    if (!convId) {
      const created = await createNewThread(deriveAutoConversationTitle(titleSeed) || titleSeed.slice(0, 28));
      if (!created) return;
      convId = created.id;
    } else {
      const cur = conversations().find((c) => c.id === convId);
      if (cur && isDefaultConversationTitle(cur.title)) {
        const autoTitle = deriveAutoConversationTitle(titleSeed);
        if (autoTitle) {
          conversations.update((list) => list.map((c) => (c.id === convId ? { ...c, title: autoTitle } : c)));
          void apiClient.updateConversation(convId, { title: autoTitle }).catch(() => undefined);
        }
      }
    }

    const msgAttachments: ChatMessageAttachment[] = pendingAttachments.map((a) => ({
      id: a.id, name: a.name, ...(a.sizeBytes !== undefined ? { size_bytes: a.sizeBytes } : {}), ...(a.uri ? { uri: a.uri } : {}),
    }));
    const refSet = new Set<string>(extractFdbResourceRefs(trimmed).map((r) => r.uri));
    for (const a of pendingAttachments) if (a.uri) refSet.add(a.uri);
    const workspaceRefs = [...refSet];
    const mentions = extractMentions(trimmed);
    const nowIso = new Date().toISOString();
    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`, conversation_id: convId, role: "user", content: trimmed, created_at: nowIso,
      ...(msgAttachments.length > 0 ? { attachments: msgAttachments } : {}),
      ...(workspaceRefs.length > 0 ? { workspace_refs: workspaceRefs } : {}),
    };
    const assistantId = `asst-${Date.now() + 1}`;
    const engine = selectedEngineId();
    const isLocalHarness = engine.startsWith("harness:");
    const agentId = isLocalHarness ? engine.slice("harness:".length) : engine;
    const placeholder: ChatMessage = {
      id: assistantId, conversation_id: convId, role: "assistant", bot_name: selectedEngineLabel(),
      content: "", streaming: true, tool_calls: [], created_at: nowIso,
    };
    draftCache.delete(convId);
    void clearThreadDraft(convId);
    batch(() => {
      if (pendingAttachments.length > 0) attachments.set([]);
      activeDraft.set(""); messages.update((list) => [...list, userMsg, placeholder]);
      streaming.set(true); streamStartedAt.set(Date.now());
    });

    if (isLocalHarness) {
      activeRunConversationId = convId;
      persistLocalMessages(convId, messages());
      const suffix = pendingAttachments.length > 0
        ? `\n\n${pendingAttachments.map((a) => `[Attachment: ${a.name} (${a.uri ?? a.localPath ?? a.id})]`).join("\n")}` : "";
      try {
        const res = await nativeBridge.runStart({
          agentId, prompt: `${trimmed}${suffix}`.trim(), cwd: repoRoot().trim() || ".",
          threadId: activeWorktreeThreadId() ?? convId, conversationId: convId,
          serverId: activeServerId() || undefined, model: selectedModelId() || undefined,
        });
        activeRunId.set(res.runId);
      } catch (err) {
        const msg = errorMessage(err);
        const failed = messages().map((m) => (m.id === assistantId ? { ...m, streaming: false, content: t("agent.err.engineStartInline", { msg }) } : m));
        batch(() => { messages.set(failed); streaming.set(false); streamStartedAt.set(null); activeRunId.set(null); });
        activeRunConversationId = null;
        persistLocalMessages(convId, failed);
        failToast(t("agent.err.engineStartToast"), err);
      }
      return;
    }

    streamAbort?.abort();
    streamAbort = new AbortController();
    let thinkingStartedAt: number | null = null;
    try {
      const supportedEfforts = supportedEffortLevels();
      const activeModel = selectedModel();
      await apiClient.streamChat(
        convId,
        {
          content: trimmed, bot_id: engine === "space:default" ? null : agentId, mentions,
          provider_id: activeModel?.provider_id ?? undefined, model_override: activeModel?.id ?? selectedModelId() ?? undefined,
          reasoning_effort: supportedEfforts.length > 0 ? reasoningEffort() : undefined,
          ...(msgAttachments.length > 0 ? { attachments: msgAttachments } : {}),
          ...(workspaceRefs.length > 0 ? { workspace_refs: workspaceRefs } : {}),
        },
        (ev) => {
          if (ev.type === "thinking_delta") {
            const chunk = ev.delta ?? ev.text ?? "";
            if (thinkingStartedAt === null) thinkingStartedAt = Date.now() - (ev.elapsed_ms ?? 0);
            const elapsedMs = typeof ev.elapsed_ms === "number" && ev.elapsed_ms > 0 ? ev.elapsed_ms : Math.max(100, Date.now() - thinkingStartedAt);
            patchMsg(assistantId, (m) => ({ ...m, thinking: `${m.thinking ?? ""}${chunk}`, thinking_elapsed_ms: elapsedMs, thinking_done: false }));
          } else if (ev.type === "delta") {
            if (ev.thinking && thinkingStartedAt === null) thinkingStartedAt = Date.now();
            const elapsedMs = thinkingStartedAt !== null ? Math.max(100, Date.now() - thinkingStartedAt) : undefined;
            patchMsg(assistantId, (m) => ({
              ...m, content: `${m.content}${ev.text}`, thinking: ev.thinking ? `${m.thinking ?? ""}${ev.thinking}` : m.thinking,
              thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms, thinking_done: Boolean(ev.text) && Boolean(m.thinking || ev.thinking) ? true : m.thinking_done,
            }));
          } else if (ev.type === "tool_started") {
            patchMsg(assistantId, (m) => ({ ...m, tool_calls: [...(m.tool_calls ?? []), { ...ev.tool, started_at: ev.tool.started_at ?? Date.now() }] }));
          } else if (ev.type === "tool_completed") {
            patchMsg(assistantId, (m) => ({
              ...m,
              tool_calls: (m.tool_calls ?? []).map((tc) => tc.id === ev.tool.id ? { ...tc, ...ev.tool, duration_ms: ev.tool.duration_ms ?? (tc.started_at ? Math.max(1, Date.now() - tc.started_at) : tc.duration_ms) } : tc),
            }));
          } else if (ev.type === "approval_required") {
            patchMsg(assistantId, (m) => ({ ...m, approval: ev.approval }));
            pushNotification({ title: ev.approval.title, body: ev.approval.tool_name, severity: "needs-you", category: "approvals", route: "agent", params: { conversationId: convId } });
          } else if (ev.type === "compaction") {
            const next = appendCompactionRecord(messages(), { conversationId: convId, summary: ev.summary ?? "", compactedCount: ev.compacted_count, createdAt: ev.created_at });
            messages.set(next.messages);
            persistLocalMessages(convId, next.messages);
          } else if (ev.type === "completed") {
            const elapsedMs = thinkingStartedAt !== null ? Math.max(100, Date.now() - thinkingStartedAt) : undefined;
            const totalUsed = ev.usage?.total_tokens ?? ev.usage?.input_tokens ?? ev.usage?.prompt_tokens;
            batch(() => {
              patchMsg(assistantId, (m) => ({ ...m, content: ev.message?.content ?? m.content, thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms, thinking_done: m.thinking ? true : m.thinking_done, streaming: false }));
              if (typeof totalUsed === "number" && Number.isFinite(totalUsed) && totalUsed > 0) contextUsedTokens.set(totalUsed);
              streaming.set(false); streamStartedAt.set(null);
            });
          } else if (ev.type === "error") {
            batch(() => {
              patchMsg(assistantId, (m) => ({ ...m, content: `${m.content}${t("agent.err.inlinePrefix", { msg: ev.message })}`, thinking_done: m.thinking ? true : m.thinking_done, streaming: false }));
              streaming.set(false); streamStartedAt.set(null);
            });
          }
        },
        streamAbort.signal,
      );
      localTranscripts.set(convId, messages());
      batch(() => { streaming.set(false); streamStartedAt.set(null); });
      drainNextQueuedMessage();
    } catch (err) {
      batch(() => {
        patchMsg(assistantId, (m) => ({ ...m, content: m.content || t("agent.err.connectInline", { msg: errorMessage(err) }), thinking_done: m.thinking ? true : m.thinking_done, streaming: false }));
        streaming.set(false); streamStartedAt.set(null);
      });
    }
  };

  const steerActiveRun = async (promptText: string) => {
    const trimmed = promptText.trim();
    const runId = activeRunId();
    if (!trimmed || !runId) return;
    try {
      await nativeBridge.runSteer(runId, trimmed, "append");
      const convId = activeRunConversationId ?? activeConversationId();
      const steerMsg: ChatMessage = { id: `steer-${Date.now()}`, conversation_id: convId, role: "user", content: trimmed, created_at: new Date().toISOString() };
      if (convId === activeConversationId()) { const next = [...messages(), steerMsg]; messages.set(next); persistLocalMessages(convId, next); }
      else if (convId) persistLocalMessages(convId, [...(localTranscripts.get(convId) ?? []), steerMsg]);
    } catch (err) { failToast(t("agent.err.steerFailed"), err); }
  };

  const cancelActiveRun = async () => {
    const runId = activeRunId();
    streamAbort?.abort();
    streamAbort = null;
    try {
      if (runId) await nativeBridge.runCancel(runId, "user_cancelled");
      else if (activeConversationId()) await apiClient.stopConversation(activeConversationId()).catch(() => undefined);
    } finally {
      const finishedConv = activeRunConversationId;
      activeRunConversationId = null;
      const settled = messages().map((m) => (m.streaming ? { ...m, streaming: false } : m));
      batch(() => { streaming.set(false); streamStartedAt.set(null); activeRunId.set(null); messages.set(settled); });
      if (finishedConv && finishedConv === activeConversationId()) persistLocalMessages(finishedConv, settled);
    }
  };

  const editMessageAndResend = async (messageId: string, nextContent: string) => {
    const res = truncateMessagesForEdit(messages(), messageId, nextContent);
    if (!res.found || !res.editedMessage) return;
    if (streaming()) await cancelActiveRun();
    messages.set(res.prefixMessages);
    if (activeConversationId()) persistLocalMessages(activeConversationId(), res.prefixMessages);
    await sendPrompt(res.editedMessage.content);
  };
  const regenerateLastReply = async (assistantMessageId?: string) => {
    const res = prepareMessagesForRegenerate(messages(), assistantMessageId);
    if (!res.ok || !res.prompt) return;
    if (streaming()) await cancelActiveRun();
    messages.set(res.prefixMessages);
    if (activeConversationId()) persistLocalMessages(activeConversationId(), res.prefixMessages);
    await sendPrompt(res.prompt);
  };
  const compactActiveConversation = async (): Promise<CompactionRecord | null> => {
    const convId = activeConversationId();
    const regular = messages().filter((m) => !isCompactionMessage(m));
    if (!convId || regular.length === 0) return null;
    const next = appendCompactionRecord(messages(), { conversationId: convId, summary: buildCompactionSummary(regular, isEn()), compactedCount: regular.length });
    messages.set(next.messages);
    persistLocalMessages(convId, next.messages);
    pushToast({ title: isEn() ? `Compacted ${regular.length} messages` : `已压缩 ${regular.length} 条历史消息`, severity: "neutral" });
    return next.record;
  };

  const openFdbAssetPreview = async (ref: FdbResourceRef) => {
    lastPreviewRef = ref;
    const seq = ++previewSeq;
    animateAgentLayout(180);
    batch(() => { inspectorOpen.set(true); inspectorTab.set("preview"); previewLoading.set(true); previewError.set(null); });
    try {
      let item: PreviewAssetItem;
      if (ref.kind === "page") {
        const node = await apiClient.getKbNode(ref.id);
        item = { uri: ref.uri, kind: "page", id: node.id, title: node.title || ref.id, content: node.content_markdown ?? node.excerpt ?? "", updatedAt: node.updated_at };
      } else if (ref.kind === "table") {
        const [table, recs] = await Promise.all([apiClient.getTable(ref.id), apiClient.listTableRecords(ref.id, { limit: 50 })]);
        const columns: PreviewTableColumn[] = table.fields.map((f) => ({ key: f.key, label: f.name || f.key, align: f.type === "number" ? "right" : "left" }));
        const rows: PreviewTableRow[] = recs.records.map((r) => {
          const row: PreviewTableRow = {};
          for (const [k, v] of Object.entries(r.cells ?? {})) row[k] = Array.isArray(v) ? v.join(", ") : v;
          return row;
        });
        item = { uri: ref.uri, kind: "table", id: table.id, title: table.name || ref.id, subtitle: table.description, columns, rows, totalRows: recs.total, updatedAt: table.updated_at };
      } else {
        const node = await apiClient.getKbNode(ref.id);
        const ext = extractFileExt(node.title || "");
        const isCode = CODE_EXTS.has(ext) || Boolean(node.mime_type?.startsWith("text/"));
        const content = isCode ? await apiClient.fetchKbFileText(ref.id).catch(() => node.content_markdown ?? node.excerpt ?? "") : node.content_markdown ?? node.excerpt ?? "";
        item = { uri: ref.uri, kind: isCode ? "code" : "file", id: node.id, title: node.title || ref.id, subtitle: node.mime_type ?? null, content, language: ext || null, sizeBytes: node.size_bytes ?? null, updatedAt: node.updated_at };
      }
      if (seq === previewSeq) batch(() => { previewAsset.set(item); previewLoading.set(false); previewError.set(null); });
    } catch (err) {
      if (seq !== previewSeq) return;
      batch(() => { previewLoading.set(false); previewError.set(errorMessage(err)); });
      failToast(isEn() ? "Failed to load asset preview" : "加载资产预览失败", err);
    }
  };
  const refreshAssetPreview = async () => { if (lastPreviewRef) await openFdbAssetPreview(lastPreviewRef); };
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
    const lower = q.toLowerCase(), convById = new Map(conversations().map((c) => [c.id, c])), hits: ThreadSearchHit[] = [], seen = new Set<string>(), seenSnippets = new Set<string>();
    const markSnippet = (convId: string, snippet?: string) => {
      const norm = snippet?.replace(/\s+/g, " ").trim().toLowerCase();
      if (norm) seenSnippets.add(`${convId}:${norm}`);
    };
    for (const c of conversations()) {
      if (c.title.toLowerCase().includes(lower)) {
        const key = `title:${c.id}`;
        seen.add(key);
        hits.push({ id: key, conversationId: c.id, conversationTitle: c.title, matchedIn: "title", updatedAt: c.updated_at });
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
        hits.push({ id: key, conversationId: convId, conversationTitle: conv?.title ?? convId, snippet, matchedIn: "message", updatedAt: m.created_at || conv?.updated_at });
      }
    };
    const activeId = activeConversationId();
    if (activeId) scan(activeId, messages());
    for (const [convId, list] of localTranscripts.entries()) if (convId !== activeId) scan(convId, list);
    const [chatMsgRes, remote] = await Promise.all([
      apiClient.searchChatMessages({ space_id: activeSpaceId(), q, limit: 20 }).catch(() => ({ hits: [], total: 0 })),
      apiClient.search(q, activeSpaceId()).catch(() => ({ items: [] })),
    ]);
    for (const item of chatMsgRes.hits ?? []) {
      const key = `msg:${item.conversation_id}:${item.message_id}`;
      const normSnippet = item.snippet?.replace(/\s+/g, " ").trim().toLowerCase();
      if (!item.conversation_id || seen.has(key) || (normSnippet && seenSnippets.has(`${item.conversation_id}:${normSnippet}`))) continue;
      seen.add(key);
      markSnippet(item.conversation_id, item.snippet);
      hits.push({
        id: key,
        conversationId: item.conversation_id,
        conversationTitle: item.conversation_title || convById.get(item.conversation_id)?.title || item.conversation_id,
        snippet: item.snippet,
        matchedIn: "message",
        updatedAt: item.created_at || convById.get(item.conversation_id)?.updated_at,
      });
    }
    for (const item of remote.items) {
      if (item.kind !== "conversation") continue;
      const convId = item.params?.conversationId ?? item.id, key = `remote:${convId}`;
      const normSnippet = item.subtitle?.replace(/\s+/g, " ").trim().toLowerCase();
      if (!convId || seen.has(`title:${convId}`) || seen.has(key) || (normSnippet && seenSnippets.has(`${convId}:${normSnippet}`))) continue;
      seen.add(key);
      markSnippet(convId, item.subtitle);
      hits.push({ id: key, conversationId: convId, conversationTitle: item.title || convById.get(convId)?.title || convId, snippet: item.subtitle, matchedIn: item.subtitle ? "message" : "title", updatedAt: convById.get(convId)?.updated_at });
    }
    return hits;
  };
  const exportActiveConversationMarkdown = async (): Promise<string> => {
    const conv = activeConversation() ?? { title: t("common.newConversation"), updated_at: new Date().toISOString() };
    const markdown = formatConversationAsMarkdown(conv, messages(), { includeThinking: false, includeToolCalls: true });
    await copyTextSafe(markdown);
    pushToast({ title: isEn() ? "Copied conversation as Markdown" : "已复制对话为 Markdown", severity: "success" });
    return markdown;
  };

  const respondPermission = async (requestId: string, decision: PermissionDecision) => {
    const target = pendingPermissions().find((p) => p.requestId === requestId);
    if (!target) return;
    pendingPermissions.update((list) => list.map((p) => (p.requestId === requestId ? { ...p, status: "submitting", error: null } : p)));
    try {
      await nativeBridge.runRespondPermission({ runId: target.runId, requestId, decision });
      animateAgentLayout(160);
      pendingPermissions.update((list) => list.map((p) => (p.requestId === requestId ? { ...p, status: decision } : p)));
    } catch (err) {
      pendingPermissions.update((list) => list.map((p) => (p.requestId === requestId ? { ...p, status: "pending", error: errorMessage(err) } : p)));
    }
  };
  const decideServerApproval = async (approval: ApprovalItem, decision: "approved" | "rejected") => {
    try {
      const updated = await apiClient.decideApproval(approval.id, decision);
      animateAgentLayout(160);
      batch(() => {
        messages.update((list) => list.map((m) => (m.approval?.id === approval.id ? { ...m, approval: updated } : m)));
        serverApprovals.update((list) => list.filter((a) => a.id !== approval.id));
      });
    } catch (err) { failToast(t("agent.err.approvalFailed"), err); }
  };

  const dispatchVoiceDictation = async (transcript: string): Promise<string | null> => {
    const clean = transcript.trim();
    if (!clean) return null;
    const engine = selectedEngineId().startsWith("harness:") ? selectedEngineId().slice("harness:".length) : undefined;
    try {
      const res = await nativeBridge.voiceDictationDispatch({ transcript: clean, cwd: repoRoot().trim() || ".", engine, threadId: activeWorktreeThreadId() ?? (activeConversationId() || undefined) });
      if (!res.accepted || !res.prompt) return null;
      lastDispatchedPrompt = res.prompt; lastDispatchedAt = Date.now();
      emitVoiceTranscript(res.prompt);
      return res.prompt;
    } catch (err) { failToast(t("agent.voice.dispatchFailed"), err); return null; }
  };
  const toggleVoiceDictation = async () => {
    if (voiceDictationActive()) {
      try {
        const stopped = await nativeBridge.audioStop();
        const text = stopped && typeof (stopped as unknown as Record<string, unknown>).transcript === "string" ? String((stopped as unknown as Record<string, unknown>).transcript).trim() : "";
        if (text) await dispatchVoiceDictation(text);
      } finally { batch(() => { voiceDictationActive.set(false); activeRecording.set(false); }); }
      return;
    }
    try {
      const st = await nativeBridge.voiceDictationStatus();
      if (!st.available || !st.readyForDispatch) { pushToast({ title: t("agent.voiceStartA11y"), description: t("agent.voice.unavailable"), severity: "warning" }); return; }
    } catch { pushToast({ title: t("agent.voiceStartA11y"), description: t("agent.voice.unavailable"), severity: "warning" }); return; }
    try {
      await nativeBridge.audioStart({ mode: "mic", consentMode: "explicit_banner", enableCrossMeetingVoiceprint: false });
      batch(() => { voiceDictationActive.set(true); activeRecording.set(true); });
    } catch (err) { failToast(t("agent.err.micFailed"), err); }
  };

  const loadWorktrees = async () => {
    const root = repoRoot().trim();
    if (!root) { worktrees.set([]); return; }
    loadingWorktrees.set(true);
    try { worktrees.set(await nativeBridge.worktreeList(root)); } catch { /* keep current list */ } finally { loadingWorktrees.set(false); }
  };
  const createWorktree = async (threadId: string, baseRef?: string) => {
    const cleanId = threadId.trim(), root = repoRoot().trim();
    if (!cleanId || !root) return;
    try {
      const created = await nativeBridge.worktreeCreate({ repoRoot: root, threadId: cleanId, baseRef: baseRef?.trim() || undefined });
      animateAgentLayout(160);
      batch(() => { worktrees.update((list) => [created, ...list.filter((w) => w.threadId !== created.threadId)]); activeWorktreeThreadId.set(created.threadId); });
    } catch (err) { failToast(t("agent.err.createWorktreeFailed"), err); }
  };
  const loadDiff = async (threadId?: string | null, filePath?: string | null) => {
    const root = repoRoot().trim();
    if (!root) { batch(() => { gitStatus.set(null); diffPatch.set(""); diffStats.set({ added: 0, deleted: 0 }); }); return; }
    const targetThread = threadId !== undefined ? threadId : diffThreadId();
    const targetFile = filePath !== undefined ? filePath : selectedDiffPath();
    batch(() => { diffThreadId.set(targetThread); selectedDiffPath.set(targetFile); loadingDiff.set(true); });
    try {
      if (!targetThread) {
        const [st, diff] = await Promise.all([nativeBridge.gitStatus(root).catch(() => null), nativeBridge.gitDiff(root, targetFile ? { path: targetFile } : undefined)]);
        batch(() => { if (st) gitStatus.set(st); diffPatch.set(diff.patch ?? ""); diffStats.set({ added: diff.stats?.added ?? 0, deleted: diff.stats?.deleted ?? 0 }); });
        return;
      }
      const res = await nativeBridge.worktreeDiff(root, targetThread);
      batch(() => { diffPatch.set(res.patch ?? ""); diffStats.set(res.stats ?? { added: 0, deleted: 0 }); });
    } catch { batch(() => { diffPatch.set(""); diffStats.set({ added: 0, deleted: 0 }); }); } finally { loadingDiff.set(false); }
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
    } catch (err) { failToast(t("agent.err.cleanupWorktreeFailed"), err); }
  };
  const acceptCurrentDiff = async () => {
    await loadDiff();
    pushToast({ title: isEn() ? "Workspace changes accepted" : "已采纳当前工作区变更", severity: "success" });
  };
  const rejectCurrentDiff = async () => {
    const wtId = diffThreadId();
    if (wtId) {
      await cleanupWorktree(wtId, true); await loadDiff(null, null);
      pushToast({ title: isEn() ? "Worktree changes discarded" : "已清理该 Worktree 变更", severity: "neutral" });
      return;
    }
    await loadDiff();
    pushToast({ title: isEn() ? "Refreshed diff — revert main workspace in Terminal" : "已刷新差异，主工作区回退请在终端执行 git restore", severity: "warning" });
  };
  const openWorktreeInTerminal = (worktreePath: string) => { animateAgentLayout(180); batch(() => { terminalCwd.set(worktreePath); inspectorTab.set("terminal"); inspectorOpen.set(true); }); };
  const loadLimitsAndFallback = async () => {
    const [profiles, limits] = await Promise.all([nativeBridge.fallbackStatus().catch(() => [] as FallbackProfile[]), nativeBridge.usageLimits().catch(() => [] as UsageLimitInfo[])]);
    batch(() => { fallbackProfiles.set(profiles); usageLimits.set(limits); });
  };
  const handleEdgeEvent = (ev: EdgeEventEnvelope) => {
    if (ev.event_type === "voice_dictation_transcript" || ev.event_type === "asr_transcript") {
      const raw = String(ev.payload?.transcript ?? ev.payload?.text ?? "").trim();
      if (raw) void dispatchVoiceDictation(raw);
      return;
    }
    if (ev.event_type === "voice_dictation_dispatched") {
      const prompt = String(ev.payload?.prompt ?? ev.payload?.transcript ?? "").trim();
      if (prompt && !(prompt === lastDispatchedPrompt && Date.now() - lastDispatchedAt < 500)) emitVoiceTranscript(prompt);
      return;
    }
    const payloadConvId = typeof ev.payload?.conversationId === "string" && ev.payload.conversationId.trim() ? ev.payload.conversationId.trim() : "";
    const targetConvId = payloadConvId || activeRunConversationId || activeConversationId();
    const isActiveConv = !targetConvId || targetConvId === activeConversationId();
    const baseMessages = isActiveConv ? messages() : (localTranscripts.get(targetConvId) ?? []);
    const applied = applyEdgeEventToMessages(baseMessages, pendingPermissions(), ev, targetConvId);
    batch(() => {
      if (applied.messages !== baseMessages) {
        if (isActiveConv) messages.set(applied.messages);
        if (targetConvId) persistLocalMessages(targetConvId, applied.messages);
      }
      if (applied.permissions !== pendingPermissions()) pendingPermissions.set(applied.permissions);
      if (applied.diffPatch) diffPatch.set(applied.diffPatch);
      if (applied.finished) { streaming.set(false); streamStartedAt.set(null); activeRunId.set(null); activeRunConversationId = null; }
    });
    if (applied.finished) drainNextQueuedMessage();
    if (applied.fallbackNotice) {
      pushToast({ title: t("agent.fallback.switched", { from: applied.fallbackNotice.fromEngine || "primary", to: applied.fallbackNotice.toEngine || "fallback" }), description: applied.fallbackNotice.reason || undefined, severity: "warning" });
      void loadLimitsAndFallback();
    } else if (applied.usageUpdated) void loadLimitsAndFallback();
  };
  const dispose = () => {
    disposed = true;
    if (typeof stopAiConfigEffect === "function") {
      (stopAiConfigEffect as () => void)();
    }
    streamAbort?.abort();
    streamAbort = null;
    voiceTranscriptListeners.clear();
    for (const timer of pendingDeleteTimers.values()) clearTimeout(timer);
    pendingDeleteTimers.clear();
  };
  const loadAll = async () => {
    void dataRefreshTick();
    await Promise.all([loadThreads(), loadGatewayModels(), loadLimitsAndFallback(), loadWorkspaceMentions()]);
    if (repoRoot()) await Promise.all([loadWorktrees(), loadDiff()]);
  };

  return {
    conversations, activeConversationId, bots, selectedEngineId, harnesses, gatewayModels,
    selectedModelId, recentModelIds, reasoningEffort, queuedMessages, contextUsedTokens,
    messages, pendingPermissions, serverApprovals, streaming, activeRunId, repoRoot, terminalCwd,
    gitStatus, selectedDiffPath, diffThreadId, worktrees, activeWorktreeThreadId, diffPatch,
    diffLayout, diffStats, fallbackProfiles, usageLimits, voiceDictationActive,
    voiceDictationTranscript, threadError, inspectorOpen, inspectorTab, loadingThreads,
    loadingDiff, loadingWorktrees, attachments, workspaceMentions, previewAsset, previewLoading,
    previewError, pinnedThreadIds, activeDraft, streamStartedAt,
    invertedMessages, activeConversation, availableHarnesses, selectedModel, supportedEffortLevels,
    selectedEngineLabel, diffFiles, compactions, streamStage, activeToolName,
    loadAll, loadThreads, loadGatewayModels, loadWorkspaceMentions, selectGatewayModel, selectEngine,
    cycleReasoningEffort, enqueueMessage, removeQueuedMessage, selectConversation, createNewThread,
    renameThread, deleteThread, sendPrompt, steerActiveRun, cancelActiveRun, respondPermission,
    decideServerApproval, toggleVoiceDictation, dispatchVoiceDictation, onVoiceTranscript,
    loadWorktrees, createWorktree, loadDiff, cleanupWorktree, openWorktreeInTerminal,
    loadLimitsAndFallback, handleEdgeEvent, pickAndAttachLocalFile, addAttachmentPaths,
    addAttachmentFiles, removeAttachment, clearAttachments, openFdbAssetPreview,
    refreshAssetPreview, openPreviewInWorkspace, editMessageAndResend, regenerateLastReply,
    compactActiveConversation, togglePinThread, setActiveDraft, searchThreadsAndMessages,
    exportActiveConversationMarkdown, acceptCurrentDiff, rejectCurrentDiff, dispose,
  };
}
