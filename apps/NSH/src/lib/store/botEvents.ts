/**
 * Real-time Bot SSE event bus, Three-Dots bot attention state, and system event parser.
 */
import { computed, signal } from "nsh";
import type {
  BotActivityEvent,
  BotAttentionDot,
  BotReplyDeltaEvent,
  BotStreamEvent,
  BotThinkingDeltaEvent,
  BotToolStepEvent,
  NotificationDot,
  SystemEvent,
} from "../types";

type BotEventListener = (ev: BotStreamEvent) => void;
const botEventSubscribers = new Set<BotEventListener>();
let botEventSeq = 0;

/** Latest real-time Bot SSE event (`bot_reply_delta` / `bot_tool_step` / `bot_activity`). */
export const latestBotEvent = signal<(BotStreamEvent & { seq: number }) | null>(null);

/** Three Dots attention state keyed by bot ID or thread ID. */
export const botAttentionDots = signal<Record<string, BotAttentionDot>>({});

/** Domain-isolated dot for `bots` nav item derived from `botAttentionDots()`. */
export const botsNotificationDot = computed<NotificationDot>(() => {
  const dots = Object.values(botAttentionDots());
  if (dots.some((d) => d === "pending_approval")) return "needs-you";
  if (dots.some((d) => d === "failed")) return "failed";
  if (dots.some((d) => d === "unread")) return "unread";
  return "none";
});

const BOT_DOT_PRIORITY: Record<BotAttentionDot, number> = {
  none: 0,
  unread: 1,
  pending_approval: 2,
  failed: 3,
};

export function normalizeBotAttentionDot(raw?: string | null): BotAttentionDot {
  const val = String(raw ?? "").trim().toLowerCase();
  if (val === "failed" || val === "error") return "failed";
  if (val === "pending_approval" || val === "needs-you" || val === "needs_you") {
    return "pending_approval";
  }
  if (val === "unread") return "unread";
  return "none";
}

function mergeBotDot(current: BotAttentionDot | undefined, incoming: BotAttentionDot): BotAttentionDot {
  if (incoming === "none") return "none";
  const cur = current ?? "none";
  return BOT_DOT_PRIORITY[incoming] >= BOT_DOT_PRIORITY[cur] ? incoming : cur;
}

export function clearBotAttentionDot(botId?: string | null, threadId?: string | null): void {
  if (!botId && !threadId) return;
  botAttentionDots.update((prev) => {
    let changed = false;
    const next = { ...prev };
    if (botId && next[botId] && next[botId] !== "none") {
      delete next[botId];
      changed = true;
    }
    if (threadId && next[threadId] && next[threadId] !== "none") {
      delete next[threadId];
      changed = true;
    }
    return changed ? next : prev;
  });
}

export function subscribeBotEvent(listener: BotEventListener): () => void {
  botEventSubscribers.add(listener);
  return () => {
    botEventSubscribers.delete(listener);
  };
}

export function parseBotSystemEvent(ev: SystemEvent): BotStreamEvent | null {
  const raw = (ev.payload && typeof ev.payload === "object"
    ? ev.payload
    : (ev as unknown as Record<string, unknown>)) as Record<string, unknown>;
  const spaceId = String(raw.space_id ?? ev.space_id ?? "");

  if (ev.type === "bot_reply_delta") {
    const payload: BotReplyDeltaEvent = {
      space_id: spaceId,
      thread_id: String(raw.thread_id ?? ""),
      bot_id: String(raw.bot_id ?? ""),
      bot_slug: String(raw.bot_slug ?? ""),
      bot_name: String(raw.bot_name ?? raw.bot_slug ?? "AI 同事"),
      delta: String(raw.delta ?? ""),
      done: Boolean(raw.done),
    };
    if (!payload.thread_id || !payload.bot_id) return null;
    return { type: "bot_reply_delta", rev: ev.rev, payload };
  }

  if (ev.type === "bot_thinking_delta") {
    const roomId = String(raw.room_id ?? raw.thread_id ?? "");
    const payload: BotThinkingDeltaEvent = {
      space_id: spaceId,
      room_id: roomId,
      thread_id: roomId,
      bot_id: String(raw.bot_id ?? ""),
      message_id: raw.message_id ? String(raw.message_id) : undefined,
      bot_slug: raw.bot_slug ? String(raw.bot_slug) : undefined,
      bot_name: raw.bot_name ? String(raw.bot_name) : undefined,
      delta: String(raw.delta ?? raw.text ?? ""),
      done: Boolean(raw.done),
      elapsed_ms: typeof raw.elapsed_ms === "number" ? raw.elapsed_ms : undefined,
    };
    if (!roomId || !payload.bot_id) return null;
    return { type: "bot_thinking_delta", rev: ev.rev, payload };
  }

  if (ev.type === "bot_tool_step") {
    const payload: BotToolStepEvent = {
      space_id: spaceId,
      thread_id: String(raw.thread_id ?? ""),
      bot_id: String(raw.bot_id ?? ""),
      bot_slug: String(raw.bot_slug ?? ""),
      tool_name: String(raw.tool_name ?? "tool"),
      summary: String(raw.summary ?? raw.tool_name ?? ""),
      status: String(raw.status ?? "running"),
      approval_id: raw.approval_id ? String(raw.approval_id) : null,
    };
    if (!payload.thread_id) return null;
    return { type: "bot_tool_step", rev: ev.rev, payload };
  }

  if (ev.type === "bot_activity") {
    const payload: BotActivityEvent = {
      space_id: spaceId,
      thread_id: raw.thread_id ? String(raw.thread_id) : null,
      bot_id: raw.bot_id ? String(raw.bot_id) : null,
      action: String(raw.action ?? ""),
      summary: String(raw.summary ?? ""),
      attention_dot: raw.attention_dot ? normalizeBotAttentionDot(String(raw.attention_dot)) : "none",
    };
    return { type: "bot_activity", rev: ev.rev, payload };
  }

  return null;
}

export function dispatchBotStreamEvent(ev: BotStreamEvent): void {
  botEventSeq += 1;
  latestBotEvent.set({ ...ev, seq: botEventSeq });

  if (ev.type === "bot_activity") {
    const dot = normalizeBotAttentionDot(ev.payload.attention_dot);
    if (dot !== "none" && (ev.payload.bot_id || ev.payload.thread_id)) {
      botAttentionDots.update((prev) => {
        const next = { ...prev };
        if (ev.payload.bot_id) {
          next[ev.payload.bot_id] = mergeBotDot(prev[ev.payload.bot_id], dot);
        }
        if (ev.payload.thread_id) {
          next[ev.payload.thread_id] = mergeBotDot(prev[ev.payload.thread_id], dot);
        }
        return next;
      });
    }
  } else if (ev.type === "bot_tool_step" && (ev.payload.status === "pending_approval" || ev.payload.approval_id)) {
    botAttentionDots.update((prev) => {
      const next = { ...prev };
      if (ev.payload.bot_id) {
        next[ev.payload.bot_id] = mergeBotDot(prev[ev.payload.bot_id], "pending_approval");
      }
      if (ev.payload.thread_id) {
        next[ev.payload.thread_id] = mergeBotDot(prev[ev.payload.thread_id], "pending_approval");
      }
      return next;
    });
  }

  for (const fn of botEventSubscribers) {
    fn(ev);
  }
}
