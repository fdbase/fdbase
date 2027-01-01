/**
 * Pure EdgeEvent reducer, local transcript persistence, context compaction records,
 * and edit-resend / regenerate message reducers for the FDBase NSH Agent Workbench.
 */
import { Storage } from "nsh";
import { t } from "../../lib/i18n";
import type { ChatMessage, ChatToolCall, EdgeEventEnvelope } from "../../lib/types";

export const LOCAL_TRANSCRIPT_PREFIX = "fdbase.agent.transcript.";
export const MAX_PERSISTED_LOCAL_MESSAGES = 200;

export interface PendingPermissionRequest {
  requestId: string; runId: string; toolName: string; title: string; payloadPreview: string;
  riskLevel: "low" | "medium" | "high";
  status: "pending" | "submitting" | "approve_once" | "allow_workspace" | "deny";
  error?: string | null;
}
export type PermissionDecision = "approve_once" | "allow_workspace" | "deny";
export interface FallbackNotice { fromEngine: string; toEngine: string; reason: string; }
export interface EdgeEventApplyResult {
  messages: ChatMessage[]; permissions: PendingPermissionRequest[]; finished: boolean;
  diffPatch?: string; usageUpdated?: boolean; fallbackNotice?: FallbackNotice;
}
export interface CompactionRecord {
  id: string; afterMessageId: string; summary: string; compactedCount: number; createdAt: string;
}
export interface AppendCompactionInput {
  conversationId: string; summary: string; compactedCount: number;
  afterMessageId?: string; id?: string; createdAt?: string;
}
export interface AppendCompactionResult { messages: ChatMessage[]; record: CompactionRecord; }
export interface EditTruncateResult {
  found: boolean; messages: ChatMessage[]; prefixMessages: ChatMessage[];
  editedMessage: ChatMessage | null; removedCount: number;
}
export interface RegeneratePrepareResult {
  ok: boolean; messages: ChatMessage[]; prefixMessages: ChatMessage[];
  prompt: string | null; targetUserMessage: ChatMessage | null; removedCount: number;
}

const DELTA_EVENTS = new Set(["run.delta", "local_run_delta", "text_delta", "delta", "output_delta", "stdout", "assistant_delta"]);
const DONE_EVENTS = new Set(["done", "run.completed", "run_completed", "run.cancelled", "run_cancelled"]);
const ERROR_EVENTS = new Set(["error", "run.failed", "run_failed"]);
const COMPACTION_HTML_MARKER_RE = /^<!--\s*fdb:compaction\s+(\{[\s\S]*?\})\s*-->\s*/;
const COMPACTION_TAG_RE = /^\[compaction(?::(\d+))?\]\s*/i;

function formatPayloadValue(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val;
  try { return JSON.stringify(val, null, 2); } catch { return String(val); }
}

/** Merges server-fetched messages with persisted local harness messages without duplicates. */
export function mergeConversationMessages(serverMsgs: ChatMessage[], localMsgs: ChatMessage[]): ChatMessage[] {
  if (localMsgs.length === 0) return serverMsgs;
  if (serverMsgs.length === 0) return localMsgs;
  const seen = new Set(serverMsgs.map((m) => m.id));
  const merged = [...serverMsgs];
  for (const lm of localMsgs) {
    if (!seen.has(lm.id)) { seen.add(lm.id); merged.push(lm); }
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
  } catch { return []; }
}

export function writePersistedTranscript(convId: string, list: ChatMessage[]): void {
  if (!convId) return;
  try {
    const trimmed = list.slice(-MAX_PERSISTED_LOCAL_MESSAGES).map((m) => ({ ...m, streaming: false }));
    void Storage.setItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`, JSON.stringify(trimmed)).catch(() => undefined);
  } catch { /* ignore storage unavailable in headless mode */ }
}

export function clearPersistedTranscript(convId: string): void {
  if (!convId) return;
  try { void Storage.setItem(`${LOCAL_TRANSCRIPT_PREFIX}${convId}`, "[]").catch(() => undefined); } catch { /* ignore */ }
}

function resolveInnerEventType(rawEvType: string, payload: Record<string, unknown>): string {
  if (rawEvType !== "local_run_event") return rawEvType;
  if (typeof payload.type === "string" && payload.type) return payload.type.toLowerCase();
  if (typeof payload.kind === "string" && payload.kind) return payload.kind.toLowerCase();
  if (typeof payload.text === "string" || typeof payload.delta === "string" || typeof payload.content === "string") {
    return "text_delta";
  }
  return rawEvType;
}

function ensureAssistantTail(list: ChatMessage[], runId: string, conversationId: string): ChatMessage[] {
  const last = list[list.length - 1];
  if (last && last.role === "assistant" && (last.streaming || (runId && last.id === `run-${runId}`))) return list;
  return [
    ...list,
    { id: runId ? `run-${runId}` : `msg-${Date.now()}`, conversation_id: conversationId, role: "assistant", content: "", streaming: true, tool_calls: [], created_at: new Date().toISOString() },
  ];
}

function mapLastMessage(list: ChatMessage[], updater: (msg: ChatMessage) => ChatMessage): ChatMessage[] {
  const lastIdx = list.length - 1;
  return list.map((m, idx) => (idx === lastIdx ? updater(m) : m));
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
      : status === "failed" ? t("agent.status.failed") : status === "completed" ? t("agent.status.done") : t("agent.status.running");
  const rawArgs = payload.args ?? payload.input ?? payload.arguments;
  const nextTool: ChatToolCall = {
    id: toolId, name: toolName, status, summary,
    args: rawArgs !== undefined && rawArgs !== null ? formatPayloadValue(rawArgs) : undefined,
    started_at: evTsMs || Date.now(),
  };
  return mapLastMessage(ensureAssistantTail(messages, runId, conversationId), (m) => {
    const existing = m.tool_calls ?? [];
    const found = existing.some((tc) => tc.id === toolId);
    return {
      ...m,
      tool_calls: found ? existing.map((tc) => (tc.id === toolId ? { ...tc, ...nextTool } : tc)) : [...existing, nextTool],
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
  const output = payload.output !== undefined && payload.output !== null ? formatPayloadValue(payload.output) : undefined;
  const durationRaw = payload.duration_ms ?? payload.durationMs;
  const explicitDuration = typeof durationRaw === "number" ? durationRaw : undefined;
  const nextStatus: ChatToolCall["status"] = isErr ? "failed" : "completed";
  const nextSummary = isErr ? t("agent.status.failed") : t("agent.status.done");
  const resultSummary = typeof payload.summary === "string" && payload.summary.trim() ? payload.summary.trim() : undefined;
  return mapLastMessage(ensureAssistantTail(messages, runId, conversationId), (m) => {
    const calls = m.tool_calls ?? [];
    let matched = false;
    const mapped = calls.map((tc) => {
      if (tc.id !== toolId && (toolId || matched || tc.status !== "running")) return tc;
      matched = true;
      const computedDur = explicitDuration ?? (tc.started_at && evTsMs >= tc.started_at ? evTsMs - tc.started_at : tc.duration_ms);
      const hasDescriptive =
        Boolean(tc.summary) &&
        tc.summary !== t("agent.status.running") &&
        tc.summary !== t("agent.status.done") &&
        tc.summary !== t("agent.status.failed");
      return {
        ...tc,
        status: nextStatus,
        summary: resultSummary ?? (hasDescriptive ? tc.summary : nextSummary),
        output,
        error: isErr ? output ?? t("agent.status.failed") : undefined,
        duration_ms: computedDur,
      };
    });
    if (!matched && toolId) {
      mapped.push({
        id: toolId, name: toolName, status: nextStatus, summary: nextSummary, output,
        error: isErr ? output ?? t("agent.status.failed") : undefined, duration_ms: explicitDuration,
      });
    }
    return { ...m, tool_calls: mapped };
  });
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
  if (DELTA_EVENTS.has(evType)) {
    const chunk = String(payload.text ?? payload.delta ?? payload.content ?? "");
    if (!chunk) return { messages, permissions, finished: false };
    const updated = mapLastMessage(ensureAssistantTail(messages, runId, conversationId), (m) => ({
      ...m, content: `${m.content}${chunk}`, thinking_done: m.thinking ? true : m.thinking_done, streaming: true,
    }));
    return { messages: updated, permissions, finished: false };
  }

  if (evType === "run.thinking" || evType === "thinking_delta") {
    const chunk = String(payload.text ?? payload.delta ?? "");
    const elapsedMs = typeof payload.elapsed_ms === "number" ? payload.elapsed_ms : undefined;
    if (!chunk && elapsedMs === undefined) return { messages, permissions, finished: false };
    const updated = mapLastMessage(ensureAssistantTail(messages, runId, conversationId), (m) => ({
      ...m,
      thinking: `${m.thinking ?? ""}${chunk}`,
      thinking_done: Boolean(payload.done),
      thinking_elapsed_ms: elapsedMs ?? m.thinking_elapsed_ms,
      streaming: true,
    }));
    return { messages: updated, permissions, finished: false };
  }

  if (evType === "run.tool_call" || evType === "tool_call") {
    return { messages: applyToolCallEvent(messages, payload, ev.ts_ms, runId, conversationId), permissions, finished: false };
  }
  if (evType === "run.tool_result" || evType === "tool_result") {
    return { messages: applyToolResultEvent(messages, payload, ev.ts_ms, runId, conversationId), permissions, finished: false };
  }

  if (evType === "permission.requested" || evType === "permission_request") {
    const requestId = String(payload.requestId ?? payload.request_id ?? `perm-${Date.now()}`);
    if (permissions.some((p) => p.requestId === requestId)) return { messages, permissions, finished: false };
    const riskRaw = String(payload.riskLevel ?? payload.risk_level ?? payload.rawKind ?? "medium").toLowerCase();
    const previewSource = payload.payloadPreview ?? payload.command ?? payload.input ?? payload.description ?? "";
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
    return { messages, permissions, finished: false, diffPatch: String(payload.diff ?? payload.patch ?? "") || undefined };
  }
  if (evType === "usage" || evType === "run.usage") {
    return { messages, permissions, finished: false, usageUpdated: true };
  }

  if (DONE_EVENTS.has(evType)) {
    const finalContent = typeof payload.content === "string" ? payload.content : "";
    const base = finalContent && messages.length === 0 ? ensureAssistantTail(messages, runId, conversationId) : messages;
    const updated = mapLastMessage(base, (m) =>
      m.role !== "assistant"
        ? m
        : {
            ...m,
            content: m.content || finalContent,
            thinking_done: m.thinking ? true : m.thinking_done,
            streaming: false,
            tool_calls: (m.tool_calls ?? []).map((tc) =>
              tc.status === "running" ? { ...tc, status: "completed" as const, summary: t("agent.status.done") } : tc,
            ),
          },
    );
    return { messages: updated, permissions, finished: true, usageUpdated: Boolean(payload.usage) };
  }

  if (ERROR_EVENTS.has(evType)) {
    const errMsg = String(payload.message ?? payload.error ?? payload.code ?? t("agent.err.execFailed"));
    const recoverable = payload.recoverable === true;
    const updated = mapLastMessage(ensureAssistantTail(messages, runId, conversationId), (m) =>
      m.role !== "assistant"
        ? m
        : {
            ...m,
            content: `${m.content}${errMsg ? t("agent.err.inlinePrefix", { msg: errMsg }) : ""}`,
            thinking_done: m.thinking && !recoverable ? true : m.thinking_done,
            streaming: recoverable,
            tool_calls: recoverable
              ? m.tool_calls
              : (m.tool_calls ?? []).map((tc) =>
                  tc.status === "running" ? { ...tc, status: "failed" as const, summary: t("agent.status.failed") } : tc,
                ),
          },
    );
    return { messages: updated, permissions, finished: !recoverable };
  }

  return { messages, permissions, finished: false };
}

/* ── Context Compaction Records ───────────────────────────────────────── */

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
        id: msg.id, afterMessageId: after || fallbackAfterId,
        summary: raw.slice(markerMatch[0].length).trim(),
        compactedCount: normalizeCount(meta.compactedCount ?? meta.compacted_count), createdAt: msg.created_at,
      };
    } catch { return null; }
  }

  if (raw.startsWith("{") && raw.endsWith("}")) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.type !== "compaction") return null;
      const afterRaw = parsed.afterMessageId ?? parsed.after_message_id;
      return {
        id: msg.id, afterMessageId: (typeof afterRaw === "string" ? afterRaw.trim() : "") || fallbackAfterId,
        summary: typeof parsed.summary === "string" ? parsed.summary.trim() : "",
        compactedCount: normalizeCount(parsed.compactedCount ?? parsed.compacted_count), createdAt: msg.created_at,
      };
    } catch { return null; }
  }

  const tagMatch = COMPACTION_TAG_RE.exec(raw);
  return tagMatch
    ? { id: msg.id, afterMessageId: fallbackAfterId, summary: raw.slice(tagMatch[0].length).trim(), compactedCount: normalizeCount(tagMatch[1]), createdAt: msg.created_at }
    : null;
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
    else lastRegularId = msg.id;
  }
  return records;
}

/** Appends a persisted compaction marker message and returns the updated transcript + record. */
export function appendCompactionRecord(messages: readonly ChatMessage[], input: AppendCompactionInput): AppendCompactionResult {
  let fallbackAfterId = "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!isCompactionMessage(messages[i])) { fallbackAfterId = messages[i].id; break; }
  }
  const afterMessageId = input.afterMessageId?.trim() || fallbackAfterId;
  const compactedCount = normalizeCount(input.compactedCount);
  const summary = input.summary.trim();
  const createdAt = input.createdAt?.trim() || new Date().toISOString();
  const id = input.id?.trim() || `compact-${Date.now()}-${messages.length}`;
  const record: CompactionRecord = { id, afterMessageId, summary, compactedCount, createdAt };
  const marker = `<!-- fdb:compaction ${JSON.stringify({ afterMessageId, compactedCount })} -->`;
  const compactionMsg: ChatMessage = {
    id, conversation_id: input.conversationId, role: "system", content: summary ? `${marker}\n${summary}` : marker, created_at: createdAt,
  };
  return { messages: [...messages, compactionMsg], record };
}

/* ── Edit-and-Resend & Regenerate Pure Reducers ───────────────────────── */

/** Truncates downstream messages after an edited user message and replaces its content. */
export function truncateMessagesForEdit(messages: readonly ChatMessage[], messageId: string, nextContent: string): EditTruncateResult {
  const copy = [...messages];
  const trimmed = nextContent.trim();
  const idx = messageId && trimmed ? messages.findIndex((m) => m.id === messageId) : -1;
  if (idx < 0 || messages[idx].role !== "user") {
    return { found: false, messages: copy, prefixMessages: copy, editedMessage: null, removedCount: 0 };
  }
  const prefixMessages = messages.slice(0, idx);
  const editedMessage: ChatMessage = { ...messages[idx], content: trimmed };
  return { found: true, messages: [...prefixMessages, editedMessage], prefixMessages, editedMessage, removedCount: messages.length - idx - 1 };
}

/** Prepares conversation history for regenerating an assistant reply (defaults to latest). */
export function prepareMessagesForRegenerate(messages: readonly ChatMessage[], assistantMessageId?: string): RegeneratePrepareResult {
  const copy = [...messages];
  const fail = (): RegeneratePrepareResult => ({
    ok: false, messages: copy, prefixMessages: copy, prompt: null, targetUserMessage: null, removedCount: 0,
  });
  let targetIdx = -1;
  if (assistantMessageId) {
    targetIdx = messages.findIndex((m) => m.id === assistantMessageId);
    if (targetIdx < 0 || messages[targetIdx].role !== "assistant") return fail();
  } else {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === "assistant") { targetIdx = i; break; }
    }
  }
  if (targetIdx < 0) return fail();

  let userIdx = -1;
  for (let i = targetIdx - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") { userIdx = i; break; }
  }
  if (userIdx < 0 || !messages[userIdx].content.trim()) return fail();
  const targetUserMessage = messages[userIdx];
  return {
    ok: true, messages: messages.slice(0, targetIdx), prefixMessages: messages.slice(0, userIdx),
    prompt: targetUserMessage.content.trim(), targetUserMessage, removedCount: messages.length - targetIdx,
  };
}
