/**
 * Context compaction records and edit-resend / regenerate pure reducers for the FDBase NSH Agent Workbench.
 * EdgeEvent reduction and transcript persistence are re-exported from the single production source
 * of truth (`./agentEdgeReducer`) to prevent duplicate diverged implementations.
 */
import type { ChatMessage } from "../../lib/types";

export {
  applyEdgeEventToMessages,
  clearPersistedTranscript,
  LOCAL_TRANSCRIPT_PREFIX,
  MAX_PERSISTED_LOCAL_MESSAGES,
  mergeConversationMessages,
  readPersistedTranscript,
  writePersistedTranscript,
} from "./agentEdgeReducer";
export type {
  EdgeEventApplyResult,
  FallbackNotice,
  PendingPermissionRequest,
  PermissionDecision,
} from "./agentTypes";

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
  targetAssistantMessage: ChatMessage | null;
  removedCount: number;
}

const COMPACTION_HTML_MARKER_RE = /^<!--\s*fdb:compaction\s+(\{[\s\S]*?\})\s*-->\s*/;
const COMPACTION_TAG_RE = /^\[compaction(?::(\d+))?\]\s*/i;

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
export function appendCompactionRecord(
  messages: readonly ChatMessage[],
  input: AppendCompactionInput,
): AppendCompactionResult {
  let fallbackAfterId = "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (!isCompactionMessage(messages[i])) {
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
    targetAssistantMessage: null,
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
  const targetAssistantMessage = messages[targetIdx];
  return {
    ok: true,
    messages: messages.slice(0, targetIdx),
    prefixMessages: messages.slice(0, userIdx),
    prompt: targetUserMessage.content.trim(),
    targetUserMessage,
    targetAssistantMessage,
    removedCount: messages.length - targetIdx,
  };
}
