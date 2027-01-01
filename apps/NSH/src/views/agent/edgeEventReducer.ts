/**
 * Pure EdgeEvent reducer, local transcript persistence, context compaction & timeline
 * markers (ZC-16), structured stream errors (ZC-29 — NEVER polluting `message.content`),
 * AskUserQuestion / EffectiveRuntime / TurnFiles / Diagnostics event extraction,
 * and edit-resend / regenerate message reducers for the FDBase NSH Agent Workbench.
 */
import { Storage } from "nsh";
import { t } from "../../lib/i18n";
import type { ChatMessage, ChatToolCall, EdgeEventEnvelope } from "../../lib/types";
import type { AskUserQuestionItem } from "./AskUserQuestionCard";
import type { EffectiveRuntimeSnapshot } from "./EffectiveRuntimePane";
import { classifyStreamError, type StreamErrorInfo } from "./StreamRecoveryBanner";
import type { TimelineMarkerData, TimelineMarkerKind } from "./TimelineMarkerDivider";
import type { TurnChangedFile } from "./TurnFileSummaryCard";

export const LOCAL_TRANSCRIPT_PREFIX = "fdbase.agent.transcript.";
export const MAX_PERSISTED_LOCAL_MESSAGES = 200;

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

export interface PendingAskUserQuestionRequest {
  requestId: string;
  runId: string;
  conversationId: string;
  questions: AskUserQuestionItem[];
  status: "pending" | "submitted" | "auto_continued";
  createdAt: string;
}

export interface FallbackNotice {
  fromEngine: string;
  toEngine: string;
  reason: string;
}

export interface TurnUsageMetricsEvent {
  promptTokens?: number;
  completionTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  ttftMs?: number;
  totalLatencyMs?: number;
  model?: string;
  provider?: string;
}

export interface EdgeEventApplyResult {
  messages: ChatMessage[];
  permissions: PendingPermissionRequest[];
  finished: boolean;
  diffPatch?: string;
  usageUpdated?: boolean;
  usageMetrics?: TurnUsageMetricsEvent;
  fallbackNotice?: FallbackNotice;
  /** Structured out-of-band stream error (ZC-29 — never concatenated into `message.content`). */
  streamError?: StreamErrorInfo;
  interruptedPartial?: boolean;
  /** Pending interactive multi-question elicitation (ZC-05 / ZC-26). */
  askUserQuestion?: PendingAskUserQuestionRequest;
  /** Frozen effective runtime snapshot emitted on local harness run start (ZC-32). */
  runtimeSnapshot?: EffectiveRuntimeSnapshot;
  /** Broadcast when a `reconnect_required` config epoch advances in Edge (ZC-32). */
  configEpochChanged?: number;
  /** Turn-level changed files & checkpoint turn ID (ZC-18). */
  turnFiles?: TurnChangedFile[];
  checkpointTurnId?: string;
  /** Optional external session ID for smooth local harness resume (ZC-11 / ZC-32). */
  externalSessionId?: string;
}

export interface CompactionRecord {
  id: string;
  afterMessageId: string;
  summary: string;
  compactedCount: number;
  createdAt: string;
}

export interface AppendCompactionInput {
  conversationId: string;
  summary: string;
  compactedCount: number;
  afterMessageId?: string;
  id?: string;
  createdAt?: string;
}

export interface AppendCompactionResult {
  messages: ChatMessage[];
  record: CompactionRecord;
}

export interface AppendTimelineMarkerInput {
  conversationId: string;
  kind: TimelineMarkerKind;
  label?: string;
  detail?: string | null;
  compactedCount?: number;
  fromModel?: string | null;
  toModel?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
  id?: string;
  createdAt?: string;
}

export interface EditTruncateResult {
  found: boolean;
  messages: ChatMessage[];
  prefixMessages: ChatMessage[];
  editedMessage: ChatMessage | null;
  removedCount: number;
}

export interface RegeneratePrepareResult {
  ok: boolean;
  messages: ChatMessage[];
  prefixMessages: ChatMessage[];
  prompt: string | null;
  targetUserMessage: ChatMessage | null;
  removedCount: number;
}

const DELTA_EVENTS = new Set([
  "run.delta",
  "local_run_delta",
  "text_delta",
  "delta",
  "output_delta",
  "stdout",
  "assistant_delta",
]);
const DONE_EVENTS = new Set([
  "done",
  "run.completed",
  "run_completed",
  "run.cancelled",
  "run_cancelled",
]);
const ERROR_EVENTS = new Set(["error", "run.failed", "run_failed"]);
const COMPACTION_HTML_MARKER_RE = /^<!--\s*fdb:compaction\s+(\{[\s\S]*?\})\s*-->\s*/;
const TIMELINE_HTML_MARKER_RE = /^<!--\s*fdb:marker\s+(\{[\s\S]*?\})\s*-->\s*/;
const COMPACTION_TAG_RE = /^\[compaction(?::(\d+))?\]\s*/i;

function formatPayloadValue(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function readNum(obj: Record<string, unknown> | undefined, keys: readonly string[]): number | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return undefined;
}

function readStr(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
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

export async function readPersistedTranscript(convId: string): Promise<ChatMessage[]> {
  if (!convId) return [];
  try {
    const raw = await Storage.getItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ChatMessage[]) : [];
  } catch {
    return [];
  }
}

export function writePersistedTranscript(convId: string, list: ChatMessage[]): void {
  if (!convId) return;
  try {
    const trimmed = list
      .slice(-MAX_PERSISTED_LOCAL_MESSAGES)
      .map((m) => ({ ...m, streaming: false }));
    void Storage.setItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`, JSON.stringify(trimmed)).catch(
      () => undefined,
    );
  } catch {
    /* ignore storage unavailable in headless mode */
  }
}

export function clearPersistedTranscript(convId: string): void {
  if (!convId) return;
  try {
    void Storage.setItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`, "[]").catch(() => undefined);
  } catch {
    /* ignore */
  }
}

function resolveInnerEventType(rawEvType: string, payload: Record<string, unknown>): string {
  if (rawEvType !== "local_run_event") return rawEvType;
  if (typeof payload.type === "string" && payload.type) return payload.type.toLowerCase();
  if (typeof payload.kind === "string" && payload.kind) return payload.kind.toLowerCase();
  if (
    typeof payload.text === "string" ||
    typeof payload.delta === "string" ||
    typeof payload.content === "string"
  ) {
    return "text_delta";
  }
  return rawEvType;
}

/** Returns true when an EdgeEvent envelope carries a stream text or thinking delta eligible for coalescing. */
export function isCoalesceableEdgeDelta(ev: EdgeEventEnvelope): {
  kind: "text" | "thinking";
  chunk: string;
  runId: string;
  elapsedMs?: number;
  done?: boolean;
} | null {
  const payload = ev.payload ?? {};
  const rawEvType = ev.event_type.toLowerCase();
  const evType = resolveInnerEventType(rawEvType, payload);
  const runId = String(payload.runId ?? payload.run_id ?? "");

  if (DELTA_EVENTS.has(evType)) {
    const chunk = String(payload.text ?? payload.delta ?? payload.content ?? "");
    return chunk ? { kind: "text", chunk, runId } : null;
  }
  if (evType === "run.thinking" || evType === "thinking_delta") {
    const chunk = String(payload.text ?? payload.delta ?? "");
    const elapsedMs = typeof payload.elapsed_ms === "number" ? payload.elapsed_ms : undefined;
    if (!chunk && elapsedMs === undefined && !payload.done) return null;
    return {
      kind: "thinking",
      chunk,
      runId,
      elapsedMs,
      done: Boolean(payload.done),
    };
  }
  return null;
}

function ensureAssistantTail(
  list: ChatMessage[],
  runId: string,
  conversationId: string,
): ChatMessage[] {
  const last = list[list.length - 1];
  if (
    last &&
    last.role === "assistant" &&
    (last.streaming || (runId && last.id === `run-${runId}`))
  ) {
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
}

function mapLastMessage(
  list: ChatMessage[],
  updater: (msg: ChatMessage) => ChatMessage,
): ChatMessage[] {
  const lastIdx = list.length - 1;
  return list.map((m, idx) => (idx === lastIdx ? updater(m) : m));
}

/** Applies a coalesced `{ text, thinking }` delta batch cleanly onto the active assistant message. */
export function applyCoalescedDeltaToMessages(
  messages: ChatMessage[],
  delta: { text: string; thinking: string },
  runId: string,
  conversationId: string,
  thinkingElapsedMs?: number,
): ChatMessage[] {
  if (!delta.text && !delta.thinking) return messages;
  return mapLastMessage(ensureAssistantTail(messages, runId, conversationId), (m) => ({
    ...m,
    content: delta.text ? `${m.content}${delta.text}` : m.content,
    thinking: delta.thinking ? `${m.thinking ?? ""}${delta.thinking}` : m.thinking,
    thinking_elapsed_ms: thinkingElapsedMs ?? m.thinking_elapsed_ms,
    thinking_done:
      Boolean(delta.text) && Boolean(m.thinking || delta.thinking) ? true : m.thinking_done,
    streaming: true,
  }));
}

function applyToolCallEvent(
  messages: ChatMessage[],
  payload: Record<string, unknown>,
  evTsMs: number,
  runId: string,
  conversationId: string,
): ChatMessage[] {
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

  // Preserve extended subagent / file / command metadata on the tool call record.
  const extra: Record<string, unknown> = {};
  const parentToolCallId = readStr(payload, ["parentToolCallId", "parent_tool_call_id"]);
  const subagentType = readStr(payload, ["subagentType", "subagent_type"]);
  const filePath = readStr(payload, ["filePath", "file_path", "path"]);
  const command = readStr(payload, ["command", "cmd"]);
  if (parentToolCallId) extra.parent_tool_call_id = parentToolCallId;
  if (subagentType) extra.subagent_type = subagentType;
  if (filePath) extra.file_path = filePath;
  if (command) extra.command = command;

  const nextTool = {
    id: toolId,
    name: toolName,
    status,
    summary,
    args: rawArgs !== undefined && rawArgs !== null ? formatPayloadValue(rawArgs) : undefined,
    started_at: evTsMs || Date.now(),
    ...extra,
  } as ChatToolCall;

  return mapLastMessage(ensureAssistantTail(messages, runId, conversationId), (m) => {
    const existing = m.tool_calls ?? [];
    const found = existing.some((tc) => tc.id === toolId);
    return {
      ...m,
      tool_calls: found
        ? existing.map((tc) => (tc.id === toolId ? { ...tc, ...nextTool } : tc))
        : [...existing, nextTool],
    };
  });
}

function applyToolResultEvent(
  messages: ChatMessage[],
  payload: Record<string, unknown>,
  evTsMs: number,
  runId: string,
  conversationId: string,
): ChatMessage[] {
  const toolId = String(payload.toolCallId ?? payload.tool_call_id ?? "");
  const toolName = String(payload.toolName ?? payload.tool_name ?? "tool");
  const isErr = Boolean(payload.isError ?? payload.is_error);
  const output =
    payload.output !== undefined && payload.output !== null
      ? formatPayloadValue(payload.output)
      : undefined;
  const durationRaw = payload.duration_ms ?? payload.durationMs;
  const explicitDuration = typeof durationRaw === "number" ? durationRaw : undefined;
  const nextStatus: ChatToolCall["status"] = isErr ? "failed" : "completed";
  const nextSummary = isErr ? t("agent.status.failed") : t("agent.status.done");
  const resultSummary =
    typeof payload.summary === "string" && payload.summary.trim()
      ? payload.summary.trim()
      : undefined;

  const extra: Record<string, unknown> = {};
  const diff = readStr(payload, ["diff", "diffPatch", "diff_patch", "patch"]);
  const addedLines = readNum(payload, ["addedLines", "added_lines", "insertions"]);
  const deletedLines = readNum(payload, ["deletedLines", "deleted_lines", "deletions"]);
  const exitCode = readNum(payload, ["exitCode", "exit_code"]);
  if (diff) extra.diff = diff;
  if (addedLines !== undefined) extra.added_lines = addedLines;
  if (deletedLines !== undefined) extra.deleted_lines = deletedLines;
  if (exitCode !== undefined) extra.exit_code = exitCode;

  return mapLastMessage(ensureAssistantTail(messages, runId, conversationId), (m) => {
    const calls = m.tool_calls ?? [];
    let matched = false;
    const mapped = calls.map((tc) => {
      if (tc.id !== toolId && (toolId || matched || tc.status !== "running")) return tc;
      matched = true;
      const computedDur =
        explicitDuration ??
        (tc.started_at && evTsMs >= tc.started_at ? evTsMs - tc.started_at : tc.duration_ms);
      const hasDescriptive =
        Boolean(tc.summary) &&
        tc.summary !== t("agent.status.running") &&
        tc.summary !== t("agent.status.done") &&
        tc.summary !== t("agent.status.failed");
      return {
        ...tc,
        ...extra,
        status: nextStatus,
        summary: resultSummary ?? (hasDescriptive ? tc.summary : nextSummary),
        output,
        error: isErr ? output ?? t("agent.status.failed") : undefined,
        duration_ms: computedDur,
      };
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
        ...extra,
      } as ChatToolCall);
    }
    return { ...m, tool_calls: mapped };
  });
}

function parseUsageMetrics(payload: Record<string, unknown>): TurnUsageMetricsEvent | undefined {
  const usageObj =
    payload.usage && typeof payload.usage === "object" && !Array.isArray(payload.usage)
      ? (payload.usage as Record<string, unknown>)
      : payload;
  const promptTokens = readNum(usageObj, ["prompt_tokens", "promptTokens", "input_tokens", "inputTokens"]);
  const completionTokens = readNum(usageObj, [
    "completion_tokens",
    "completionTokens",
    "output_tokens",
    "outputTokens",
  ]);
  const cacheReadTokens = readNum(usageObj, [
    "cache_read_tokens",
    "cacheReadTokens",
    "cache_read_input_tokens",
    "cached_tokens",
  ]);
  const cacheWriteTokens = readNum(usageObj, [
    "cache_write_tokens",
    "cacheWriteTokens",
    "cache_creation_input_tokens",
  ]);
  const ttftMs = readNum(payload, ["ttft_ms", "ttftMs"]) ?? readNum(usageObj, ["ttft_ms", "ttftMs"]);
  const totalLatencyMs =
    readNum(payload, ["latency_ms", "latencyMs", "total_latency_ms", "duration_ms"]) ??
    readNum(usageObj, ["latency_ms", "latencyMs"]);
  const model = readStr(payload, ["model", "model_id", "modelId"]);
  const provider = readStr(payload, ["provider", "provider_name", "providerName"]);

  if (
    promptTokens === undefined &&
    completionTokens === undefined &&
    cacheReadTokens === undefined &&
    ttftMs === undefined &&
    totalLatencyMs === undefined
  ) {
    return undefined;
  }
  return {
    promptTokens,
    completionTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ttftMs,
    totalLatencyMs,
    model,
    provider,
  };
}

function parseAskUserQuestionItems(raw: unknown): AskUserQuestionItem[] {
  if (!Array.isArray(raw)) return [];
  const items: AskUserQuestionItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const question = readStr(rec, ["question", "prompt", "title"]);
    if (!question) continue;
    const rawOpts = Array.isArray(rec.options) ? rec.options : [];
    const options = rawOpts
      .map((opt, idx) => {
        if (typeof opt === "string") return { id: `opt-${idx}`, label: opt };
        if (!opt || typeof opt !== "object") return null;
        const o = opt as Record<string, unknown>;
        const label = readStr(o, ["label", "title", "value", "id"]);
        if (!label) return null;
        return {
          id: readStr(o, ["id", "value"]) ?? `opt-${idx}`,
          label,
          description: readStr(o, ["description", "hint"]),
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    items.push({
      id: readStr(rec, ["id"]) ?? `q-${i}`,
      header: readStr(rec, ["header", "label"]),
      question,
      multiSelect: Boolean(rec.multiSelect ?? rec.multi_select),
      allowCustom: rec.allowCustom !== false && rec.allow_custom !== false,
      options,
    });
  }
  return items;
}

function parseTurnFiles(raw: unknown): TurnChangedFile[] {
  if (!Array.isArray(raw)) return [];
  const out: TurnChangedFile[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const filePath = readStr(rec, ["path", "filePath", "file_path"]);
    if (!filePath) continue;
    const statusRaw = String(rec.status ?? "modified").toLowerCase();
    const status: TurnChangedFile["status"] =
      statusRaw === "added" || statusRaw === "created"
        ? "added"
        : statusRaw === "deleted" || statusRaw === "removed"
          ? "deleted"
          : statusRaw === "renamed"
            ? "renamed"
            : "modified";
    out.push({
      path: filePath,
      status,
      addedLines: readNum(rec, ["addedLines", "added_lines", "insertions"]) ?? 0,
      deletedLines: readNum(rec, ["deletedLines", "deleted_lines", "deletions"]) ?? 0,
      baselineHash: readStr(rec, ["baselineHash", "preSha256", "pre_sha256"]) ?? null,
      expectedHash: readStr(rec, ["expectedHash", "expectedSha256", "expected_sha256"]) ?? null,
      currentHash: readStr(rec, ["currentHash", "currentSha256", "current_sha256"]) ?? null,
      ignored: Boolean(rec.ignored),
    });
  }
  return out;
}

/** Applies a single EdgeEvent envelope to workbench message / permission / runtime state. */
export function applyEdgeEventToMessages(
  messages: ChatMessage[],
  permissions: PendingPermissionRequest[],
  ev: EdgeEventEnvelope,
  conversationId: string,
): EdgeEventApplyResult {
  const payload = ev.payload ?? {};
  const runId = String(payload.runId ?? payload.run_id ?? "");
  const rawEvType = ev.event_type.toLowerCase();
  const externalSessionId = readStr(payload, ["externalSessionId", "external_session_id", "sessionId"]);

  if (rawEvType === "runtime_config_changed") {
    const epoch = readNum(payload, ["configEpoch", "config_epoch", "epoch"]);
    return {
      messages,
      permissions,
      finished: false,
      configEpochChanged: epoch,
    };
  }

  if (rawEvType === "local_run_fallback") {
    return {
      messages,
      permissions,
      finished: false,
      fallbackNotice: {
        fromEngine: String(payload.fromEngine ?? payload.fromProfileId ?? ""),
        toEngine: String(payload.toEngine ?? payload.toProfileId ?? ""),
        reason: String(payload.reason ?? ""),
      },
    };
  }

  const evType = resolveInnerEventType(rawEvType, payload);

  if (evType === "effective_runtime_snapshot" || evType === "run.effective_runtime") {
    const rawSnap = (payload.snapshot ?? payload) as unknown as EffectiveRuntimeSnapshot;
    if (rawSnap && typeof rawSnap === "object" && typeof rawSnap.engine === "string") {
      return {
        messages,
        permissions,
        finished: false,
        runtimeSnapshot: rawSnap,
        externalSessionId,
      };
    }
    return { messages, permissions, finished: false, externalSessionId };
  }

  if (
    evType === "ask_user_question" ||
    evType === "run.ask_user_question" ||
    evType === "elicitation.requested"
  ) {
    const requestId = readStr(payload, ["requestId", "request_id"]) ?? `ask-${Date.now()}`;
    const questions = parseAskUserQuestionItems(payload.questions ?? (payload.question ? [payload] : []));
    if (questions.length > 0) {
      return {
        messages,
        permissions,
        finished: false,
        askUserQuestion: {
          requestId,
          runId,
          conversationId,
          questions,
          status: "pending",
          createdAt: new Date(ev.ts_ms || Date.now()).toISOString(),
        },
      };
    }
    return { messages, permissions, finished: false };
  }

  if (evType === "run.file_changes" || evType === "turn_files" || evType === "checkpoint.sealed") {
    const turnFiles = parseTurnFiles(payload.files ?? payload.changedFiles ?? payload.changed_files);
    const checkpointTurnId = readStr(payload, ["turnId", "turn_id", "checkpointId", "checkpoint_id"]);
    return {
      messages,
      permissions,
      finished: false,
      ...(turnFiles.length > 0 ? { turnFiles } : {}),
      ...(checkpointTurnId ? { checkpointTurnId } : {}),
    };
  }

  if (DELTA_EVENTS.has(evType)) {
    const chunk = String(payload.text ?? payload.delta ?? payload.content ?? "");
    if (!chunk) return { messages, permissions, finished: false, externalSessionId };
    const updated = mapLastMessage(ensureAssistantTail(messages, runId, conversationId), (m) => ({
      ...m,
      content: `${m.content}${chunk}`,
      thinking_done: m.thinking ? true : m.thinking_done,
      streaming: true,
    }));
    return { messages: updated, permissions, finished: false, externalSessionId };
  }

  if (evType === "run.thinking" || evType === "thinking_delta") {
    const chunk = String(payload.text ?? payload.delta ?? "");
    const elapsedMs = typeof payload.elapsed_ms === "number" ? payload.elapsed_ms : undefined;
    if (!chunk && elapsedMs === undefined && !payload.done) {
      return { messages, permissions, finished: false, externalSessionId };
    }
    const updated = mapLastMessage(ensureAssistantTail(messages, runId, conversationId), (m) => ({
      ...m,
      thinking: `${m.thinking ?? ""}${chunk}`,
      thinking_done: Boolean(payload.done),
      thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms,
      streaming: true,
    }));
    return { messages: updated, permissions, finished: false, externalSessionId };
  }

  if (evType === "run.tool_call" || evType === "tool_call") {
    return {
      messages: applyToolCallEvent(messages, payload, ev.ts_ms, runId, conversationId),
      permissions,
      finished: false,
      externalSessionId,
    };
  }
  if (evType === "run.tool_result" || evType === "tool_result") {
    return {
      messages: applyToolResultEvent(messages, payload, ev.ts_ms, runId, conversationId),
      permissions,
      finished: false,
      externalSessionId,
    };
  }

  if (evType === "permission.requested" || evType === "permission_request") {
    const requestId = String(payload.requestId ?? payload.request_id ?? `perm-${Date.now()}`);
    if (permissions.some((p) => p.requestId === requestId)) {
      return { messages, permissions, finished: false };
    }
    const riskRaw = String(
      payload.riskLevel ?? payload.risk_level ?? payload.rawKind ?? "medium",
    ).toLowerCase();
    const previewSource =
      payload.payloadPreview ?? payload.command ?? payload.input ?? payload.description ?? "";
    const nextPerm: PendingPermissionRequest = {
      requestId,
      runId,
      toolName: String(payload.toolName ?? payload.tool_name ?? "workspace.exec"),
      title: String(payload.title ?? payload.description ?? t("agent.err.execCmd")),
      payloadPreview: formatPayloadValue(previewSource),
      riskLevel: riskRaw === "low" || riskRaw === "high" ? riskRaw : "medium",
      status: "pending",
    };
    return { messages, permissions: [...permissions, nextPerm], finished: false };
  }

  if (evType === "run.diff_patch" || evType === "diff_patch") {
    return {
      messages,
      permissions,
      finished: false,
      diffPatch: String(payload.diff ?? payload.patch ?? "") || undefined,
    };
  }
  if (evType === "usage" || evType === "run.usage") {
    return {
      messages,
      permissions,
      finished: false,
      usageUpdated: true,
      usageMetrics: parseUsageMetrics(payload),
    };
  }

  if (DONE_EVENTS.has(evType)) {
    const finalContent = typeof payload.content === "string" ? payload.content : "";
    const base =
      finalContent && messages.length === 0
        ? ensureAssistantTail(messages, runId, conversationId)
        : messages;
    const updated = mapLastMessage(base, (m) =>
      m.role !== "assistant"
        ? m
        : {
            ...m,
            content: m.content || finalContent,
            thinking_done: m.thinking ? true : m.thinking_done,
            streaming: false,
            tool_calls: (m.tool_calls ?? []).map((tc) =>
              tc.status === "running"
                ? { ...tc, status: "completed" as const, summary: t("agent.status.done") }
                : tc,
            ),
          },
    );
    const usageMetrics = parseUsageMetrics(payload);
    const turnFiles = parseTurnFiles(payload.files ?? payload.changedFiles);
    const checkpointTurnId = readStr(payload, ["turnId", "turn_id", "checkpointId"]);
    return {
      messages: updated,
      permissions,
      finished: true,
      usageUpdated: Boolean(payload.usage || usageMetrics),
      usageMetrics,
      ...(turnFiles.length > 0 ? { turnFiles } : {}),
      ...(checkpointTurnId ? { checkpointTurnId } : {}),
      externalSessionId,
    };
  }

  if (ERROR_EVENTS.has(evType)) {
    const errMsg = String(payload.message ?? payload.error ?? payload.code ?? t("agent.err.execFailed"));
    const recoverable = payload.recoverable === true;
    const base = ensureAssistantTail(messages, runId, conversationId);
    const tail = base[base.length - 1];
    const hasPartialContent = Boolean(
      tail &&
        tail.role === "assistant" &&
        (tail.content.trim().length > 0 || (tail.thinking?.trim().length ?? 0) > 0),
    );
    const streamError = classifyStreamError({
      errorCode: readStr(payload, ["error_code", "errorCode", "code"]),
      httpStatus: readNum(payload, ["http_status", "httpStatus", "status"]),
      message: errMsg,
      retryAfterSec: readNum(payload, ["retry_after_sec", "retryAfterSec", "retry_after"]),
      providerId: readStr(payload, ["provider_id", "providerId"]),
      providerName: readStr(payload, ["provider_name", "providerName"]),
      modelId: readStr(payload, ["model", "model_id", "modelId"]),
      traceId: readStr(payload, ["trace_id", "traceId", "request_id", "requestId"]),
      rawDetail: readStr(payload, ["raw_detail", "rawDetail", "detail"]),
      hasPartialContent,
    });

    // ZC-29 invariant: NEVER concatenate error strings into `message.content`!
    // Preserve partial content intact and attach structured `streamError` in metadata.
    const updated = mapLastMessage(base, (m) =>
      m.role !== "assistant"
        ? m
        : {
            ...m,
            thinking_done: m.thinking && !recoverable ? true : m.thinking_done,
            streaming: recoverable,
            metadata: {
              ...(m.metadata ?? {}),
              streamError,
              interruptedPartial: hasPartialContent && !recoverable,
            },
            tool_calls: recoverable
              ? m.tool_calls
              : (m.tool_calls ?? []).map((tc) =>
                  tc.status === "running"
                    ? { ...tc, status: "failed" as const, summary: t("agent.status.failed") }
                    : tc,
                ),
          },
    );
    return {
      messages: updated,
      permissions,
      finished: !recoverable,
      streamError,
      interruptedPartial: hasPartialContent && !recoverable,
      externalSessionId,
    };
  }

  return { messages, permissions, finished: false, externalSessionId };
}

/* ── Context Compaction & Unified Timeline Markers (ZC-16) ────────────── */

function normalizeCount(val: unknown): number {
  const num = Number(val ?? 0);
  return Number.isFinite(num) ? Math.max(0, Math.floor(num)) : 0;
}

function parseCompactionMessage(msg: ChatMessage, fallbackAfterId: string): CompactionRecord | null {
  if (msg.role !== "system") return null;
  const raw = msg.content.trim();
  if (!raw) return null;

  const markerMatch = COMPACTION_HTML_MARKER_RE.exec(raw);
  if (markerMatch) {
    try {
      const meta = JSON.parse(markerMatch[1]) as Record<string, unknown>;
      const after = typeof meta.afterMessageId === "string" ? meta.afterMessageId.trim() : "";
      return {
        id: msg.id,
        afterMessageId: after || fallbackAfterId,
        summary: raw.slice(markerMatch[0].length).trim(),
        compactedCount: normalizeCount(meta.compactedCount ?? meta.compacted_count),
        createdAt: msg.created_at,
      };
    } catch {
      return null;
    }
  }

  if (raw.startsWith("{") && raw.endsWith("}")) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.type !== "compaction") return null;
      const afterRaw = parsed.afterMessageId ?? parsed.after_message_id;
      return {
        id: msg.id,
        afterMessageId: (typeof afterRaw === "string" ? afterRaw.trim() : "") || fallbackAfterId,
        summary: typeof parsed.summary === "string" ? parsed.summary.trim() : "",
        compactedCount: normalizeCount(parsed.compactedCount ?? parsed.compacted_count),
        createdAt: msg.created_at,
      };
    } catch {
      return null;
    }
  }

  const tagMatch = COMPACTION_TAG_RE.exec(raw);
  return tagMatch
    ? {
        id: msg.id,
        afterMessageId: fallbackAfterId,
        summary: raw.slice(tagMatch[0].length).trim(),
        compactedCount: normalizeCount(tagMatch[1]),
        createdAt: msg.created_at,
      }
    : null;
}

/** Parses any system timeline milestone message (`compaction`, `model_change`, `worktree_*`, `system`). */
export function parseTimelineMarkerMessage(msg: ChatMessage): TimelineMarkerData | null {
  if (msg.role !== "system") return null;
  const compaction = parseCompactionMessage(msg, "");
  if (compaction) {
    return {
      id: compaction.id,
      kind: "compaction",
      compactedCount: compaction.compactedCount,
      detail: compaction.summary || null,
      createdAt: compaction.createdAt,
    };
  }
  const raw = msg.content.trim();
  const match = TIMELINE_HTML_MARKER_RE.exec(raw);
  if (!match) return null;
  try {
    const meta = JSON.parse(match[1]) as Record<string, unknown>;
    const kindRaw = String(meta.kind ?? "system");
    const kind: TimelineMarkerKind =
      kindRaw === "compaction" ||
      kindRaw === "model_change" ||
      kindRaw === "worktree_created" ||
      kindRaw === "worktree_merged"
        ? kindRaw
        : "system";
    const trailingDetail = raw.slice(match[0].length).trim();
    return {
      id: msg.id,
      kind,
      label: typeof meta.label === "string" ? meta.label : undefined,
      detail: trailingDetail || (typeof meta.detail === "string" ? meta.detail : null),
      compactedCount:
        meta.compactedCount !== undefined ? normalizeCount(meta.compactedCount) : undefined,
      fromModel: typeof meta.fromModel === "string" ? meta.fromModel : null,
      toModel: typeof meta.toModel === "string" ? meta.toModel : null,
      branch: typeof meta.branch === "string" ? meta.branch : null,
      worktreePath: typeof meta.worktreePath === "string" ? meta.worktreePath : null,
      createdAt: msg.created_at,
    };
  } catch {
    return null;
  }
}

export function isTimelineMarkerMessage(msg: ChatMessage): boolean {
  return parseTimelineMarkerMessage(msg) !== null;
}

/** Appends a persisted `TimelineMarkerData` system milestone (`model_change` / `worktree_*` / `system`). */
export function appendTimelineMarker(
  messages: readonly ChatMessage[],
  input: AppendTimelineMarkerInput,
): { messages: ChatMessage[]; marker: TimelineMarkerData; message: ChatMessage } {
  const createdAt = input.createdAt?.trim() || new Date().toISOString();
  const id = input.id?.trim() || `marker-${input.kind}-${Date.now()}-${messages.length}`;
  const marker: TimelineMarkerData = {
    id,
    kind: input.kind,
    ...(input.label ? { label: input.label } : {}),
    ...(input.detail ? { detail: input.detail } : {}),
    ...(input.compactedCount !== undefined ? { compactedCount: input.compactedCount } : {}),
    ...(input.fromModel ? { fromModel: input.fromModel } : {}),
    ...(input.toModel ? { toModel: input.toModel } : {}),
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
    createdAt,
  };
  const header = `<!-- fdb:marker ${JSON.stringify({
    kind: marker.kind,
    label: marker.label,
    compactedCount: marker.compactedCount,
    fromModel: marker.fromModel,
    toModel: marker.toModel,
    branch: marker.branch,
    worktreePath: marker.worktreePath,
  })} -->`;
  const message: ChatMessage = {
    id,
    conversation_id: input.conversationId,
    role: "system",
    content: marker.detail ? `${header}\n${marker.detail}` : header,
    metadata: { timelineMarker: marker },
    created_at: createdAt,
  };
  return { messages: [...messages, message], marker, message };
}

/** Returns true when a `ChatMessage` encodes a persisted context-compaction summary marker. */
export function isCompactionMessage(msg: ChatMessage): boolean {
  return parseCompactionMessage(msg, "") !== null;
}

/** Extracts ordered `CompactionRecord` items encoded within conversation messages. */
export function extractCompactionRecords(messages: readonly ChatMessage[]): CompactionRecord[] {
  const records: CompactionRecord[] = [];
  let lastRegularId = "";
  for (const msg of messages) {
    const parsed = parseCompactionMessage(msg, lastRegularId);
    if (parsed) records.push(parsed);
    else if (!isTimelineMarkerMessage(msg)) lastRegularId = msg.id;
  }
  return records;
}

/** Appends a persisted compaction marker message and returns the updated transcript + record. */
export function appendCompactionRecord(
  messages: readonly ChatMessage[],
  input: AppendCompactionInput,
): AppendCompactionResult {
  let fallbackAfterId = "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!isCompactionMessage(messages[i]) && !isTimelineMarkerMessage(messages[i])) {
      fallbackAfterId = messages[i].id;
      break;
    }
  }
  const afterMessageId = input.afterMessageId?.trim() || fallbackAfterId;
  const compactedCount = normalizeCount(input.compactedCount);
  const summary = input.summary.trim();
  const createdAt = input.createdAt?.trim() || new Date().toISOString();
  const id = input.id?.trim() || `compact-${Date.now()}-${messages.length}`;
  const record: CompactionRecord = { id, afterMessageId, summary, compactedCount, createdAt };
  const marker = `<!-- fdb:compaction ${JSON.stringify({ afterMessageId, compactedCount })} -->`;
  const compactionMsg: ChatMessage = {
    id,
    conversation_id: input.conversationId,
    role: "system",
    content: summary ? `${marker}\n${summary}` : marker,
    created_at: createdAt,
  };
  return { messages: [...messages, compactionMsg], record };
}

/* ── Edit-and-Resend & Regenerate Pure Reducers ───────────────────────── */

/** Truncates downstream messages after an edited user message and replaces its content. */
export function truncateMessagesForEdit(
  messages: readonly ChatMessage[],
  messageId: string,
  nextContent: string,
): EditTruncateResult {
  const copy = [...messages];
  const trimmed = nextContent.trim();
  const idx = messageId && trimmed ? messages.findIndex((m) => m.id === messageId) : -1;
  if (idx < 0 || messages[idx].role !== "user") {
    return { found: false, messages: copy, prefixMessages: copy, editedMessage: null, removedCount: 0 };
  }
  const prefixMessages = messages.slice(0, idx);
  const editedMessage: ChatMessage = { ...messages[idx], content: trimmed };
  return {
    found: true,
    messages: [...prefixMessages, editedMessage],
    prefixMessages,
    editedMessage,
    removedCount: messages.length - idx - 1,
  };
}

/** Prepares conversation history for regenerating an assistant reply (defaults to latest). */
export function prepareMessagesForRegenerate(
  messages: readonly ChatMessage[],
  assistantMessageId?: string,
): RegeneratePrepareResult {
  const copy = [...messages];
  const fail = (): RegeneratePrepareResult => ({
    ok: false,
    messages: copy,
    prefixMessages: copy,
    prompt: null,
    targetUserMessage: null,
    removedCount: 0,
  });
  let targetIdx = -1;
  if (assistantMessageId) {
    targetIdx = messages.findIndex((m) => m.id === assistantMessageId);
    if (targetIdx < 0 || messages[targetIdx].role !== "assistant") return fail();
  } else {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === "assistant") {
        targetIdx = i;
        break;
      }
    }
  }
  if (targetIdx < 0) return fail();

  let userIdx = -1;
  for (let i = targetIdx - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") {
      userIdx = i;
      break;
    }
  }
  if (userIdx < 0 || !messages[userIdx].content.trim()) return fail();
  const targetUserMessage = messages[userIdx];
  return {
    ok: true,
    messages: messages.slice(0, targetIdx),
    prefixMessages: messages.slice(0, userIdx),
    prompt: targetUserMessage.content.trim(),
    targetUserMessage,
    removedCount: messages.length - targetIdx,
  };
}
