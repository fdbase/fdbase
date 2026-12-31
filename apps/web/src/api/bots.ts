import { apiFetch } from './client';
import type { SpaceId } from './types';

export type BotPluginTarget =
  | 'core.kb'
  | 'core.tables'
  | 'core.projects'
  | 'core.gitkb'
  | 'mcp'
  | 'skill'
  | 'sidecar'
  | 'wasm';

export type BotBindingRole = 'read' | 'write' | 'admin';

export interface BotCapabilityBinding {
  readonly id: string;
  readonly bot_id: string;
  readonly plugin_id: string;
  readonly role: BotBindingRole;
  readonly require_hitl: boolean;
  readonly enabled: boolean;
  readonly updated_at?: string;
}

export interface BotSummary {
  readonly id: string;
  readonly space_id: SpaceId;
  readonly handle: string;
  readonly display_name: string;
  readonly description?: string;
  readonly model_hint?: string;
  readonly system_prompt?: string;
  readonly enabled: boolean;
  readonly bindings?: readonly BotCapabilityBinding[];
  readonly created_at?: string;
  readonly updated_at?: string;
}

export interface CreateBotRequest {
  readonly handle: string;
  readonly display_name: string;
  readonly description?: string;
  readonly model_hint?: string;
  readonly system_prompt?: string;
}

export interface UpdateBotRequest {
  readonly display_name?: string;
  readonly description?: string;
  readonly model_hint?: string;
  readonly system_prompt?: string;
  readonly enabled?: boolean;
}

export interface UpsertBotBindingRequest {
  readonly plugin_id: string;
  readonly role: BotBindingRole;
  readonly require_hitl: boolean;
  readonly enabled: boolean;
}

export interface BotThreadSummary {
  readonly id: string;
  readonly space_id: SpaceId;
  readonly title: string;
  readonly participant_bot_ids: readonly string[];
  readonly message_count?: number;
  readonly last_message_preview?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
}

export interface CreateBotThreadRequest {
  readonly title: string;
  readonly participant_bot_ids?: readonly string[];
}

export interface BotThreadMessage {
  readonly id: string;
  readonly thread_id: string;
  readonly sender_kind: 'user' | 'bot' | 'system';
  readonly sender_id: string;
  readonly sender_name: string;
  readonly content: string;
  readonly mentions?: readonly string[];
  readonly created_at: string;
}

export interface PostBotThreadMessageRequest {
  readonly content: string;
  readonly mentions?: readonly string[];
}

export interface BotTeamTask {
  readonly id: string;
  readonly space_id: SpaceId;
  readonly from_bot_id: string;
  readonly to_bot_id: string;
  readonly title: string;
  readonly status: 'queued' | 'running' | 'completed' | 'failed' | string;
  readonly created_at: string;
  readonly updated_at?: string;
}

export interface CreateBotTeamTaskRequest {
  readonly from_bot_id: string;
  readonly to_bot_id: string;
  readonly title: string;
  readonly instructions?: string;
}

export interface BotPluginCatalogEntry {
  readonly id: BotPluginTarget;
  readonly label: string;
  readonly category: 'core' | 'extension';
}

export const BOT_PLUGIN_CATALOG: readonly BotPluginCatalogEntry[] = [
  { id: 'core.kb', label: '知识库', category: 'core' },
  { id: 'core.tables', label: '数据表', category: 'core' },
  { id: 'core.projects', label: '项目管理', category: 'core' },
  { id: 'core.gitkb', label: 'Git 知识库', category: 'core' },
  { id: 'mcp', label: '外部 MCP', category: 'extension' },
  { id: 'skill', label: 'SKILL.md', category: 'extension' },
  { id: 'sidecar', label: 'Wire v2 Sidecar', category: 'extension' },
  { id: 'wasm', label: 'Wasmtime 工具', category: 'extension' },
] as const;

function spaceBotsBase(spaceId: SpaceId): string {
  return `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots`;
}

export function listBots(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<BotSummary[]> {
  return apiFetch<BotSummary[]>(spaceBotsBase(spaceId), {
    method: 'GET',
    signal,
  });
}

export function createBot(
  spaceId: SpaceId,
  req: CreateBotRequest,
  signal?: AbortSignal,
): Promise<BotSummary> {
  return apiFetch<BotSummary>(spaceBotsBase(spaceId), {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function updateBot(
  spaceId: SpaceId,
  botId: string,
  req: UpdateBotRequest,
  signal?: AbortSignal,
): Promise<BotSummary> {
  return apiFetch<BotSummary>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(req),
      signal,
    },
  );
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

export function listBotBindings(
  spaceId: SpaceId,
  botId: string,
  signal?: AbortSignal,
): Promise<BotCapabilityBinding[]> {
  return apiFetch<BotCapabilityBinding[]>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}/bindings`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function upsertBotBinding(
  spaceId: SpaceId,
  botId: string,
  req: UpsertBotBindingRequest,
  signal?: AbortSignal,
): Promise<BotCapabilityBinding> {
  return apiFetch<BotCapabilityBinding>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}/bindings`,
    {
      method: 'PUT',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function deleteBotBinding(
  spaceId: SpaceId,
  botId: string,
  bindingId: string,
  signal?: AbortSignal,
): Promise<void> {
  return apiFetch<void>(
    `${spaceBotsBase(spaceId)}/${encodeURIComponent(botId)}/bindings/${encodeURIComponent(bindingId)}`,
    {
      method: 'DELETE',
      signal,
    },
  );
}

export function listBotThreads(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<BotThreadSummary[]> {
  return apiFetch<BotThreadSummary[]>(`${spaceBotsBase(spaceId)}/threads`, {
    method: 'GET',
    signal,
  });
}

export function createBotThread(
  spaceId: SpaceId,
  req: CreateBotThreadRequest,
  signal?: AbortSignal,
): Promise<BotThreadSummary> {
  return apiFetch<BotThreadSummary>(`${spaceBotsBase(spaceId)}/threads`, {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}

export function listBotThreadMessages(
  spaceId: SpaceId,
  threadId: string,
  signal?: AbortSignal,
): Promise<BotThreadMessage[]> {
  return apiFetch<BotThreadMessage[]>(
    `${spaceBotsBase(spaceId)}/threads/${encodeURIComponent(threadId)}/messages`,
    {
      method: 'GET',
      signal,
    },
  );
}

export function postBotThreadMessage(
  spaceId: SpaceId,
  threadId: string,
  req: PostBotThreadMessageRequest,
  signal?: AbortSignal,
): Promise<BotThreadMessage[]> {
  return apiFetch<BotThreadMessage[]>(
    `${spaceBotsBase(spaceId)}/threads/${encodeURIComponent(threadId)}/messages`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function listBotTeamTasks(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<BotTeamTask[]> {
  return apiFetch<BotTeamTask[]>(`${spaceBotsBase(spaceId)}/team-tasks`, {
    method: 'GET',
    signal,
  });
}

export function createBotTeamTask(
  spaceId: SpaceId,
  req: CreateBotTeamTaskRequest,
  signal?: AbortSignal,
): Promise<BotTeamTask> {
  return apiFetch<BotTeamTask>(`${spaceBotsBase(spaceId)}/team-tasks`, {
    method: 'POST',
    body: JSON.stringify(req),
    signal,
  });
}
