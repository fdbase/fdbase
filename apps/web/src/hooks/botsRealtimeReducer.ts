import type { AttentionDot, SpaceId, SystemEvent } from '../api/types';
import type { ToolTraceStep, ToolTraceStepStatus } from '../views/chat/ThinkingRow';

export type BotAttentionDot = 'unread' | 'pending_approval' | 'failed';

export interface BotStreamingDraft {
  readonly key: string;
  readonly threadId: string;
  readonly botId: string;
  readonly botSlug: string;
  readonly botName: string;
  readonly content: string;
  readonly thinking?: string;
  readonly isThinking?: boolean;
  readonly thinkingStartedAt?: number;
  readonly thinkingElapsedMs?: number;
  readonly steps: readonly ToolTraceStep[];
  readonly updatedAt: number;
}

export interface BotsRealtimeState {
  readonly draftsByKey: Readonly<Record<string, BotStreamingDraft>>;
  readonly dotByBotId: Readonly<Record<string, BotAttentionDot>>;
  readonly dotByThreadId: Readonly<Record<string, BotAttentionDot>>;
}

export interface BotsRealtimeReduceContext {
  readonly spaceId: SpaceId;
  readonly activeThreadId: string | null;
  readonly now?: number;
}

export interface BotsRealtimeReduceResult {
  readonly state: BotsRealtimeState;
  readonly shouldRefreshThreadId?: string;
  readonly shouldRefreshThreads?: boolean;
}

const DOT_PRIORITY: Record<BotAttentionDot, number> = {
  unread: 1,
  failed: 2,
  pending_approval: 3,
};

export const INITIAL_BOTS_REALTIME_STATE: BotsRealtimeState = {
  draftsByKey: {},
  dotByBotId: {},
  dotByThreadId: {},
};

export function mergeBotAttentionDot(
  current: BotAttentionDot | undefined,
  incoming: AttentionDot | undefined,
): BotAttentionDot | undefined {
  if (!incoming) return current;
  if (incoming === 'none') return undefined;
  if (!current) return incoming;
  return DOT_PRIORITY[incoming] >= DOT_PRIORITY[current] ? incoming : current;
}

function normalizeStepStatus(raw: string): ToolTraceStepStatus {
  if (raw === 'running' || raw === 'completed' || raw === 'failed' || raw === 'pending_approval') {
    return raw;
  }
  return 'completed';
}

function draftKey(threadId: string, botId: string, botSlug: string): string {
  return `${threadId}:${botId || botSlug || 'bot'}`;
}

function withUpdatedDot(
  map: Readonly<Record<string, BotAttentionDot>>,
  id: string | null | undefined,
  incoming: AttentionDot | undefined,
): Readonly<Record<string, BotAttentionDot>> {
  if (!id) return map;
  const next = mergeBotAttentionDot(map[id], incoming);
  if (next === map[id]) return map;
  const copy: Record<string, BotAttentionDot> = { ...map };
  if (next) copy[id] = next;
  else delete copy[id];
  return copy;
}

export function reduceBotsRealtimeEvent(
  state: BotsRealtimeState,
  event: SystemEvent,
  ctx: BotsRealtimeReduceContext,
): BotsRealtimeReduceResult {
  const now = ctx.now ?? Date.now();

  if (event.type === 'bot_reply_delta') {
    if (event.space_id !== ctx.spaceId) return { state };
    const key = draftKey(event.thread_id, event.bot_id, event.bot_slug);
    if (event.done) {
      if (!(key in state.draftsByKey)) {
        return { state, shouldRefreshThreadId: event.thread_id, shouldRefreshThreads: true };
      }
      const nextDrafts = { ...state.draftsByKey };
      delete nextDrafts[key];
      return {
        state: { ...state, draftsByKey: nextDrafts },
        shouldRefreshThreadId: event.thread_id,
        shouldRefreshThreads: true,
      };
    }
    const existing = state.draftsByKey[key];
    const stopThinking = Boolean(event.delta) && Boolean(existing?.isThinking);
    const nextThinkingElapsed =
      stopThinking && typeof existing?.thinkingStartedAt === 'number'
        ? Math.max(existing.thinkingElapsedMs ?? 0, now - existing.thinkingStartedAt)
        : existing?.thinkingElapsedMs;
    const nextDraft: BotStreamingDraft = {
      key,
      threadId: event.thread_id,
      botId: event.bot_id,
      botSlug: event.bot_slug,
      botName: event.bot_name || existing?.botName || event.bot_slug || 'AI 同事',
      content: `${existing?.content ?? ''}${event.delta}`,
      thinking: existing?.thinking,
      isThinking: stopThinking ? false : existing?.isThinking,
      thinkingStartedAt: existing?.thinkingStartedAt,
      thinkingElapsedMs: nextThinkingElapsed,
      steps: existing?.steps ?? [],
      updatedAt: now,
    };
    return { state: { ...state, draftsByKey: { ...state.draftsByKey, [key]: nextDraft } } };
  }

  if (event.type === 'bot_thinking_delta') {
    if (event.space_id !== ctx.spaceId) return { state };
    const threadId = event.room_id || event.thread_id || '';
    if (!threadId) return { state };
    const botSlug = event.bot_slug || '';
    const key = draftKey(threadId, event.bot_id, botSlug);
    const existing = state.draftsByKey[key];
    const startedAt = existing?.thinkingStartedAt ?? now;
    const elapsedMs = Math.max(existing?.thinkingElapsedMs ?? 0, now - startedAt);
    const nextDraft: BotStreamingDraft = {
      key,
      threadId,
      botId: event.bot_id,
      botSlug: existing?.botSlug || botSlug,
      botName: event.bot_name || existing?.botName || botSlug || 'AI 同事',
      content: existing?.content ?? '',
      thinking: `${existing?.thinking ?? ''}${event.delta}`,
      isThinking: !event.done,
      thinkingStartedAt: startedAt,
      thinkingElapsedMs: elapsedMs,
      steps: existing?.steps ?? [],
      updatedAt: now,
    };
    return { state: { ...state, draftsByKey: { ...state.draftsByKey, [key]: nextDraft } } };
  }

  if (event.type === 'bot_tool_step') {
    if (event.space_id !== ctx.spaceId) return { state };
    const key = draftKey(event.thread_id, event.bot_id, event.bot_slug);
    const existing = state.draftsByKey[key];
    const status = normalizeStepStatus(event.status);
    const approvalId =
      typeof event.approval_id === 'string' && event.approval_id.trim()
        ? event.approval_id.trim()
        : undefined;
    const prevSteps = existing?.steps ?? [];
    const updatedSteps = [...prevSteps];
    const matchIdx = updatedSteps.findIndex(
      (s) => s.tool_name === event.tool_name && s.status === 'running',
    );
    if (matchIdx >= 0) {
      updatedSteps[matchIdx] = {
        ...updatedSteps[matchIdx],
        status,
        summary: event.summary || updatedSteps[matchIdx].summary,
        approval_id: approvalId ?? updatedSteps[matchIdx].approval_id,
      };
    } else {
      updatedSteps.push({
        id: `${event.tool_name}-${prevSteps.length}`,
        tool_name: event.tool_name,
        status,
        summary: event.summary,
        approval_id: approvalId,
      });
    }
    const nextDraft: BotStreamingDraft = {
      key,
      threadId: event.thread_id,
      botId: event.bot_id,
      botSlug: event.bot_slug,
      botName: existing?.botName || event.bot_slug || 'AI 同事',
      content: existing?.content ?? '',
      thinking: existing?.thinking,
      isThinking: existing?.isThinking,
      thinkingStartedAt: existing?.thinkingStartedAt,
      thinkingElapsedMs: existing?.thinkingElapsedMs,
      steps: updatedSteps,
      updatedAt: now,
    };
    const pendingDot: AttentionDot | undefined =
      approvalId || status === 'pending_approval' ? 'pending_approval' : undefined;
    return {
      state: {
        draftsByKey: { ...state.draftsByKey, [key]: nextDraft },
        dotByBotId: withUpdatedDot(state.dotByBotId, event.bot_id, pendingDot),
        dotByThreadId: withUpdatedDot(state.dotByThreadId, event.thread_id, pendingDot),
      },
    };
  }

  if (event.type === 'bot_activity') {
    if (event.space_id !== ctx.spaceId) return { state };
    const isActiveThread = Boolean(event.thread_id) && event.thread_id === ctx.activeThreadId;
    const effectiveDot: AttentionDot | undefined =
      isActiveThread && event.attention_dot !== 'pending_approval'
        ? undefined
        : event.attention_dot;
    return {
      state: {
        ...state,
        dotByBotId: withUpdatedDot(state.dotByBotId, event.bot_id, effectiveDot),
        dotByThreadId: withUpdatedDot(state.dotByThreadId, event.thread_id, effectiveDot),
      },
      shouldRefreshThreadId: isActiveThread ? (event.thread_id ?? undefined) : undefined,
      shouldRefreshThreads: true,
    };
  }

  return { state };
}

export function clearTargetAttentionDots(
  state: BotsRealtimeState,
  target: {
    readonly botId?: string | null;
    readonly threadId?: string | null;
    readonly includePendingApproval?: boolean;
  },
): BotsRealtimeState {
  const clearFrom = (
    map: Readonly<Record<string, BotAttentionDot>>,
    id?: string | null,
  ): Readonly<Record<string, BotAttentionDot>> => {
    if (!id || !(id in map)) return map;
    if (!target.includePendingApproval && map[id] === 'pending_approval') return map;
    const next = { ...map };
    delete next[id];
    return next;
  };
  const nextBotDots = clearFrom(state.dotByBotId, target.botId);
  const nextThreadDots = clearFrom(state.dotByThreadId, target.threadId);
  if (nextBotDots === state.dotByBotId && nextThreadDots === state.dotByThreadId) return state;
  return { ...state, dotByBotId: nextBotDots, dotByThreadId: nextThreadDots };
}
