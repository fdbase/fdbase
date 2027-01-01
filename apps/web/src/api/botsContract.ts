import type { SpaceId } from './types';
import {
  ALLOWED_HARNESS_ENGINES, ALLOWED_PLUGIN_DRIVERS, DEFAULT_HARNESS_ENGINE,
  LOCAL_HARNESS_KINDS, LOCAL_WORKTREE_MODES,
  type BotBindingRole, type BotCapabilityBinding, type BotComputeNodeOption,
  type BotHarnessStatus, type BotPluginBindingInput, type BotSummary,
  type BotTeamTask, type BotThreadMessage, type BotThreadSummary,
  type CancelBotThreadRunResponse, type CreateBotRequest, type CreateBotTeamTaskRequest,
  type LocalHarnessBinding, type LocalHarnessKind, type LocalWorktreeMode,
  type PostBotThreadMessageRequest, type UpdateBotRequest, type UpsertBotBindingRequest,
} from './botsTypes.ts';

export * from './botsTypes.ts';

type RawRecord = Record<string, unknown>;

function optTrimmed(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function toTrimmedStringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.map((item) => String(item ?? '').trim()).filter(Boolean) : [];
}

export function normalizeLocalHarnessKind(raw?: string | null): LocalHarnessKind {
  const norm = (raw ?? '').trim().toLowerCase();
  return (LOCAL_HARNESS_KINDS as readonly string[]).includes(norm)
    ? (norm as LocalHarnessKind)
    : 'zeroclaw';
}

export function normalizeLocalWorktreeMode(raw: unknown): LocalWorktreeMode | null {
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  return (LOCAL_WORKTREE_MODES as readonly string[]).includes(norm)
    ? (norm as LocalWorktreeMode)
    : null;
}

export function normalizeMaxConcurrentTasks(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  const rounded = Math.floor(raw);
  if (rounded < 1) return null;
  return Math.min(16, rounded);
}

export function normalizeLocalHarnessBinding(raw: unknown): LocalHarnessBinding | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as RawRecord;
  if (!optTrimmed(obj.harness)) return null;
  const worktreeMode = normalizeLocalWorktreeMode(obj.worktree_mode);
  const maxConcurrentTasks = normalizeMaxConcurrentTasks(obj.max_concurrent_tasks);
  return {
    harness: normalizeLocalHarnessKind(String(obj.harness)),
    compute_node_id: optTrimmed(obj.compute_node_id) ?? null,
    workspace_dir: optTrimmed(obj.workspace_dir) ?? null,
    fallback_to_cloud: typeof obj.fallback_to_cloud === 'boolean' ? obj.fallback_to_cloud : true,
    ...(worktreeMode !== null ? { worktree_mode: worktreeMode } : {}),
    ...(maxConcurrentTasks !== null ? { max_concurrent_tasks: maxConcurrentTasks } : {}),
  };
}

export function normalizeBotComputeNodeOption(raw: RawRecord): BotComputeNodeOption | null {
  const slug = optTrimmed(raw.slug);
  if (!slug) return null;
  return {
    slug,
    name: optTrimmed(raw.name) ?? slug,
    online: Boolean(raw.online),
    capabilities: toTrimmedStringList(raw.capabilities),
    allowed_roots: toTrimmedStringList(raw.allowed_roots),
    installed_harnesses: toTrimmedStringList(raw.installed_harnesses).map((h) => h.toLowerCase()),
    last_seen_at: optTrimmed(raw.last_seen_at) ?? null,
  };
}

export function normalizeBotHarnessStatus(raw: RawRecord): BotHarnessStatus {
  const availableNodes = Array.isArray(raw.available_nodes)
    ? raw.available_nodes
        .filter((item): item is RawRecord => typeof item === 'object' && item !== null)
        .map(normalizeBotComputeNodeOption)
        .filter((item): item is BotComputeNodeOption => item !== null)
    : [];
  return {
    bot_id: String(raw.bot_id ?? ''),
    bot_slug: String(raw.bot_slug ?? ''),
    harness_engine: normalizeHarnessEngineValue(typeof raw.harness_engine === 'string' ? raw.harness_engine : undefined),
    local_harness_binding: normalizeLocalHarnessBinding(raw.local_harness_binding),
    node_online: Boolean(raw.node_online),
    routing_mode: String(raw.routing_mode ?? 'cloud_only'),
    status_message: String(raw.status_message ?? ''),
    node_capabilities: toTrimmedStringList(raw.node_capabilities),
    node_protocol_version: typeof raw.node_protocol_version === 'string' ? raw.node_protocol_version : null,
    node_last_seen_at: typeof raw.node_last_seen_at === 'string' ? raw.node_last_seen_at : null,
    available_nodes: availableNodes,
  };
}

export function normalizeHarnessEngineValue(raw?: string | null): string {
  const norm = (raw ?? '').trim().toLowerCase();
  if (!norm || norm === 'builtin' || norm === DEFAULT_HARNESS_ENGINE) {
    return DEFAULT_HARNESS_ENGINE;
  }
  return norm;
}

export function formatHarnessEngineLabel(raw?: string | null): string {
  const trimmed = (raw ?? '').trim();
  const norm = trimmed.toLowerCase();
  if (!norm || norm === DEFAULT_HARNESS_ENGINE || norm === 'builtin') {
    return '内置 ZeroClaw';
  }
  if (norm === 'react') return '轻量 ReAct';
  if (norm === 'claude') return 'Claude';
  if (norm === 'codex') return 'Codex';
  if (norm === 'pi') return 'Pi';
  if (norm === 'acp') return 'ACP';
  if (norm === 'pty') return 'PTY';
  return trimmed;
}

function isHarnessEngine(val: string): boolean {
  const norm = val.trim().toLowerCase();
  return (
    norm === 'builtin' ||
    (ALLOWED_HARNESS_ENGINES as readonly string[]).includes(norm)
  );
}

export function inferPluginDriver(pluginId: string): string {
  const norm = pluginId.trim().toLowerCase();
  if (norm.startsWith('core.')) return 'core';
  if ((ALLOWED_PLUGIN_DRIVERS as readonly string[]).includes(norm)) return norm;
  return 'core';
}

export function capabilitiesForRole(role: BotBindingRole): string[] {
  if (role === 'admin') return ['*'];
  if (role === 'write') return ['read', 'search', 'write'];
  return ['read', 'search'];
}

export function roleFromBackendBinding(raw: RawRecord): BotBindingRole {
  if (raw.role === 'read' || raw.role === 'write' || raw.role === 'admin') return raw.role;
  const requiredRole = typeof raw.required_role === 'string' ? raw.required_role.toLowerCase() : '';
  const caps = Array.isArray(raw.allowed_capabilities) ? raw.allowed_capabilities.map((c) => String(c).toLowerCase()) : [];
  if (requiredRole === 'admin' || requiredRole === 'owner' || caps.includes('*') || caps.includes('admin')) return 'admin';
  if (caps.includes('write') || caps.includes('execute') || caps.includes('push')) return 'write';
  return 'read';
}

export function normalizeBotSummary(raw: RawRecord): BotSummary {
  const rawEngine = optTrimmed(raw.harness_engine);
  const harnessEngine = rawEngine ? normalizeHarnessEngineValue(rawEngine) : undefined;
  const model = optTrimmed(raw.model) ?? null;
  const modelHint =
    optTrimmed(raw.model_hint) ??
    (harnessEngine && harnessEngine !== DEFAULT_HARNESS_ENGINE ? harnessEngine : (model ?? undefined));
  const rawBindings = Array.isArray(raw.bindings)
    ? raw.bindings.filter((b): b is RawRecord => typeof b === 'object' && b !== null).map(normalizeBotBinding)
    : undefined;
  return {
    id: String(raw.id ?? ''),
    space_id: String(raw.space_id ?? '') as SpaceId,
    handle: String(raw.slug ?? raw.handle ?? ''),
    display_name: String(raw.name ?? raw.display_name ?? ''),
    description: typeof raw.description === 'string' && raw.description ? raw.description : undefined,
    harness_engine: harnessEngine,
    local_harness_binding: normalizeLocalHarnessBinding(raw.local_harness_binding),
    model,
    model_hint: modelHint,
    system_prompt: typeof raw.system_prompt === 'string' && raw.system_prompt ? raw.system_prompt : undefined,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    bindings: rawBindings,
    created_at: typeof raw.created_at === 'string' ? raw.created_at : undefined,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : undefined,
  };
}

export function toCreateBotPayload(req: CreateBotRequest): Record<string, unknown> {
  const hint = req.model_hint?.trim();
  const explicitHarness = req.harness_engine?.trim();
  const harness = explicitHarness
    ? normalizeHarnessEngineValue(explicitHarness)
    : hint && isHarnessEngine(hint) ? normalizeHarnessEngineValue(hint) : undefined;
  const model = req.model?.trim() || (hint && !isHarnessEngine(hint) ? hint : undefined);
  const payload: Record<string, unknown> = { slug: req.handle.trim(), name: req.display_name.trim() };
  if (req.description !== undefined) payload.description = req.description;
  if (req.system_prompt !== undefined) payload.system_prompt = req.system_prompt;
  if (harness !== undefined) payload.harness_engine = harness;
  if (req.local_harness_binding !== undefined && req.local_harness_binding !== null) {
    payload.local_harness_binding = req.local_harness_binding;
  }
  if (model !== undefined) payload.model = model;
  if (req.enabled !== undefined) payload.enabled = req.enabled;
  return payload;
}

export function toUpdateBotPayload(req: UpdateBotRequest): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (req.display_name !== undefined) payload.name = req.display_name;
  if (req.description !== undefined) payload.description = req.description;
  if (req.system_prompt !== undefined) payload.system_prompt = req.system_prompt;
  if (req.enabled !== undefined) payload.enabled = req.enabled;
  if (req.harness_engine !== undefined) {
    payload.harness_engine = normalizeHarnessEngineValue(req.harness_engine);
  } else if (req.model_hint !== undefined) {
    const hint = req.model_hint.trim();
    if (!hint) payload.harness_engine = DEFAULT_HARNESS_ENGINE;
    else if (isHarnessEngine(hint)) payload.harness_engine = normalizeHarnessEngineValue(hint);
    else payload.model = hint;
  }
  if (req.local_harness_binding !== undefined) payload.local_harness_binding = req.local_harness_binding;
  if (req.model !== undefined) payload.model = req.model;
  return payload;
}

export function normalizeBotBinding(raw: RawRecord): BotCapabilityBinding {
  const pluginId = String(raw.plugin_id ?? '');
  const role = roleFromBackendBinding(raw);
  const allowedCapabilities = Array.isArray(raw.allowed_capabilities)
    ? raw.allowed_capabilities.map((c) => String(c))
    : capabilitiesForRole(role);
  const hitl = typeof raw.hitl_required === 'boolean' ? raw.hitl_required : typeof raw.require_hitl === 'boolean' ? raw.require_hitl : true;
  return {
    id: String(raw.id ?? `${raw.bot_id ?? ''}:${pluginId}`),
    bot_id: String(raw.bot_id ?? ''),
    plugin_id: pluginId,
    plugin_driver: optTrimmed(raw.plugin_driver) ?? inferPluginDriver(pluginId),
    allowed_capabilities: allowedCapabilities,
    required_role: optTrimmed(raw.required_role) ?? (role === 'admin' ? 'admin' : 'member'),
    role,
    require_hitl: hitl,
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : undefined,
  };
}

export function toBotBindingInput(req: UpsertBotBindingRequest): BotPluginBindingInput {
  return {
    plugin_id: req.plugin_id,
    plugin_driver: req.plugin_driver ?? inferPluginDriver(req.plugin_id),
    allowed_capabilities: req.allowed_capabilities ?? capabilitiesForRole(req.role),
    required_role: req.required_role ?? (req.role === 'admin' ? 'admin' : 'member'),
    hitl_required: req.require_hitl,
    enabled: req.enabled,
  };
}

export function normalizeBotThreadSummary(raw: RawRecord): BotThreadSummary {
  return {
    id: String(raw.id ?? ''),
    space_id: String(raw.space_id ?? '') as SpaceId,
    title: String(raw.title ?? ''),
    participant_bot_ids: Array.isArray(raw.participant_bot_ids) ? raw.participant_bot_ids.map((id) => String(id)) : [],
    summarizer_bot_id: typeof raw.summarizer_bot_id === 'string' ? raw.summarizer_bot_id : null,
    rev: typeof raw.rev === 'number' ? raw.rev : undefined,
    message_count: typeof raw.message_count === 'number' ? raw.message_count : undefined,
    last_message_preview: optTrimmed(raw.last_message_preview),
    created_at: typeof raw.created_at === 'string' ? raw.created_at : undefined,
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : undefined,
  };
}

export function normalizeBotThreadMessage(raw: RawRecord): BotThreadMessage {
  const rawKind = String(raw.sender_type ?? raw.sender_kind ?? 'bot').toLowerCase();
  const senderKind: 'user' | 'bot' | 'system' = rawKind === 'user' || rawKind === 'system' ? rawKind : 'bot';
  const senderId = String(raw.sender_bot_id ?? raw.sender_user_id ?? raw.sender_id ?? '');
  const senderName =
    optTrimmed(raw.sender_name) ??
    (senderKind === 'user' ? '我' : senderKind === 'system' ? '系统' : senderId || 'AI 同事');
  const mentions = Array.isArray(raw.mentioned_bot_slugs)
    ? raw.mentioned_bot_slugs.map((m) => String(m))
    : Array.isArray(raw.mentions) ? raw.mentions.map((m) => String(m)) : [];
  return {
    id: String(raw.id ?? ''),
    thread_id: String(raw.thread_id ?? ''),
    sender_kind: senderKind,
    sender_id: senderId,
    sender_name: senderName,
    content: String(raw.content ?? ''),
    mentions,
    is_summary: Boolean(raw.is_summary),
    rev: typeof raw.rev === 'number' ? raw.rev : undefined,
    created_at: String(raw.created_at ?? ''),
  };
}

export function normalizePostMessageResponse(raw: unknown): BotThreadMessage[] {
  if (Array.isArray(raw)) {
    return raw.filter((m): m is RawRecord => typeof m === 'object' && m !== null).map(normalizeBotThreadMessage);
  }
  if (typeof raw !== 'object' || raw === null) return [];
  const obj = raw as RawRecord;
  const out: RawRecord[] = [];
  if (typeof obj.user_message === 'object' && obj.user_message !== null) out.push(obj.user_message as RawRecord);
  if (Array.isArray(obj.dispatched_bot_replies)) {
    for (const item of obj.dispatched_bot_replies) {
      if (typeof item === 'object' && item !== null) out.push(item as RawRecord);
    }
  }
  if (typeof obj.summary_message === 'object' && obj.summary_message !== null) out.push(obj.summary_message as RawRecord);
  return out.map(normalizeBotThreadMessage);
}

export function normalizeBotTeamTask(raw: RawRecord): BotTeamTask {
  return {
    id: String(raw.id ?? ''),
    space_id: String(raw.space_id ?? '') as SpaceId,
    thread_id: typeof raw.thread_id === 'string' ? raw.thread_id : null,
    from_bot_id: typeof raw.from_bot_id === 'string' ? raw.from_bot_id : '',
    to_bot_id: String(raw.to_bot_id ?? ''),
    title: String(raw.title ?? ''),
    status: String(raw.status ?? 'pending'),
    result_text: typeof raw.result_text === 'string' ? raw.result_text : null,
    created_at: String(raw.created_at ?? ''),
    updated_at: typeof raw.updated_at === 'string' ? raw.updated_at : undefined,
  };
}

export function extractModelOverrideFromKey(selectedModelKey?: string | null): string | undefined {
  const trimmed = (selectedModelKey ?? '').trim();
  if (!trimmed) return undefined;
  const sep = trimmed.indexOf('::');
  if (sep < 0) return trimmed;
  const modelId = trimmed.slice(sep + 2).trim();
  return modelId || undefined;
}

export function toPostBotThreadMessagePayload(
  req: PostBotThreadMessageRequest,
): Record<string, unknown> {
  const payload: Record<string, unknown> = { content: req.content };
  if (req.reasoning_effort) payload.reasoning_effort = req.reasoning_effort;
  const model = req.model?.trim();
  if (model) payload.model = model;
  if (req.attachments && req.attachments.length > 0) payload.attachments = req.attachments;
  return payload;
}

export async function executeCancelBotThreadRun(
  spaceId: SpaceId,
  threadId: string,
  postJson: (path: string) => Promise<Record<string, unknown> | null | undefined>,
): Promise<CancelBotThreadRunResponse> {
  const path = `/api/v1/spaces/${encodeURIComponent(spaceId)}/bots/threads/${encodeURIComponent(threadId)}/cancel`;
  try {
    const raw = await postJson(path);
    return {
      cancelled: Boolean(raw?.cancelled),
      thread_id:
        typeof raw?.thread_id === 'string' && raw.thread_id.trim()
          ? raw.thread_id.trim()
          : threadId,
    };
  } catch (err) {
    if (typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 404) {
      return { cancelled: false, thread_id: threadId };
    }
    throw err;
  }
}

export function toCreateTeamTaskPayload(req: CreateBotTeamTaskRequest): Record<string, unknown> {
  const payload: Record<string, unknown> = { to_bot_id: req.to_bot_id, title: req.title };
  if (req.thread_id) payload.thread_id = req.thread_id;
  if (req.from_bot_id) payload.from_bot_id = req.from_bot_id;
  if (req.payload) {
    payload.payload = req.payload;
  } else if (req.instructions?.trim()) {
    payload.payload = { instructions: req.instructions.trim() };
  }
  return payload;
}
