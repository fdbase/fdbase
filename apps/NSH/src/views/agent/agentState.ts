/**
 * Reactive state, real server + zero-IPC harness/Git/worktree/PTY controllers,
 * and pure reducers for the FDBase NSH Agent Workbench.
 */
import { type Accessor, batch, computed, type Signal, signal, Storage } from "nsh";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  activeRouteParams,
  activeServerId,
  activeSpaceId,
  dataRefreshTick,
  inspectorOpen as globalInspectorOpen,
  pushNotification,
  pushToast,
  toastUndo,
} from "../../lib/store";
import type {
  ApprovalItem,
  BotItem,
  ChatMessage,
  ChatToolCall,
  ConversationItem,
  EdgeEventEnvelope,
  FallbackProfile,
  GatewayModelItem,
  GitStatusInfo,
  HarnessAgentInfo,
  ReasoningEffortLevel,
  UsageLimitInfo,
  WorktreeInfo,
} from "../../lib/types";
import { animateAgentLayout } from "./motionPresets";
import {
  cycleNextEffort,
  dequeueFollowUp,
  enqueueFollowUp,
  getSupportedEffortLevels,
  removeQueuedFollowUp,
  resolveDefaultGatewayModel,
  syncEffortForModel,
  type QueuedMessageItem,
} from "./zcodeChatModel";

export interface PendingPermissionRequest {
  requestId: string;
  runId: string;
  toolName: string;
  title: string;
  payloadPreview: string;
  riskLevel: "low" | "medium" | "high";
  status: "pending" | "submitting" | "approve_once" | "allow_workspace" | "deny";
  error?: string | null;
}

export type PermissionDecision = "approve_once" | "allow_workspace" | "deny";

export type InspectorTab = "diff" | "terminal" | "worktrees";

export interface DiffFileEntry {
  path: string;
  kind: "staged" | "modified" | "untracked";
  status?: string;
}

export interface AgentWorkbenchStore {
  conversations: Signal<ConversationItem[]>;
  activeConversationId: Signal<string>;
  bots: Signal<BotItem[]>;
  selectedEngineId: Signal<string>;
  harnesses: Signal<HarnessAgentInfo[]>;
  gatewayModels: Signal<GatewayModelItem[]>;
  selectedModelId: Signal<string | null>;
  recentModelIds: Signal<string[]>;
  reasoningEffort: Signal<ReasoningEffortLevel>;
  queuedMessages: Signal<QueuedMessageItem[]>;
  contextUsedTokens: Signal<number>;
  messages: Signal<ChatMessage[]>;
  pendingPermissions: Signal<PendingPermissionRequest[]>;
  serverApprovals: Signal<ApprovalItem[]>;
  streaming: Signal<boolean>;
  activeRunId: Signal<string | null>;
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
  invertedMessages: Accessor<ChatMessage[]>;
  activeConversation: Accessor<ConversationItem | null>;
  availableHarnesses: Accessor<HarnessAgentInfo[]>;
  selectedModel: Accessor<GatewayModelItem | null>;
  supportedEffortLevels: Accessor<ReasoningEffortLevel[]>;
  selectedEngineLabel: Accessor<string>;
  diffFiles: Accessor<DiffFileEntry[]>;
  loadAll(): Promise<void>;
  loadThreads(): Promise<void>;
  loadGatewayModels(): Promise<void>;
  selectGatewayModel(model: GatewayModelItem): void;
  selectEngine(engineId: string): void;
  cycleReasoningEffort(): void;
  enqueueMessage(promptText: string): void;
  removeQueuedMessage(id: string): void;
  selectConversation(id: string): Promise<void>;
  createNewThread(title?: string): Promise<ConversationItem | null>;
  renameThread(id: string, title: string): Promise<void>;
  deleteThread(id: string): void;
  sendPrompt(promptText: string): Promise<void>;
  steerActiveRun(promptText: string): Promise<void>;
  cancelActiveRun(): Promise<void>;
  respondPermission(requestId: string, decision: PermissionDecision): Promise<void>;
  decideServerApproval(approval: ApprovalItem, decision: "approved" | "rejected"): Promise<void>;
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
  dispose(): void;
}

/** Extracts `@slug` and `@all` mentions from a prompt string. */
export function extractMentions(text: string): string[] {
  const matches = text.match(/@([a-zA-Z0-9_-]+)/g) ?? [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const m of matches) {
    const slug = m.slice(1).toLowerCase();
    if (!seen.has(slug)) {
      seen.add(slug);
      result.push(slug);
    }
  }
  return result;
}

/** Appends `@slug ` or `@all ` cleanly to an existing composer string. */
export function appendMentionToken(current: string, handle: string): string {
  const token = `@${handle} `;
  if (!current.trim()) return token;
  if (current.endsWith("@")) return `${current.slice(0, -1)}${token}`;
  if (current.endsWith(" ")) return `${current}${token}`;
  return `${current} ${token}`;
}

const LOCAL_TRANSCRIPT_PREFIX = "fdbase.agent.transcript.";
const MAX_PERSISTED_LOCAL_MESSAGES = 200;

export const BUILTIN_ZEROCLAW_ID = "zeroclaw";
export const BUILTIN_ZEROCLAW_ENGINE_ID = `harness:${BUILTIN_ZEROCLAW_ID}`;
export const PREFERRED_ENGINE_STORAGE_KEY = "fdbase.agent.preferredEngine.v1";

const FLAGSHIP_HARNESS_IDS = new Set([BUILTIN_ZEROCLAW_ID, "claude", "codex", "pi"]);

export function isBuiltinZeroClawHarness(agent: Pick<HarnessAgentInfo, "id">): boolean {
  return agent.id.trim().toLowerCase() === BUILTIN_ZEROCLAW_ID;
}

export function formatHarnessAgentName(agent: Pick<HarnessAgentInfo, "id" | "name">): string {
  if (isBuiltinZeroClawHarness(agent)) {
    return "FDBase 内置";
  }
  return agent.name?.trim() || agent.id;
}

/**
 * Normalizes engine identifiers for `<EngineIcon>` so built-in `zeroclaw` / `harness:zeroclaw`
 * reuses `apps/NSH/assets/icons/agents/fdbase.svg` without extra icon wrappers.
 */
export function resolveAgentEngineIconId(engineId: string | null | undefined): string {
  if (!engineId) return "space:default";
  const trimmed = engineId.trim();
  if (!trimmed) return "space:default";
  const norm = trimmed.toLowerCase();
  const bare = norm.startsWith("harness:") ? norm.slice("harness:".length) : norm;
  if (
    bare === BUILTIN_ZEROCLAW_ID ||
    bare.startsWith(`${BUILTIN_ZEROCLAW_ID}-`) ||
    bare.startsWith(`${BUILTIN_ZEROCLAW_ID}_`) ||
    bare === "builtin"
  ) {
    return "fdbase";
  }
  return trimmed;
}

export function sortAvailableHarnesses(
  list: HarnessAgentInfo[],
  preferredEngineId?: string | null,
): HarnessAgentInfo[] {
  const preferredAgentId =
    preferredEngineId && preferredEngineId.startsWith("harness:")
      ? preferredEngineId.slice("harness:".length).toLowerCase()
      : null;
  const ready = list
    .filter((h) => h.available)
    .map((h) => ({
      ...h,
      name: formatHarnessAgentName(h),
    }));
  const hasExternal = ready.some((h) => !isBuiltinZeroClawHarness(h));

  return [...ready].sort((a, b) => {
    const aId = a.id.toLowerCase();
    const bId = b.id.toLowerCase();
    const aPref = preferredAgentId !== null && aId === preferredAgentId;
    const bPref = preferredAgentId !== null && bId === preferredAgentId;
    if (aPref !== bPref) return aPref ? -1 : 1;

    if (!hasExternal) {
      const aBuiltin = isBuiltinZeroClawHarness(a);
      const bBuiltin = isBuiltinZeroClawHarness(b);
      if (aBuiltin !== bBuiltin) return aBuiltin ? -1 : 1;
    }

    const aFlagship = FLAGSHIP_HARNESS_IDS.has(aId) || a.tier === "L1";
    const bFlagship = FLAGSHIP_HARNESS_IDS.has(bId) || b.tier === "L1";
    if (aFlagship !== bFlagship) return aFlagship ? -1 : 1;

    return 0;
  });
}

export function resolveDefaultEngineSelection(params: {
  harnesses: HarnessAgentInfo[];
  hasLocalWorkspace: boolean;
  preferredEngineId: string | null;
  currentEngineId: string;
  userTouched: boolean;
}): string {
  const available = params.harnesses.filter((h) => h.available);
  const hasBuiltin = available.some((h) => isBuiltinZeroClawHarness(h));
  const hasExternal = available.some((h) => !isBuiltinZeroClawHarness(h));
  const isSelectable = (engineId: string): boolean => {
    if (!engineId || engineId === "space:default") return true;
    if (engineId.startsWith("harness:")) {
      const target = engineId.slice("harness:".length).toLowerCase();
      return available.some((h) => h.id.toLowerCase() === target);
    }
    return true;
  };

  if (params.userTouched && isSelectable(params.currentEngineId)) {
    return params.currentEngineId;
  }
  if (params.preferredEngineId && isSelectable(params.preferredEngineId)) {
    return params.preferredEngineId;
  }
  if (params.hasLocalWorkspace && !hasExternal && hasBuiltin) {
    return BUILTIN_ZEROCLAW_ENGINE_ID;
  }
  if (params.currentEngineId.startsWith("harness:") && !isSelectable(params.currentEngineId)) {
    return params.hasLocalWorkspace && !hasExternal && hasBuiltin
      ? BUILTIN_ZEROCLAW_ENGINE_ID
      : "space:default";
  }
  return params.currentEngineId;
}

async function readPreferredEngine(): Promise<string | null> {
  try {
    const raw = await Storage.getItem(PREFERRED_ENGINE_STORAGE_KEY);
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    return trimmed || null;
  } catch {
    return null;
  }
}

function writePreferredEngine(engineId: string): void {
  try {
    void Storage.setItem(PREFERRED_ENGINE_STORAGE_KEY, engineId.trim()).catch(() => undefined);
  } catch {
    // ignore storage unavailable in headless mode
  }
}

export interface FallbackNotice {
  fromEngine: string;
  toEngine: string;
  reason: string;
}

export interface EdgeEventApplyResult {
  messages: ChatMessage[];
  permissions: PendingPermissionRequest[];
  finished: boolean;
  diffPatch?: string;
  usageUpdated?: boolean;
  fallbackNotice?: FallbackNotice;
}

function formatPayloadValue(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

/** Merges server-fetched messages with persisted local harness messages without duplicates. */
export function mergeConversationMessages(
  serverMsgs: ChatMessage[],
  localMsgs: ChatMessage[],
): ChatMessage[] {
  if (localMsgs.length === 0) return serverMsgs;
  if (serverMsgs.length === 0) return localMsgs;
  const seen = new Set(serverMsgs.map((m) => m.id));
  const merged = [...serverMsgs];
  for (const lm of localMsgs) {
    if (!seen.has(lm.id)) {
      seen.add(lm.id);
      merged.push(lm);
    }
  }
  return merged.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

async function readPersistedTranscript(convId: string): Promise<ChatMessage[]> {
  if (!convId) return [];
  try {
    const raw = await Storage.getItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed as ChatMessage[];
  } catch {
    return [];
  }
}

function writePersistedTranscript(convId: string, list: ChatMessage[]): void {
  if (!convId) return;
  try {
    const trimmed = list.slice(-MAX_PERSISTED_LOCAL_MESSAGES).map((m) => ({
      ...m,
      streaming: false,
    }));
    void Storage.setItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`, JSON.stringify(trimmed)).catch(
      () => undefined,
    );
  } catch {
    // ignore storage unavailable in headless mode
  }
}

function clearPersistedTranscript(convId: string): void {
  if (!convId) return;
  try {
    void Storage.setItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`, "[]").catch(() => undefined);
  } catch {
    // ignore
  }
}

/** Applies a single EdgeEvent envelope to workbench message / permission state. */
export function applyEdgeEventToMessages(
  messages: ChatMessage[],
  permissions: PendingPermissionRequest[],
  ev: EdgeEventEnvelope,
  conversationId: string,
): EdgeEventApplyResult {
  const payload = ev.payload ?? {};
  const runId = String(payload.runId ?? payload.run_id ?? "");
  const rawEvType = ev.event_type.toLowerCase();

  if (rawEvType === "local_run_fallback") {
    const fromEngine = String(payload.fromEngine ?? payload.fromProfileId ?? "");
    const toEngine = String(payload.toEngine ?? payload.toProfileId ?? "");
    const reason = String(payload.reason ?? "");
    return {
      messages,
      permissions,
      finished: false,
      fallbackNotice: { fromEngine, toEngine, reason },
    };
  }

  let evType = rawEvType;
  if (rawEvType === "local_run_event") {
    const innerType =
      typeof payload.type === "string"
        ? payload.type.toLowerCase()
        : typeof payload.kind === "string"
          ? payload.kind.toLowerCase()
          : "";
    if (innerType) {
      evType = innerType;
    } else if (
      typeof payload.text === "string" ||
      typeof payload.delta === "string" ||
      typeof payload.content === "string"
    ) {
      evType = "text_delta";
    }
  }

  const ensureAssistantMsg = (list: ChatMessage[]): ChatMessage[] => {
    const last = list[list.length - 1];
    if (last && last.role === "assistant" && (last.streaming || (runId && last.id === `run-${runId}`))) {
      return list;
    }
    return [
      ...list,
      {
        id: runId ? `run-${runId}` : `msg-${Date.now()}`,
        conversation_id: conversationId,
        role: "assistant",
        content: "",
        streaming: true,
        tool_calls: [],
        created_at: new Date().toISOString(),
      },
    ];
  };

  if (
    evType === "run.delta" ||
    evType === "local_run_delta" ||
    evType === "text_delta" ||
    evType === "delta" ||
    evType === "output_delta" ||
    evType === "stdout" ||
    evType === "assistant_delta"
  ) {
    const chunk = String(payload.text ?? payload.delta ?? payload.content ?? "");
    if (!chunk) return { messages, permissions, finished: false };
    const base = ensureAssistantMsg(messages);
    const updated = base.map((m, idx) =>
      idx === base.length - 1
        ? {
            ...m,
            content: `${m.content}${chunk}`,
            thinking_done: m.thinking ? true : m.thinking_done,
            streaming: true,
          }
        : m,
    );
    return { messages: updated, permissions, finished: false };
  }

  if (evType === "run.thinking" || evType === "thinking_delta") {
    const chunk = String(payload.text ?? payload.delta ?? "");
    const elapsedMs = typeof payload.elapsed_ms === "number" ? payload.elapsed_ms : undefined;
    if (!chunk && elapsedMs === undefined) return { messages, permissions, finished: false };
    const base = ensureAssistantMsg(messages);
    const updated = base.map((m, idx) =>
      idx === base.length - 1
        ? {
            ...m,
            thinking: `${m.thinking ?? ""}${chunk}`,
            thinking_done: Boolean(payload.done),
            thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms,
            streaming: true,
          }
        : m,
    );
    return { messages: updated, permissions, finished: false };
  }

  if (evType === "run.tool_call" || evType === "tool_call") {
    const toolId = String(payload.toolCallId ?? payload.tool_call_id ?? `tool-${Date.now()}`);
    const toolName = String(payload.toolName ?? payload.tool_name ?? "tool");
    const statusRaw = typeof payload.status === "string" ? payload.status.toLowerCase() : "";
    const status: ChatToolCall["status"] =
      statusRaw === "failed" || statusRaw === "error"
        ? "failed"
        : statusRaw === "completed" || statusRaw === "done"
          ? "completed"
          : "running";
    const summary =
      typeof payload.summary === "string" && payload.summary.trim()
        ? payload.summary.trim()
        : status === "failed"
          ? t("agent.status.failed")
          : status === "completed"
            ? t("agent.status.done")
            : t("agent.status.running");
    const rawArgs = payload.args ?? payload.input ?? payload.arguments;
    const args =
      rawArgs !== undefined && rawArgs !== null ? formatPayloadValue(rawArgs) : undefined;
    const base = ensureAssistantMsg(messages);
    const nextTool: ChatToolCall = {
      id: toolId,
      name: toolName,
      status,
      summary,
      args,
      started_at: ev.ts_ms || Date.now(),
    };
    const updated = base.map((m, idx) => {
      if (idx !== base.length - 1) return m;
      const existing = m.tool_calls ?? [];
      const found = existing.some((tc) => tc.id === toolId);
      return {
        ...m,
        tool_calls: found
          ? existing.map((tc) => (tc.id === toolId ? { ...tc, ...nextTool } : tc))
          : [...existing, nextTool],
      };
    });
    return { messages: updated, permissions, finished: false };
  }

  if (evType === "run.tool_result" || evType === "tool_result") {
    const toolId = String(payload.toolCallId ?? payload.tool_call_id ?? "");
    const toolName = String(payload.toolName ?? payload.tool_name ?? "tool");
    const isErr = Boolean(payload.isError ?? payload.is_error);
    const output =
      payload.output !== undefined && payload.output !== null
        ? formatPayloadValue(payload.output)
        : undefined;
    const durationRaw = payload.duration_ms ?? payload.durationMs;
    const explicitDuration = typeof durationRaw === "number" ? durationRaw : undefined;
    const base = ensureAssistantMsg(messages);
    const nextStatus: ChatToolCall["status"] = isErr ? "failed" : "completed";
    const nextSummary = isErr ? t("agent.status.failed") : t("agent.status.done");
    const resultSummary =
      typeof payload.summary === "string" && payload.summary.trim()
        ? payload.summary.trim()
        : undefined;
    const updated = base.map((m, idx) => {
      if (idx !== base.length - 1) return m;
      const calls = m.tool_calls ?? [];
      let matched = false;
      const mapped = calls.map((tc) => {
        if (tc.id === toolId || (!toolId && !matched && tc.status === "running")) {
          matched = true;
          const computedDur =
            explicitDuration ??
            (tc.started_at && ev.ts_ms >= tc.started_at ? ev.ts_ms - tc.started_at : tc.duration_ms);
          const hasDescriptiveSummary =
            Boolean(tc.summary) &&
            tc.summary !== t("agent.status.running") &&
            tc.summary !== t("agent.status.done") &&
            tc.summary !== t("agent.status.failed");
          return {
            ...tc,
            status: nextStatus,
            summary: resultSummary ?? (hasDescriptiveSummary ? tc.summary : nextSummary),
            output,
            error: isErr ? output ?? t("agent.status.failed") : undefined,
            duration_ms: computedDur,
          };
        }
        return tc;
      });
      if (!matched && toolId) {
        mapped.push({
          id: toolId,
          name: toolName,
          status: nextStatus,
          summary: nextSummary,
          output,
          error: isErr ? output ?? t("agent.status.failed") : undefined,
          duration_ms: explicitDuration,
        });
      }
      return {
        ...m,
        tool_calls: mapped,
      };
    });
    return { messages: updated, permissions, finished: false };
  }

  if (evType === "permission.requested" || evType === "permission_request") {
    const requestId = String(payload.requestId ?? payload.request_id ?? `perm-${Date.now()}`);
    if (permissions.some((p) => p.requestId === requestId)) {
      return { messages, permissions, finished: false };
    }
    const riskRaw = String(payload.riskLevel ?? payload.risk_level ?? payload.rawKind ?? "medium").toLowerCase();
    const riskLevel: "low" | "medium" | "high" =
      riskRaw === "low" || riskRaw === "high" ? riskRaw : "medium";
    const previewSource =
      payload.payloadPreview ?? payload.command ?? payload.input ?? payload.description ?? "";
    const nextPerm: PendingPermissionRequest = {
      requestId,
      runId,
      toolName: String(payload.toolName ?? payload.tool_name ?? "workspace.exec"),
      title: String(payload.title ?? payload.description ?? t("agent.err.execCmd")),
      payloadPreview: formatPayloadValue(previewSource),
      riskLevel,
      status: "pending",
    };
    return { messages, permissions: [...permissions, nextPerm], finished: false };
  }

  if (evType === "run.diff_patch" || evType === "diff_patch") {
    const patch = String(payload.diff ?? payload.patch ?? "");
    return { messages, permissions, finished: false, diffPatch: patch || undefined };
  }

  if (evType === "usage" || evType === "run.usage") {
    return { messages, permissions, finished: false, usageUpdated: true };
  }

  if (
    evType === "done" ||
    evType === "run.completed" ||
    evType === "run_completed" ||
    evType === "run.cancelled" ||
    evType === "run_cancelled"
  ) {
    const finalContent = typeof payload.content === "string" ? payload.content : "";
    const base = finalContent && messages.length === 0 ? ensureAssistantMsg(messages) : messages;
    const updated = base.map((m, idx) => {
      if (idx !== base.length - 1 || m.role !== "assistant") return m;
      return {
        ...m,
        content: m.content || finalContent,
        thinking_done: m.thinking ? true : m.thinking_done,
        streaming: false,
        tool_calls: (m.tool_calls ?? []).map((tc) =>
          tc.status === "running"
            ? { ...tc, status: "completed" as const, summary: t("agent.status.done") }
            : tc,
        ),
      };
    });
    return {
      messages: updated,
      permissions,
      finished: true,
      usageUpdated: Boolean(payload.usage),
    };
  }

  if (evType === "error" || evType === "run.failed" || evType === "run_failed") {
    const errMsg = String(
      payload.message ?? payload.error ?? payload.code ?? t("agent.err.execFailed"),
    );
    const recoverable = payload.recoverable === true;
    const base = ensureAssistantMsg(messages);
    const updated = base.map((m, idx) => {
      if (idx !== base.length - 1 || m.role !== "assistant") return m;
      const suffix = errMsg ? t("agent.err.inlinePrefix", { msg: errMsg }) : "";
      return {
        ...m,
        content: `${m.content}${suffix}`,
        thinking_done: m.thinking && !recoverable ? true : m.thinking_done,
        streaming: recoverable,
        tool_calls: recoverable
          ? m.tool_calls
          : (m.tool_calls ?? []).map((tc) =>
              tc.status === "running"
                ? { ...tc, status: "failed" as const, summary: t("agent.status.failed") }
                : tc,
            ),
      };
    });
    return { messages: updated, permissions, finished: !recoverable };
  }

  return { messages, permissions, finished: false };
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
  const reasoningEffort = signal<ReasoningEffortLevel>("medium");
  const queuedMessages = signal<QueuedMessageItem[]>([]);
  const contextUsedTokens = signal<number>(0);
  const messages = signal<ChatMessage[]>([]);
  const pendingPermissions = signal<PendingPermissionRequest[]>([]);
  const serverApprovals = signal<ApprovalItem[]>([]);
  const streaming = signal<boolean>(false);
  const activeRunId = signal<string | null>(null);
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

  let streamAbort: AbortController | null = null;
  let activeRunConversationId: string | null = null;
  let engineTouched = false;
  let voiceSeq = 0;
  let activeSpeechGeneration = 0;
  let lastDispatchedPrompt = "";
  let lastDispatchedAt = 0;
  const voiceTranscriptListeners = new Set<(text: string) => void>();
  const pendingDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const localTranscripts = new Map<string, ChatMessage[]>();

  const emitVoiceTranscript = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    voiceSeq += 1;
    voiceDictationTranscript.set({ seq: voiceSeq, text: clean });
    for (const listener of voiceTranscriptListeners) {
      listener(clean);
    }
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

  const invertedMessages = computed<ChatMessage[]>(() => [...messages()].reverse());
  const activeConversation = computed<ConversationItem | null>(
    () => conversations().find((c) => c.id === activeConversationId()) ?? conversations()[0] ?? null,
  );
  const availableHarnesses = computed<HarnessAgentInfo[]>(() =>
    sortAvailableHarnesses(harnesses(), preferredEngineId()),
  );
  const selectedModel = computed<GatewayModelItem | null>(() => {
    const id = selectedModelId();
    if (!id) return null;
    return gatewayModels().find((m) => m.id === id) ?? null;
  });
  const supportedEffortLevels = computed<ReasoningEffortLevel[]>(() => {
    if (selectedEngineId().startsWith("harness:")) {
      return ["off", "low", "medium", "high"];
    }
    const model = selectedModel();
    if (!model) {
      return gatewayModels().length > 0 ? [] : ["off", "low", "medium", "high"];
    }
    return getSupportedEffortLevels(model);
  });
  const selectedEngineLabel = computed<string>(() => {
    const id = selectedEngineId();
    if (id === "space:default") {
      const model = selectedModel();
      if (model) return model.display_name || model.id;
      return t("agent.spaceModel");
    }
    if (id.startsWith("harness:")) {
      const agentId = id.slice("harness:".length);
      const matched = harnesses().find((h) => h.id === agentId);
      if (matched) return formatHarnessAgentName(matched);
      return agentId.toLowerCase() === BUILTIN_ZEROCLAW_ID ? "FDBase 内置" : agentId;
    }
    return bots().find((b) => b.id === id)?.name ?? t("agent.spaceModel");
  });

  const loadGatewayModels = async () => {
    try {
      const res = await apiClient.listGatewayModels();
      const list = res.models ?? [];
      batch(() => {
        gatewayModels.set(list);
        if (list.length > 0) {
          const curId = selectedModelId();
          const current = curId ? list.find((m) => m.id === curId) : null;
          const nextModel = current ?? resolveDefaultGatewayModel(list);
          if (nextModel) {
            selectedModelId.set(nextModel.id);
            reasoningEffort.set(syncEffortForModel(nextModel, reasoningEffort()));
          }
        }
      });
    } catch {
      // keep existing catalog if unavailable
    }
  };

  const selectGatewayModel = (model: GatewayModelItem) => {
    engineTouched = true;
    writePreferredEngine("space:default");
    batch(() => {
      preferredEngineId.set("space:default");
      selectedEngineId.set("space:default");
      selectedModelId.set(model.id);
      recentModelIds.update((prev) => [model.id, ...prev.filter((id) => id !== model.id)].slice(0, 5));
      reasoningEffort.set(syncEffortForModel(model, reasoningEffort()));
    });
  };

  const selectEngine = (engineId: string) => {
    engineTouched = true;
    writePreferredEngine(engineId);
    batch(() => {
      preferredEngineId.set(engineId);
      selectedEngineId.set(engineId);
      if (engineId === "space:default") {
        selectedModelId.set(null);
      }
    });
  };

  const cycleReasoningEffort = () => {
    const supported = supportedEffortLevels();
    if (supported.length === 0) return;
    reasoningEffort.set(cycleNextEffort(supported, reasoningEffort()));
  };

  const enqueueMessage = (promptText: string) => {
    const trimmed = promptText.trim();
    if (!trimmed) return;
    queuedMessages.update((prev) => enqueueFollowUp(prev, trimmed));
  };

  const removeQueuedMessage = (id: string) => {
    queuedMessages.update((prev) => removeQueuedFollowUp(prev, id));
  };

  const drainNextQueuedMessage = () => {
    if (streaming()) return;
    const { next, rest } = dequeueFollowUp(queuedMessages());
    if (!next) return;
    queuedMessages.set(rest);
    queueMicrotask(() => {
      void sendPrompt(next.text);
    });
  };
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
          return {
            path: rec.path,
            status: typeof rec.status === "string" ? rec.status : undefined,
          };
        }
      }
      return null;
    };
    for (const raw of (st.staged ?? []) as unknown[]) {
      const entry = unwrap(raw);
      if (entry && !seen.has(entry.path)) {
        seen.add(entry.path);
        out.push({ path: entry.path, kind: "staged", status: entry.status ?? "S" });
      }
    }
    for (const raw of (st.unstaged ?? []) as unknown[]) {
      const entry = unwrap(raw);
      if (entry && !seen.has(entry.path)) {
        seen.add(entry.path);
        out.push({ path: entry.path, kind: "modified", status: entry.status ?? "M" });
      }
    }
    for (const raw of (st.untracked ?? []) as unknown[]) {
      const entry = unwrap(raw);
      if (entry && !seen.has(entry.path)) {
        seen.add(entry.path);
        out.push({ path: entry.path, kind: "untracked", status: "U" });
      }
    }
    return out;
  });

  const selectConversation = async (id: string) => {
    activeConversationId.set(id);
    conversations.update((list) =>
      list.map((c) => (c.id === id ? { ...c, unread: false } : c)),
    );
    if (!id) {
      messages.set([]);
      return;
    }
    const cachedLocal = localTranscripts.get(id);
    const [serverRes, persistedLocal] = await Promise.all([
      apiClient.listMessages(id).catch(() => ({ messages: [] as ChatMessage[] })),
      cachedLocal !== undefined ? Promise.resolve(cachedLocal) : readPersistedTranscript(id),
    ]);
    if (cachedLocal === undefined && persistedLocal.length > 0) {
      localTranscripts.set(id, persistedLocal);
    }
    if (activeConversationId() !== id) return;
    messages.set(mergeConversationMessages(serverRes.messages, persistedLocal));
  };

  const loadThreads = async () => {
    loadingThreads.set(true);
    try {
      const spaceId = activeSpaceId();
      const [convRes, botRes, harnessList, approvalsRes, trustedFolders, savedPreferred] = await Promise.all([
        apiClient.listConversations(spaceId).catch(() => ({ conversations: [] as ConversationItem[] })),
        apiClient.listBots(spaceId).catch(() => ({ bots: [] as BotItem[] })),
        nativeBridge.harnessRegistry().catch(() => [] as HarnessAgentInfo[]),
        apiClient.listApprovals(spaceId).catch(() => ({ approvals: [] as ApprovalItem[] })),
        nativeBridge.trustList().catch(() => []),
        readPreferredEngine(),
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
        if (!repoRoot() && trustedFolders.length > 0) {
          repoRoot.set(trustedFolders[0].path);
          if (!terminalCwd()) terminalCwd.set(trustedFolders[0].path);
        }
        if (effectivePreferred !== preferredEngineId()) {
          preferredEngineId.set(effectivePreferred);
        }
        if (nextEngine !== selectedEngineId()) {
          selectedEngineId.set(nextEngine);
        }
      });

      const paramId = activeRouteParams().conversationId;
      const targetId =
        paramId && convRes.conversations.some((c) => c.id === paramId)
          ? paramId
          : convRes.conversations.some((c) => c.id === activeConversationId())
            ? activeConversationId()
            : convRes.conversations[0]?.id ?? "";

      if (targetId && targetId !== activeConversationId()) {
        await selectConversation(targetId);
      } else if (targetId && messages().length === 0) {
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
      });
      return created;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      threadError.set(msg);
      pushToast({
        title: t("agent.err.createThreadFailed"),
        description: msg,
        severity: "danger",
      });
      return null;
    }
  };

  const renameThread = async (id: string, title: string) => {
    const clean = title.trim();
    if (!clean) return;
    const prev = conversations();
    conversations.update((list) =>
      list.map((c) => (c.id === id ? { ...c, title: clean } : c)),
    );
    try {
      const updated = await apiClient.updateConversation(id, { title: clean });
      conversations.update((list) =>
        list.map((c) => (c.id === id ? { ...c, ...updated } : c)),
      );
    } catch {
      // Keep optimistic rename if offline; restore only on explicit server rejection
      if (prev.length === 0) conversations.set(prev);
    }
  };

  const deleteThread = (id: string) => {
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

    const timer = setTimeout(() => {
      pendingDeleteTimers.delete(id);
      localTranscripts.delete(id);
      clearPersistedTranscript(id);
      void apiClient.deleteConversation(id).catch(() => undefined);
    }, 5500);
    pendingDeleteTimers.set(id, timer);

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

  const sendPrompt = async (promptText: string) => {
    const trimmed = promptText.trim();
    if (!trimmed) return;

    let convId = activeConversationId();
    if (!convId) {
      const created = await createNewThread(trimmed.slice(0, 28));
      if (!created) return;
      convId = created.id;
    }

    const mentions = extractMentions(trimmed);
    const nowIso = new Date().toISOString();

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      conversation_id: convId,
      role: "user",
      content: trimmed,
      created_at: nowIso,
    };

    const assistantId = `asst-${Date.now() + 1}`;
    const engine = selectedEngineId();
    const isLocalHarness = engine.startsWith("harness:");
    const agentId = isLocalHarness ? engine.slice("harness:".length) : engine;

    const placeholderAssistant: ChatMessage = {
      id: assistantId,
      conversation_id: convId,
      role: "assistant",
      bot_name: selectedEngineLabel(),
      content: "",
      streaming: true,
      tool_calls: [],
      created_at: nowIso,
    };

    batch(() => {
      messages.update((list) => [...list, userMsg, placeholderAssistant]);
      streaming.set(true);
    });

    if (isLocalHarness) {
      activeRunConversationId = convId;
      persistLocalMessages(convId, messages());
      try {
        const res = await nativeBridge.runStart({
          agentId,
          prompt: trimmed,
          cwd: repoRoot().trim() || ".",
          threadId: activeWorktreeThreadId() ?? convId,
          conversationId: convId,
          serverId: activeServerId() || undefined,
          model: selectedModelId() || undefined,
        });
        activeRunId.set(res.runId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const failedList = messages().map((m) =>
          m.id === assistantId
            ? { ...m, streaming: false, content: t("agent.err.engineStartInline", { msg }) }
            : m,
        );
        batch(() => {
          messages.set(failedList);
          streaming.set(false);
          activeRunId.set(null);
        });
        activeRunConversationId = null;
        persistLocalMessages(convId, failedList);
        pushToast({ title: t("agent.err.engineStartToast"), description: msg, severity: "danger" });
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
          content: trimmed,
          bot_id: engine === "space:default" ? null : agentId,
          mentions,
          provider_id: activeModel?.provider_id ?? undefined,
          model_override: activeModel?.id ?? selectedModelId() ?? undefined,
          reasoning_effort: supportedEfforts.length > 0 ? reasoningEffort() : undefined,
        },
        (ev) => {
          if (ev.type === "thinking_delta") {
            const chunk = ev.delta ?? ev.text ?? "";
            if (thinkingStartedAt === null) {
              thinkingStartedAt = Date.now() - (ev.elapsed_ms ?? 0);
            }
            const elapsedMs =
              typeof ev.elapsed_ms === "number" && ev.elapsed_ms > 0
                ? ev.elapsed_ms
                : Math.max(100, Date.now() - thinkingStartedAt);
            messages.update((list) =>
              list.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      thinking: `${m.thinking ?? ""}${chunk}`,
                      thinking_elapsed_ms: elapsedMs,
                      thinking_done: false,
                    }
                  : m,
              ),
            );
          } else if (ev.type === "delta") {
            const hasText = Boolean(ev.text);
            const hasThinking = Boolean(ev.thinking);
            if (hasThinking && thinkingStartedAt === null) {
              thinkingStartedAt = Date.now();
            }
            const elapsedMs =
              thinkingStartedAt !== null ? Math.max(100, Date.now() - thinkingStartedAt) : undefined;
            messages.update((list) =>
              list.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      content: `${m.content}${ev.text}`,
                      thinking: ev.thinking ? `${m.thinking ?? ""}${ev.thinking}` : m.thinking,
                      thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms,
                      thinking_done: hasText && (m.thinking || hasThinking) ? true : m.thinking_done,
                    }
                  : m,
              ),
            );
          } else if (ev.type === "tool_started") {
            const startedTool: ChatToolCall = {
              ...ev.tool,
              started_at: ev.tool.started_at ?? Date.now(),
            };
            messages.update((list) =>
              list.map((m) =>
                m.id === assistantId
                  ? { ...m, tool_calls: [...(m.tool_calls ?? []), startedTool] }
                  : m,
              ),
            );
          } else if (ev.type === "tool_completed") {
            messages.update((list) =>
              list.map((m) =>
                m.id === assistantId
                  ? {
                      ...m,
                      tool_calls: (m.tool_calls ?? []).map((tc) => {
                        if (tc.id !== ev.tool.id) return tc;
                        const durationMs =
                          ev.tool.duration_ms ??
                          (tc.started_at ? Math.max(1, Date.now() - tc.started_at) : tc.duration_ms);
                        return { ...tc, ...ev.tool, duration_ms: durationMs };
                      }),
                    }
                  : m,
              ),
            );
          } else if (ev.type === "approval_required") {
            messages.update((list) =>
              list.map((m) => (m.id === assistantId ? { ...m, approval: ev.approval } : m)),
            );
            pushNotification({
              title: ev.approval.title,
              body: ev.approval.tool_name,
              severity: "needs-you",
              category: "approvals",
              route: "agent",
              params: { conversationId: convId },
            });
          } else if (ev.type === "completed") {
            const elapsedMs =
              thinkingStartedAt !== null ? Math.max(100, Date.now() - thinkingStartedAt) : undefined;
            const totalUsed =
              ev.usage?.total_tokens ??
              ev.usage?.input_tokens ??
              ev.usage?.prompt_tokens ??
              undefined;
            batch(() => {
              messages.update((list) =>
                list.map((m) =>
                  m.id === assistantId
                    ? {
                        ...m,
                        content: ev.message?.content ?? m.content,
                        thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms,
                        thinking_done: m.thinking ? true : m.thinking_done,
                        streaming: false,
                      }
                    : m,
                ),
              );
              if (typeof totalUsed === "number" && Number.isFinite(totalUsed) && totalUsed > 0) {
                contextUsedTokens.set(totalUsed);
              }
              streaming.set(false);
            });
          } else if (ev.type === "error") {
            batch(() => {
              messages.update((list) =>
                list.map((m) =>
                  m.id === assistantId
                    ? {
                        ...m,
                        content: `${m.content}${t("agent.err.inlinePrefix", { msg: ev.message })}`,
                        thinking_done: m.thinking ? true : m.thinking_done,
                        streaming: false,
                      }
                    : m,
                ),
              );
              streaming.set(false);
            });
          }
        },
        streamAbort.signal,
      );
      streaming.set(false);
      drainNextQueuedMessage();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      batch(() => {
        messages.update((list) =>
          list.map((m) =>
            m.id === assistantId
              ? {
                  ...m,
                  content: m.content || t("agent.err.connectInline", { msg }),
                  thinking_done: m.thinking ? true : m.thinking_done,
                  streaming: false,
                }
              : m,
          ),
        );
        streaming.set(false);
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
      const steerMsg: ChatMessage = {
        id: `steer-${Date.now()}`,
        conversation_id: convId,
        role: "user",
        content: trimmed,
        created_at: new Date().toISOString(),
      };
      if (convId === activeConversationId()) {
        const nextList = [...messages(), steerMsg];
        messages.set(nextList);
        persistLocalMessages(convId, nextList);
      } else if (convId) {
        persistLocalMessages(convId, [...(localTranscripts.get(convId) ?? []), steerMsg]);
      }
    } catch (err) {
      pushToast({
        title: t("agent.err.steerFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

  const cancelActiveRun = async () => {
    const runId = activeRunId();
    streamAbort?.abort();
    streamAbort = null;
    try {
      if (runId) {
        await nativeBridge.runCancel(runId, "user_cancelled");
      } else if (activeConversationId()) {
        await apiClient.stopConversation(activeConversationId()).catch(() => undefined);
      }
    } finally {
      const finishedConv = activeRunConversationId;
      activeRunConversationId = null;
      const settled = messages().map((m) => (m.streaming ? { ...m, streaming: false } : m));
      batch(() => {
        streaming.set(false);
        activeRunId.set(null);
        messages.set(settled);
      });
      if (finishedConv && finishedConv === activeConversationId()) {
        persistLocalMessages(finishedConv, settled);
      }
    }
  };

  const respondPermission = async (requestId: string, decision: PermissionDecision) => {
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
      });
      animateAgentLayout(160);
      pendingPermissions.update((list) =>
        list.map((p) => (p.requestId === requestId ? { ...p, status: decision } : p)),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      pendingPermissions.update((list) =>
        list.map((p) =>
          p.requestId === requestId ? { ...p, status: "pending", error: msg } : p,
        ),
      );
    }
  };

  const decideServerApproval = async (
    approval: ApprovalItem,
    decision: "approved" | "rejected",
  ) => {
    try {
      const updated = await apiClient.decideApproval(approval.id, decision);
      animateAgentLayout(160);
      batch(() => {
        messages.update((list) =>
          list.map((m) => (m.approval?.id === approval.id ? { ...m, approval: updated } : m)),
        );
        serverApprovals.update((list) => list.filter((a) => a.id !== approval.id));
      });
    } catch (err) {
      pushToast({
        title: t("agent.err.approvalFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
  };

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
      pushToast({
        title: t("agent.voice.dispatchFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
      return null;
    }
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
      pushToast({
        title: t("agent.err.micFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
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
      const list = await nativeBridge.worktreeList(root);
      worktrees.set(list);
    } catch {
      // keep current list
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
    } catch (err) {
      pushToast({
        title: t("agent.err.createWorktreeFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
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
      pushToast({
        title: t("agent.err.cleanupWorktreeFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    }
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
      if (raw) void dispatchVoiceDictation(raw);
      return;
    }
    if (ev.event_type === "voice_dictation_dispatched") {
      const prompt = String(ev.payload?.prompt ?? ev.payload?.transcript ?? "").trim();
      if (prompt) {
        if (prompt === lastDispatchedPrompt && Date.now() - lastDispatchedAt < 500) {
          return;
        }
        emitVoiceTranscript(prompt);
      }
      return;
    }

    const payloadConvId =
      typeof ev.payload?.conversationId === "string" && ev.payload.conversationId.trim()
        ? ev.payload.conversationId.trim()
        : "";
    const targetConvId = payloadConvId || activeRunConversationId || activeConversationId();
    const isActiveConv = !targetConvId || targetConvId === activeConversationId();
    const baseMessages = isActiveConv ? messages() : (localTranscripts.get(targetConvId) ?? []);

    const applied = applyEdgeEventToMessages(
      baseMessages,
      pendingPermissions(),
      ev,
      targetConvId,
    );

    batch(() => {
      if (applied.messages !== baseMessages) {
        if (isActiveConv) {
          messages.set(applied.messages);
        }
        if (targetConvId) {
          persistLocalMessages(targetConvId, applied.messages);
        }
      }
      if (applied.permissions !== pendingPermissions()) {
        pendingPermissions.set(applied.permissions);
      }
      if (applied.diffPatch) {
        diffPatch.set(applied.diffPatch);
      }
      if (applied.finished) {
        streaming.set(false);
        activeRunId.set(null);
        activeRunConversationId = null;
      }
    });

    if (applied.finished) {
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
      void loadLimitsAndFallback();
    } else if (applied.usageUpdated) {
      void loadLimitsAndFallback();
    }
  };

  const dispose = () => {
    streamAbort?.abort();
    streamAbort = null;
    voiceTranscriptListeners.clear();
    for (const timer of pendingDeleteTimers.values()) {
      clearTimeout(timer);
    }
    pendingDeleteTimers.clear();
  };

  const loadAll = async () => {
    void dataRefreshTick();
    await Promise.all([loadThreads(), loadGatewayModels(), loadLimitsAndFallback()]);
    if (repoRoot()) {
      await Promise.all([loadWorktrees(), loadDiff()]);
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
    reasoningEffort,
    queuedMessages,
    contextUsedTokens,
    messages,
    pendingPermissions,
    serverApprovals,
    streaming,
    activeRunId,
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
    invertedMessages,
    activeConversation,
    availableHarnesses,
    selectedModel,
    supportedEffortLevels,
    selectedEngineLabel,
    diffFiles,
    loadAll,
    loadThreads,
    loadGatewayModels,
    selectGatewayModel,
    selectEngine,
    cycleReasoningEffort,
    enqueueMessage,
    removeQueuedMessage,
    selectConversation,
    createNewThread,
    renameThread,
    deleteThread,
    sendPrompt,
    steerActiveRun,
    cancelActiveRun,
    respondPermission,
    decideServerApproval,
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
    dispose,
  };
}
