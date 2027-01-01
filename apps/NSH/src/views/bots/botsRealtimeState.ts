/**
 * Pure real-time streaming state reducers, incremental message merging,
 * per-thread draft/queue isolation, request race-condition guard, and
 * Three Dots attention protection for `BotsView`.
 */
import type {
  BotAttentionDot,
  BotReplyDeltaEvent,
  BotThinkingDeltaEvent,
  BotThreadMessage,
  BotToolStepEvent,
} from "../../lib/types";
import { normalizeToolStepStatus, type ToolTraceStep } from "./MessageRichBlocks";

export interface BotStreamingDraft {
  thread_id: string;
  bot_id: string;
  bot_name: string;
  bot_slug: string;
  thinking: string;
  thinking_started_at?: number;
  thinking_elapsed_ms?: number;
  thinking_done?: boolean;
  content: string;
  steps: ToolTraceStep[];
  done: boolean;
  updated_at: number;
}

export type BotStreamingDraftMap = Record<string, BotStreamingDraft>;

/** Canonical composite key isolating streaming drafts per `(threadId, botId)`. */
export function draftKey(threadId: string, botId: string): string {
  return `${threadId}:${botId}`;
}

export function reduceDraftReplyDelta(
  map: BotStreamingDraftMap,
  ev: BotReplyDeltaEvent,
  nowMs = Date.now(),
): BotStreamingDraftMap {
  if (!ev.thread_id || !ev.bot_id) return map;
  const key = draftKey(ev.thread_id, ev.bot_id);
  const prev = map[key];
  const activePrev = prev && !prev.done ? prev : undefined;
  const hasPrevThinking = Boolean(activePrev?.thinking);
  const thinkingDone =
    hasPrevThinking && (Boolean(ev.delta) || Boolean(ev.done))
      ? true
      : activePrev?.thinking_done;
  const thinkingElapsedMs =
    thinkingDone && !activePrev?.thinking_done && activePrev?.thinking_started_at
      ? Math.max(100, nowMs - activePrev.thinking_started_at)
      : activePrev?.thinking_elapsed_ms;

  return {
    ...map,
    [key]: {
      thread_id: ev.thread_id,
      bot_id: ev.bot_id,
      bot_slug: ev.bot_slug || activePrev?.bot_slug || prev?.bot_slug || "bot",
      bot_name:
        ev.bot_name ||
        activePrev?.bot_name ||
        prev?.bot_name ||
        ev.bot_slug ||
        "AI 同事",
      thinking: activePrev?.thinking ?? "",
      thinking_started_at: activePrev?.thinking_started_at,
      thinking_elapsed_ms: thinkingElapsedMs,
      thinking_done: thinkingDone,
      content: `${activePrev?.content ?? ""}${ev.delta}`,
      steps: activePrev?.steps ?? [],
      done: Boolean(ev.done),
      updated_at: nowMs,
    },
  };
}

export function reduceDraftThinkingDelta(
  map: BotStreamingDraftMap,
  ev: BotThinkingDeltaEvent,
  nowMs = Date.now(),
): BotStreamingDraftMap {
  const threadId = ev.thread_id || ev.room_id;
  if (!threadId || !ev.bot_id) return map;
  const key = draftKey(threadId, ev.bot_id);
  const prev = map[key];
  const activePrev = prev && !prev.done ? prev : undefined;
  const startedAt =
    activePrev?.thinking_started_at ??
    (typeof ev.elapsed_ms === "number" && ev.elapsed_ms > 0
      ? nowMs - ev.elapsed_ms
      : nowMs);
  const elapsedMs =
    typeof ev.elapsed_ms === "number" && ev.elapsed_ms > 0
      ? ev.elapsed_ms
      : Math.max(100, nowMs - startedAt);

  return {
    ...map,
    [key]: {
      thread_id: threadId,
      bot_id: ev.bot_id,
      bot_slug: ev.bot_slug || activePrev?.bot_slug || prev?.bot_slug || "bot",
      bot_name:
        ev.bot_name ||
        activePrev?.bot_name ||
        prev?.bot_name ||
        ev.bot_slug ||
        "AI 同事",
      thinking: `${activePrev?.thinking ?? ""}${ev.delta}`,
      thinking_started_at: startedAt,
      thinking_elapsed_ms: elapsedMs,
      thinking_done: Boolean(ev.done),
      content: activePrev?.content ?? "",
      steps: activePrev?.steps ?? [],
      done: false,
      updated_at: nowMs,
    },
  };
}

export function reduceDraftToolStep(
  map: BotStreamingDraftMap,
  ev: BotToolStepEvent,
  nowMs = Date.now(),
): BotStreamingDraftMap {
  if (!ev.thread_id || !ev.bot_id) return map;
  const key = draftKey(ev.thread_id, ev.bot_id);
  const prev = map[key];
  const activePrev = prev && !prev.done ? prev : undefined;
  const prevSteps = activePrev?.steps ?? [];
  const normalizedStatus = normalizeToolStepStatus(ev.status);
  const stepId = `${ev.bot_id}:${ev.tool_name}:${ev.approval_id ?? "live"}`;
  const nextStep: ToolTraceStep = {
    id: stepId,
    toolName: ev.tool_name,
    summary: ev.summary || ev.tool_name,
    status: normalizedStatus,
    approvalId: ev.approval_id ?? null,
  };
  const existingIdx = prevSteps.findIndex(
    (s) =>
      s.id === stepId ||
      (s.toolName === ev.tool_name && s.status === "running"),
  );
  const nextSteps =
    existingIdx >= 0
      ? prevSteps.map((s, i) => (i === existingIdx ? nextStep : s))
      : [...prevSteps, nextStep];

  return {
    ...map,
    [key]: {
      thread_id: ev.thread_id,
      bot_id: ev.bot_id,
      bot_slug: ev.bot_slug || activePrev?.bot_slug || prev?.bot_slug || "bot",
      bot_name: activePrev?.bot_name || prev?.bot_name || ev.bot_slug || "AI 同事",
      thinking: activePrev?.thinking ?? "",
      thinking_started_at: activePrev?.thinking_started_at,
      thinking_elapsed_ms: activePrev?.thinking_elapsed_ms,
      thinking_done: activePrev?.thinking_done,
      content: activePrev?.content ?? "",
      steps: nextSteps,
      done: false,
      updated_at: nowMs,
    },
  };
}

export function removeDraftsForThread(
  map: BotStreamingDraftMap,
  threadId: string,
): BotStreamingDraftMap {
  let changed = false;
  const next: BotStreamingDraftMap = {};
  for (const [k, v] of Object.entries(map)) {
    if (v.thread_id === threadId) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  return changed ? next : map;
}

export function removeCompletedDraftsForThread(
  map: BotStreamingDraftMap,
  threadId: string,
): BotStreamingDraftMap {
  let changed = false;
  const next: BotStreamingDraftMap = {};
  for (const [k, v] of Object.entries(map)) {
    if (v.thread_id === threadId && v.done) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  return changed ? next : map;
}

/** Garbage-collects stale streaming drafts that have not updated within `ttlMs` (default 30s). */
export function pruneStaleDrafts(
  map: BotStreamingDraftMap,
  nowMs = Date.now(),
  ttlMs = 30_000,
): BotStreamingDraftMap {
  let changed = false;
  const next: BotStreamingDraftMap = {};
  for (const [k, v] of Object.entries(map)) {
    if (nowMs - v.updated_at > ttlMs) {
      changed = true;
      continue;
    }
    next[k] = v;
  }
  return changed ? next : map;
}

/* ── Incremental Message Merging ──────────────────────────────────────── */

function compareMessages(a: BotThreadMessage, b: BotThreadMessage): number {
  if (a.rev !== b.rev) return a.rev - b.rev;
  if (a.created_at !== b.created_at) {
    return a.created_at < b.created_at ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Merges incoming incremental messages into an existing list, deduplicating by `id`
 * (preferring newer incoming fields) and ordering deterministically by `rev` then `created_at`.
 */
export function mergeIncrementalMessages(
  existing: readonly BotThreadMessage[],
  incoming: readonly BotThreadMessage[],
): BotThreadMessage[] {
  if (incoming.length === 0) return [...existing];
  const byId = new Map<string, BotThreadMessage>();
  for (const msg of existing) {
    byId.set(msg.id, msg);
  }
  for (const msg of incoming) {
    byId.set(msg.id, msg);
  }
  return Array.from(byId.values()).sort(compareMessages);
}

/** Returns the highest `rev` in a message list, or `0` if empty. */
export function getMaxMessageRev(messages: readonly BotThreadMessage[]): number {
  let maxRev = 0;
  for (const msg of messages) {
    if (typeof msg.rev === "number" && Number.isFinite(msg.rev) && msg.rev > maxRev) {
      maxRev = msg.rev;
    }
  }
  return maxRev;
}

/* ── Per-Thread Isolated Drafts & Queued Messages ─────────────────────── */

export interface ThreadQueuedMessage {
  id: string;
  text: string;
  createdAt: number;
}

export interface ThreadBucketStore<T> {
  get(threadId: string): T | undefined;
  set(threadId: string, value: T): void;
  delete(threadId: string): void;
  clear(): void;
  snapshot(): Record<string, T>;
}

export function createThreadBucketStore<T>(
  initial?: Record<string, T>,
): ThreadBucketStore<T> {
  const buckets = new Map<string, T>(Object.entries(initial ?? {}));
  return {
    get(threadId: string) {
      return buckets.get(threadId);
    },
    set(threadId: string, value: T) {
      buckets.set(threadId, value);
    },
    delete(threadId: string) {
      buckets.delete(threadId);
    },
    clear() {
      buckets.clear();
    },
    snapshot() {
      const out: Record<string, T> = {};
      for (const [k, v] of buckets.entries()) {
        out[k] = v;
      }
      return out;
    },
  };
}

export function getThreadDraft(
  drafts: Readonly<Record<string, string>>,
  threadId: string,
): string {
  return drafts[threadId] ?? "";
}

export function setThreadDraft(
  drafts: Readonly<Record<string, string>>,
  threadId: string,
  text: string,
): Record<string, string> {
  if (!text) {
    if (!(threadId in drafts)) return { ...drafts };
    const next = { ...drafts };
    delete next[threadId];
    return next;
  }
  if (drafts[threadId] === text) return { ...drafts };
  return { ...drafts, [threadId]: text };
}

export function enqueueThreadMessage(
  queues: Readonly<Record<string, readonly ThreadQueuedMessage[]>>,
  threadId: string,
  text: string,
  id?: string,
  nowMs = Date.now(),
): Record<string, ThreadQueuedMessage[]> {
  const trimmed = text.trim();
  if (!trimmed) {
    return cloneQueues(queues);
  }
  const existing = queues[threadId] ?? [];
  const nextItem: ThreadQueuedMessage = {
    id: id ?? `q-${nowMs}-${existing.length + 1}`,
    text: trimmed,
    createdAt: nowMs,
  };
  return {
    ...cloneQueues(queues),
    [threadId]: [...existing, nextItem],
  };
}

export function dequeueThreadMessage(
  queues: Readonly<Record<string, readonly ThreadQueuedMessage[]>>,
  threadId: string,
): {
  item: ThreadQueuedMessage | null;
  queues: Record<string, ThreadQueuedMessage[]>;
} {
  const existing = queues[threadId] ?? [];
  if (existing.length === 0) {
    return { item: null, queues: cloneQueues(queues) };
  }
  const [head, ...rest] = existing;
  const next = cloneQueues(queues);
  if (rest.length === 0) {
    delete next[threadId];
  } else {
    next[threadId] = rest;
  }
  return { item: head, queues: next };
}

export function removeThreadQueuedMessage(
  queues: Readonly<Record<string, readonly ThreadQueuedMessage[]>>,
  threadId: string,
  messageId: string,
): Record<string, ThreadQueuedMessage[]> {
  const existing = queues[threadId];
  if (!existing || existing.length === 0) return cloneQueues(queues);
  const filtered = existing.filter((m) => m.id !== messageId);
  const next = cloneQueues(queues);
  if (filtered.length === 0) {
    delete next[threadId];
  } else {
    next[threadId] = filtered;
  }
  return next;
}

export function clearThreadQueuedMessages(
  queues: Readonly<Record<string, readonly ThreadQueuedMessage[]>>,
  threadId: string,
): Record<string, ThreadQueuedMessage[]> {
  const next = cloneQueues(queues);
  delete next[threadId];
  return next;
}

function cloneQueues(
  queues: Readonly<Record<string, readonly ThreadQueuedMessage[]>>,
): Record<string, ThreadQueuedMessage[]> {
  const next: Record<string, ThreadQueuedMessage[]> = {};
  for (const [k, v] of Object.entries(queues)) {
    next[k] = [...v];
  }
  return next;
}

/* ── Request Sequence & AbortController Guard ─────────────────────────── */

export interface RequestGuardToken {
  readonly seq: number;
  readonly signal: AbortSignal;
}

export interface RequestGuard {
  next(): RequestGuardToken;
  isCurrent(seq: number): boolean;
  abort(): void;
  currentSeq(): number;
}

/**
 * Monotonic request guard that automatically aborts the previous in-flight request
 * whenever a new Space / Thread / Bot load starts, eliminating out-of-order state overwrites.
 */
export function createRequestGuard(): RequestGuard {
  let seq = 0;
  let controller: AbortController | null = null;

  return {
    next(): RequestGuardToken {
      if (controller) {
        controller.abort();
      }
      seq += 1;
      controller = new AbortController();
      return { seq, signal: controller.signal };
    },
    isCurrent(candidateSeq: number): boolean {
      return candidateSeq === seq;
    },
    abort(): void {
      if (controller) {
        controller.abort();
        controller = null;
      }
      seq += 1;
    },
    currentSeq(): number {
      return seq;
    },
  };
}

/* ── Three Dots Attention Protection ──────────────────────────────────── */

export type AttentionClearReason =
  | "thread_opened"
  | "approval_resolved"
  | "manual";

/**
 * Determines whether a bot/thread attention dot should be cleared.
 * Opening a room clears `unread` and `failed` indicators, while preserving
 * `pending_approval` until an approval is explicitly resolved (or cleared manually).
 */
export function shouldClearBotAttentionDot(
  currentDot: BotAttentionDot | undefined | null,
  reason: AttentionClearReason,
): boolean {
  if (!currentDot || currentDot === "none") return false;
  if (reason === "manual") return true;
  if (reason === "approval_resolved") {
    return currentDot === "pending_approval";
  }
  // reason === "thread_opened"
  return currentDot !== "pending_approval";
}
