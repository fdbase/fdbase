import { apiFetch } from './client';
import type { SpaceId } from './types';
import {
  executeCancelBotThreadRun, normalizeBotBinding, normalizeBotHarnessStatus,
  normalizeBotSummary, normalizeBotTeamTask, normalizeBotThreadMessage,
  normalizeBotThreadSummary, normalizePostMessageResponse, toBotBindingInput,
  toCreateBotPayload, toCreateTeamTaskPayload, toPostBotThreadMessagePayload,
  toUpdateBotPayload,
  type BotCapabilityBinding, type BotHarnessStatus, type BotSummary,
  type BotTeamTask, type BotThreadMessage, type BotThreadSummary,
  type BotTrigger, type BotTriggerRun, type CancelBotThreadRunResponse,
  type CreateBotRequest, type CreateBotTeamTaskRequest, type CreateBotThreadRequest,
  type CreateBotTriggerRequest, type PostBotThreadMessageRequest,
  type RunBotTriggerResponse, type UpdateBotHarnessBindingRequest,
  type UpdateBotRequest, type UpdateBotTriggerRequest, type UpsertBotBindingRequest,
} from './botsContract';

export * from './botsContract';

function spaceBotsBase(spaceId: SpaceId): string {
  return `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots`;
}

export async function listBots(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<BotSummary[]> {
  const rows = await apiFetch<Record<string, unknown>[]>(spaceBotsBase(spaceId), {
    method: 'GET',
    signal,
  });
  return rows.map(normalizeBotSummary);
}

export async function createBot(
  spaceId: SpaceId,
  req: CreateBotRequest,
  signal?: AbortSignal,
): Promise<BotSummary> {
  const raw = await apiFetch<Record<string, unknown>>(spaceBotsBase(spaceId), {
    method: 'POST',
    body: JSON.stringify(toCreateBotPayload(req)),
    signal,
  });
  return normalizeBotSummary(raw);
}

export async function updateBot(
  spaceId: SpaceId,
  botId: string,
  req: UpdateBotRequest,
  signal?: AbortSignal,
): Promise<BotSummary> {
  const raw = await apiFetch<Record<string, unknown>>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(toUpdateBotPayload(req)),
      signal,
    },
  );
  return normalizeBotSummary(raw);
}

export function deleteBot(
  spaceId: SpaceId,
  botId: string,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

export async function getBotHarnessStatus(
  spaceId: SpaceId,
  botId: string,
  signal?: AbortSignal,
): Promise<BotHarnessStatus> {
  const raw = await apiFetch<Record<string, unknown>>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}/harness`,
    {
      method: 'GET',
      signal,
    },
  );
  return normalizeBotHarnessStatus(raw);
}

export async function updateBotHarnessBinding(
  spaceId: SpaceId,
  botId: string,
  req: UpdateBotHarnessBindingRequest,
  signal?: AbortSignal,
): Promise<BotHarnessStatus> {
  const raw = await apiFetch<Record<string, unknown>>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}/harness`,
    {
      method: 'PUT',
      body: JSON.stringify(req),
      signal,
    },
  );
  return normalizeBotHarnessStatus(raw);
}

export async function listBotBindings(
  spaceId: SpaceId,
  botId: string,
  signal?: AbortSignal,
): Promise<BotCapabilityBinding[]> {
  const rows = await apiFetch<Record<string, unknown>[]>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}/bindings`,
    {
      method: 'GET',
      signal,
    },
  );
  return rows.map(normalizeBotBinding);
}

export async function setBotBindings(
  spaceId: SpaceId,
  botId: string,
  bindings: readonly UpsertBotBindingRequest[],
  signal?: AbortSignal,
): Promise<BotCapabilityBinding[]> {
  const rows = await apiFetch<Record<string, unknown>[]>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}/bindings`,
    {
      method: 'PUT',
      body: JSON.stringify({
        bindings: bindings.map(toBotBindingInput),
      }),
      signal,
    },
  );
  return rows.map(normalizeBotBinding);
}

export async function upsertBotBinding(
  spaceId: SpaceId,
  botId: string,
  req: UpsertBotBindingRequest,
  existingBindings: readonly BotCapabilityBinding[] = [],
  signal?: AbortSignal,
): Promise<BotCapabilityBinding[]> {
  const merged: UpsertBotBindingRequest[] = [
    ...existingBindings
      .filter((b) => b.plugin_id !== req.plugin_id)
      .map((b) => ({
        plugin_id: b.plugin_id,
        plugin_driver: b.plugin_driver,
        allowed_capabilities: b.allowed_capabilities,
        required_role: b.required_role,
        role: b.role,
        require_hitl: b.require_hitl,
        enabled: b.enabled,
      })),
    req,
  ];
  return setBotBindings(spaceId, botId, merged, signal);
}

export async function listBotThreads(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<BotThreadSummary[]> {
  const rows = await apiFetch<Record<string, unknown>[]>(
    `${spaceBotsBase(spaceId)}/threads`,
    {
      method: 'GET',
      signal,
    },
  );
  return rows.map(normalizeBotThreadSummary);
}

export async function createBotThread(
  spaceId: SpaceId,
  req: CreateBotThreadRequest,
  signal?: AbortSignal,
): Promise<BotThreadSummary> {
  const raw = await apiFetch<Record<string, unknown>>(
    `${spaceBotsBase(spaceId)}/threads`,
    {
      method: 'POST',
      body: JSON.stringify({
        title: req.title,
        participant_bot_ids: req.participant_bot_ids ?? [],
        ...(req.summarizer_bot_id !== undefined
          ? { summarizer_bot_id: req.summarizer_bot_id }
          : {}),
      }),
      signal,
    },
  );
  return normalizeBotThreadSummary(raw);
}

export async function listBotThreadMessages(
  spaceId: SpaceId,
  threadId: string,
  signal?: AbortSignal,
  sinceRev?: number,
): Promise<BotThreadMessage[]> {
  const qs = sinceRev !== undefined ? `?since_rev=${encodeURIComponent(String(sinceRev))}` : '';
  const rows = await apiFetch<Record<string, unknown>[]>(
    `${spaceBotsBase(spaceId)}/threads/${encodeURIComponent(threadId)}/messages${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
  return rows.map(normalizeBotThreadMessage);
}

export async function postBotThreadMessage(
  spaceId: SpaceId,
  threadId: string,
  req: PostBotThreadMessageRequest,
  signal?: AbortSignal,
): Promise<BotThreadMessage[]> {
  const payload = toPostBotThreadMessagePayload(req);
  const raw = await apiFetch<unknown>(
    `${spaceBotsBase(spaceId)}/threads/${encodeURIComponent(threadId)}/messages`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    },
  );
  return normalizePostMessageResponse(raw);
}

export function cancelBotThreadRun(
  spaceId: SpaceId,
  threadId: string,
  signal?: AbortSignal,
): Promise<CancelBotThreadRunResponse> {
  return executeCancelBotThreadRun(spaceId, threadId, (path) =>
    apiFetch<Record<string, unknown>>(path, { method: 'POST', signal }),
  );
}

export async function listBotTeamTasks(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<BotTeamTask[]> {
  const rows = await apiFetch<Record<string, unknown>[]>(
    `${spaceBotsBase(spaceId)}/team-tasks`,
    {
      method: 'GET',
      signal,
    },
  );
  return rows.map(normalizeBotTeamTask);
}

export async function createBotTeamTask(
  spaceId: SpaceId,
  req: CreateBotTeamTaskRequest,
  signal?: AbortSignal,
): Promise<BotTeamTask> {
  const raw = await apiFetch<Record<string, unknown>>(
    `${spaceBotsBase(spaceId)}/team-tasks`,
    {
      method: 'POST',
      body: JSON.stringify(toCreateTeamTaskPayload(req)),
      signal,
    },
  );
  return normalizeBotTeamTask(raw);
}

// ============================================================================
// Autonomous On-Duty Bot Triggers API
// ============================================================================

export function listBotTriggers(
  spaceId: SpaceId,
  botId?: string,
  signal?: AbortSignal,
): Promise<BotTrigger[]> {
  const qs = botId ? `?bot_id=${encodeURIComponent(botId)}` : '';
  return apiFetch<BotTrigger[]>(`${spaceBotsBase(spaceId)}/triggers${qs}`, {
    method: 'GET',
    signal,
  });
}

export function createBotTrigger(
  spaceId: SpaceId,
  botId: string,
  req: CreateBotTriggerRequest,
  signal?: AbortSignal,
): Promise<BotTrigger> {
  return apiFetch<BotTrigger>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}/triggers`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function updateBotTrigger(
  spaceId: SpaceId,
  triggerId: string,
  req: UpdateBotTriggerRequest,
  signal?: AbortSignal,
): Promise<BotTrigger> {
  return apiFetch<BotTrigger>(
    `${spaceBotsBase(spaceId)}/triggers/${encodeURIComponent(triggerId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteBotTrigger(
  spaceId: SpaceId,
  triggerId: string,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `${spaceBotsBase(spaceId)}/triggers/${encodeURIComponent(triggerId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

export async function runBotTrigger(
  spaceId: SpaceId,
  triggerId: string,
  signal?: AbortSignal,
): Promise<RunBotTriggerResponse> {
  const raw = await apiFetch<{
    readonly trigger: BotTrigger;
    readonly run: BotTriggerRun;
    readonly posted_messages?: readonly Record<string, unknown>[];
  }>(`${spaceBotsBase(spaceId)}/triggers/${encodeURIComponent(triggerId)}/run`, {
    method: 'POST',
    signal,
  });
  return {
    trigger: raw.trigger,
    run: raw.run,
    posted_messages: Array.isArray(raw.posted_messages)
      ? raw.posted_messages.map(normalizeBotThreadMessage)
      : [],
  };
}

export function listBotTriggerRuns(
  spaceId: SpaceId,
  triggerId: string,
  limit?: number,
  signal?: AbortSignal,
): Promise<BotTriggerRun[]> {
  const qs = limit !== undefined ? `?limit=${encodeURIComponent(String(limit))}` : '';
  return apiFetch<BotTriggerRun[]>(
    `${spaceBotsBase(spaceId)}/triggers/${encodeURIComponent(triggerId)}/runs${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
}
