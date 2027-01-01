/**
 * Full-coverage typed HTTP wrappers for `core.bots` and space `skills` endpoints,
 * built directly on `apiClient.get / post / patch / put / del` with `AbortSignal` support
 * so BotsView never needs to mutate shared `lib/api.ts` or `lib/types.ts`.
 */
import { ApiError, apiClient } from "../../lib/api";
import type {
  BotSummary,
  BotTeamTask,
  BotThreadMessage,
  BotThreadSummary,
  BotTriggerDto,
  BotTriggerEventType,
  BotTriggerKind,
  PostBotThreadMessageResponse,
  ReasoningEffortLevel,
  RunBotTriggerResponse,
} from "../../lib/types";

export interface UpdateBotFullRequest {
  name?: string | null;
  description?: string | null;
  avatar_emoji?: string | null;
  system_prompt?: string | null;
  harness_engine?: string | null;
  model?: string | null;
  enabled?: boolean | null;
}

export interface CreateBotThreadFullRequest {
  title: string;
  participant_bot_ids?: string[];
  summarizer_bot_id?: string | null;
}

export interface PostBotThreadMessageCleanRequest {
  content: string;
  reasoning_effort?: ReasoningEffortLevel;
}

export interface CancelBotThreadRunResult {
  cancelled: boolean;
}

export interface ListBotTeamTasksParams {
  status?: string;
  to_bot_id?: string;
  thread_id?: string;
}

export interface CreateBotTeamTaskFullRequest {
  thread_id?: string | null;
  from_bot_id?: string | null;
  to_bot_id: string;
  title: string;
  payload?: Record<string, unknown>;
}

export interface UpdateBotTeamTaskRequest {
  status?: string;
  result_text?: string;
}

export interface CreateBotTriggerFullRequest {
  name: string;
  kind: BotTriggerKind;
  cron_expr?: string | null;
  event_type?: BotTriggerEventType | null;
  thread_id?: string | null;
  prompt_template: string;
  sop_graph_json?: unknown;
  enabled?: boolean | null;
  require_hitl?: boolean | null;
  time_zone?: string | null;
  quiet_pass_enabled?: boolean | null;
}

export interface UpdateBotTriggerFullRequest {
  name?: string | null;
  cron_expr?: string | null;
  event_type?: BotTriggerEventType | null;
  thread_id?: string | null;
  prompt_template?: string | null;
  sop_graph_json?: unknown;
  enabled?: boolean | null;
  require_hitl?: boolean | null;
  time_zone?: string | null;
  quiet_pass_enabled?: boolean | null;
}

export interface RunBotTriggerWithContextRequest {
  source?: string;
  input_context?: string;
}

export interface EvaluateBotPluginAccessRequest {
  plugin_id: string;
  capability: string;
}

export interface BotPluginAccessDecision {
  allowed: boolean;
  hitl_required: boolean;
  reason: string;
}

export interface SpaceSkillSummary {
  id: string;
  slug?: string;
  name: string;
  description?: string | null;
  version?: string | null;
  enabled?: boolean;
  source?: string | null;
  updated_at?: string | null;
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

/** Fetches a single named bot by ID within a space. */
export function getBot(
  spaceId: string,
  botId: string,
  signal?: AbortSignal,
): Promise<BotSummary> {
  return apiClient.get<BotSummary>(
    `/api/v1/spaces/${enc(spaceId)}/bots/${enc(botId)}`,
    signal,
  );
}

/** Partially updates a named bot with full OpenAPI field coverage. */
export function updateBotFull(
  spaceId: string,
  botId: string,
  req: UpdateBotFullRequest,
  signal?: AbortSignal,
): Promise<BotSummary> {
  return apiClient.patch<BotSummary>(
    `/api/v1/spaces/${enc(spaceId)}/bots/${enc(botId)}`,
    req,
    signal,
  );
}

/** Deletes a named bot in the space. */
export function deleteBot(
  spaceId: string,
  botId: string,
  signal?: AbortSignal,
): Promise<void> {
  return apiClient.del<void>(
    `/api/v1/spaces/${enc(spaceId)}/bots/${enc(botId)}`,
    signal,
  );
}

/** Deletes a persistent bot collaboration thread. */
export function deleteBotThread(
  spaceId: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<void> {
  return apiClient.del<void>(
    `/api/v1/spaces/${enc(spaceId)}/bots/threads/${enc(threadId)}`,
    signal,
  );
}

/** Creates a persistent multi-bot collaboration thread (including optional summarizer bot). */
export function createBotThreadFull(
  spaceId: string,
  req: CreateBotThreadFullRequest,
  signal?: AbortSignal,
): Promise<BotThreadSummary> {
  return apiClient.post<BotThreadSummary>(
    `/api/v1/spaces/${enc(spaceId)}/bots/threads`,
    req,
    signal,
  );
}

/**
 * Lists thread messages, optionally passing `?since_rev=` for incremental catch-up.
 * Accepts both bare array responses and `{ messages: [...] }` wrappers.
 */
export async function listBotThreadMessagesSinceRev(
  spaceId: string,
  threadId: string,
  sinceRev?: number,
  signal?: AbortSignal,
): Promise<BotThreadMessage[]> {
  const qs =
    typeof sinceRev === "number" && Number.isFinite(sinceRev) && sinceRev >= 0
      ? `?since_rev=${encodeURIComponent(String(Math.floor(sinceRev)))}`
      : "";
  const raw = await apiClient.get<
    BotThreadMessage[] | { messages?: BotThreadMessage[] }
  >(
    `/api/v1/spaces/${enc(spaceId)}/bots/threads/${enc(threadId)}/messages${qs}`,
    signal,
  );
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw?.messages) ? raw.messages : [];
}

/**
 * Posts a user message to a bot thread strictly matching `PostBotThreadMessageRequest`
 * (omits any ignored `model` field).
 */
export function postBotThreadMessageClean(
  spaceId: string,
  threadId: string,
  req: PostBotThreadMessageCleanRequest,
  signal?: AbortSignal,
): Promise<PostBotThreadMessageResponse> {
  const body: PostBotThreadMessageCleanRequest = {
    content: req.content,
    ...(req.reasoning_effort !== undefined
      ? { reasoning_effort: req.reasoning_effort }
      : {}),
  };
  return apiClient.post<PostBotThreadMessageResponse>(
    `/api/v1/spaces/${enc(spaceId)}/bots/threads/${enc(threadId)}/messages`,
    body,
    signal,
  );
}

/**
 * Attempts to cancel an active bot thread run on the server.
 * Gracefully degrades to `{ cancelled: false }` on 404/405 so the UI can stop locally.
 */
export async function cancelBotThreadRun(
  spaceId: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<CancelBotThreadRunResult> {
  try {
    const res = await apiClient.post<{ cancelled?: boolean } | undefined>(
      `/api/v1/spaces/${enc(spaceId)}/bots/threads/${enc(threadId)}/cancel`,
      {},
      signal,
    );
    return { cancelled: res?.cancelled ?? true };
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
      return { cancelled: false };
    }
    throw err;
  }
}

/** Lists collaborative team tasks with optional `status`, `to_bot_id`, and `thread_id` filters. */
export async function listBotTeamTasksFiltered(
  spaceId: string,
  params?: ListBotTeamTasksParams,
  signal?: AbortSignal,
): Promise<BotTeamTask[]> {
  const search = new URLSearchParams();
  if (params?.status) search.set("status", params.status);
  if (params?.to_bot_id) search.set("to_bot_id", params.to_bot_id);
  if (params?.thread_id) search.set("thread_id", params.thread_id);
  const qs = search.toString();
  const raw = await apiClient.get<BotTeamTask[] | { tasks?: BotTeamTask[] }>(
    `/api/v1/spaces/${enc(spaceId)}/bots/team-tasks${qs ? `?${qs}` : ""}`,
    signal,
  );
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw?.tasks) ? raw.tasks : [];
}

/** Delegates a new collaborative team task to a bot. */
export function createBotTeamTaskFull(
  spaceId: string,
  req: CreateBotTeamTaskFullRequest,
  signal?: AbortSignal,
): Promise<BotTeamTask> {
  return apiClient.post<BotTeamTask>(
    `/api/v1/spaces/${enc(spaceId)}/bots/team-tasks`,
    req,
    signal,
  );
}

/** Updates a collaborative team task's status or result text. */
export function updateBotTeamTask(
  spaceId: string,
  taskId: string,
  req: UpdateBotTeamTaskRequest,
  signal?: AbortSignal,
): Promise<BotTeamTask> {
  return apiClient.patch<BotTeamTask>(
    `/api/v1/spaces/${enc(spaceId)}/bots/team-tasks/${enc(taskId)}`,
    req,
    signal,
  );
}

/** Creates an autonomous duty trigger including optional `thread_id` and `sop_graph_json`. */
export function createBotTriggerFull(
  spaceId: string,
  botId: string,
  req: CreateBotTriggerFullRequest,
  signal?: AbortSignal,
): Promise<BotTriggerDto> {
  return apiClient.post<BotTriggerDto>(
    `/api/v1/spaces/${enc(spaceId)}/bots/${enc(botId)}/triggers`,
    req,
    signal,
  );
}

/** Partially updates an existing autonomous duty trigger across all supported fields. */
export function updateBotTriggerFull(
  spaceId: string,
  triggerId: string,
  req: UpdateBotTriggerFullRequest,
  signal?: AbortSignal,
): Promise<BotTriggerDto> {
  return apiClient.patch<BotTriggerDto>(
    `/api/v1/spaces/${enc(spaceId)}/bots/triggers/${enc(triggerId)}`,
    req,
    signal,
  );
}

/** Runs an autonomous duty trigger immediately with optional source and input context. */
export function runBotTriggerWithContext(
  spaceId: string,
  triggerId: string,
  req?: RunBotTriggerWithContextRequest,
  signal?: AbortSignal,
): Promise<RunBotTriggerResponse> {
  return apiClient.post<RunBotTriggerResponse>(
    `/api/v1/spaces/${enc(spaceId)}/bots/triggers/${enc(triggerId)}/run`,
    req ?? {},
    signal,
  );
}

/** Dry-runs RBAC evaluation for a bot's plugin capability access. */
export function evaluateBotPluginAccess(
  spaceId: string,
  botId: string,
  req: EvaluateBotPluginAccessRequest,
  signal?: AbortSignal,
): Promise<BotPluginAccessDecision> {
  return apiClient.post<BotPluginAccessDecision>(
    `/api/v1/spaces/${enc(spaceId)}/bots/${enc(botId)}/bindings/evaluate`,
    req,
    signal,
  );
}

/** Lists SKILL.md skills registered in a space, accepting array or `{ skills }` payloads. */
export async function listSpaceSkills(
  spaceId: string,
  signal?: AbortSignal,
): Promise<SpaceSkillSummary[]> {
  const raw = await apiClient.get<
    SpaceSkillSummary[] | { skills?: SpaceSkillSummary[] }
  >(`/api/v1/skills?space_id=${enc(spaceId)}`, signal);
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw?.skills) ? raw.skills : [];
}
