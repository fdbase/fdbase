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
import { type ComposerAttachment, utf8ByteLength } from "../agent/composerAttachments";
import {
  type BotComputeNodeOption,
  type BotHarnessStatus,
  mergeComputeNodeOptions,
} from "./botsData";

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

export interface BotMessageAttachmentPayload {
  name: string;
  mime_type: string;
  size_bytes: number;
  excerpt?: string | null;
  blob_id?: string | null;
}

export interface PostBotThreadMessageCleanRequest {
  content: string;
  reasoning_effort?: ReasoningEffortLevel;
  model?: string | null;
  attachments?: BotMessageAttachmentPayload[];
}

export interface CancelBotThreadRunResult {
  cancelled: boolean;
  thread_id?: string;
}

const MAX_ATTACHMENT_EXCERPT_CHARS = 4000;

/**
 * Serializes ready `ComposerAttachment` items into the backend `PostBotThreadMessageRequest.attachments`
 * (`BotMessageAttachmentDto`) wire shape.
 */
export function serializeComposerAttachmentsForBot(
  items: readonly Pick<
    ComposerAttachment,
    "name" | "mimeType" | "sizeBytes" | "textContent" | "uri" | "status"
  >[],
): BotMessageAttachmentPayload[] {
  const out: BotMessageAttachmentPayload[] = [];
  for (const item of items) {
    if (item.status === "error") continue;
    const name = item.name.trim();
    if (!name) continue;
    const mimeType = item.mimeType?.trim() || "application/octet-stream";
    const textContent = item.textContent?.trim();
    const uri = item.uri?.trim();
    const rawExcerpt = textContent || uri || "";
    const excerpt =
      rawExcerpt.length > MAX_ATTACHMENT_EXCERPT_CHARS
        ? `${rawExcerpt.slice(0, MAX_ATTACHMENT_EXCERPT_CHARS)}…`
        : rawExcerpt;
    const sizeBytes =
      typeof item.sizeBytes === "number" && Number.isFinite(item.sizeBytes) && item.sizeBytes >= 0
        ? Math.round(item.sizeBytes)
        : textContent
          ? utf8ByteLength(textContent)
          : 0;
    out.push({
      name,
      mime_type: mimeType,
      size_bytes: sizeBytes,
      ...(excerpt ? { excerpt } : {}),
    });
  }
  return out;
}

/** Collects and deduplicates `available_nodes` across all loaded `BotHarnessStatus` entries. */
export function collectAvailableComputeNodes(
  statusByBotId: Record<string, BotHarnessStatus>,
): BotComputeNodeOption[] {
  const collected: BotComputeNodeOption[] = [];
  for (const status of Object.values(statusByBotId)) {
    if (Array.isArray(status.available_nodes)) {
      collected.push(...status.available_nodes);
    }
  }
  return mergeComputeNodeOptions(collected);
}

/** Builds a clean `PostBotThreadMessageCleanRequest` from composer text, attachments, effort, and explicit model override. */
export function prepareBotMessagePostPayload(input: {
  text: string;
  attachments: readonly ComposerAttachment[];
  reasoningEffort?: ReasoningEffortLevel;
  explicitModelOverride?: string | null;
}): PostBotThreadMessageCleanRequest | null {
  const serializedAttachments = serializeComposerAttachmentsForBot(input.attachments);
  const content =
    input.text.trim() ||
    (serializedAttachments.length > 0
      ? serializedAttachments.map((a) => `[附件: ${a.name}]`).join(" ")
      : "");
  if (!content) return null;
  const model = input.explicitModelOverride?.trim() || undefined;
  return {
    content,
    ...(input.reasoningEffort !== undefined ? { reasoning_effort: input.reasoningEffort } : {}),
    ...(model ? { model } : {}),
    ...(serializedAttachments.length > 0 ? { attachments: serializedAttachments } : {}),
  };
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
 * Posts a user message to a bot thread matching `PostBotThreadMessageRequest`,
 * forwarding optional `reasoning_effort`, explicit `model` override, and serialized `attachments`.
 */
export function postBotThreadMessageClean(
  spaceId: string,
  threadId: string,
  req: PostBotThreadMessageCleanRequest,
  signal?: AbortSignal,
): Promise<PostBotThreadMessageResponse> {
  const trimmedModel = typeof req.model === "string" ? req.model.trim() : "";
  const attachments =
    Array.isArray(req.attachments) && req.attachments.length > 0
      ? req.attachments
      : undefined;
  const body: PostBotThreadMessageCleanRequest = {
    content: req.content,
    ...(req.reasoning_effort !== undefined
      ? { reasoning_effort: req.reasoning_effort }
      : {}),
    ...(trimmedModel ? { model: trimmedModel } : {}),
    ...(attachments ? { attachments } : {}),
  };
  return apiClient.post<PostBotThreadMessageResponse>(
    `/api/v1/spaces/${enc(spaceId)}/bots/threads/${enc(threadId)}/messages`,
    body,
    signal,
  );
}

/**
 * Requests server-side cancellation for an active bot thread run via
 * `POST /api/v1/spaces/{space_id}/bots/threads/{thread_id}/cancel`.
 * Gracefully returns `{ cancelled: false }` on HTTP 404 (e.g. older servers or already-finished run).
 */
export async function cancelBotThreadRun(
  spaceId: string,
  threadId: string,
  signal?: AbortSignal,
): Promise<CancelBotThreadRunResult> {
  try {
    const res = await apiClient.post<CancelBotThreadRunResult>(
      `/api/v1/spaces/${enc(spaceId)}/bots/threads/${enc(threadId)}/cancel`,
      {},
      signal,
    );
    return {
      cancelled: Boolean(res?.cancelled),
      ...(typeof res?.thread_id === "string" ? { thread_id: res.thread_id } : {}),
    };
  } catch (err) {
    const status =
      err instanceof ApiError
        ? err.status
        : typeof err === "object" && err !== null && "status" in err
          ? (err as { status?: unknown }).status
          : undefined;
    if (status === 404) {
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
