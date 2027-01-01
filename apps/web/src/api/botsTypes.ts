import type { ReasoningEffort, SpaceId } from './types';

export type BotPluginTarget =
  | 'core.workspace'
  | 'core.tables'
  | 'core.meetings'
  | 'core.workflows'
  | 'core.calendar'
  | 'mcp'
  | 'skill'
  | 'sidecar'
  | 'wasm';

export type BotBindingRole = 'read' | 'write' | 'admin';

export type BotTriggerKind = 'cron' | 'event' | 'manual';

export type BotTriggerEventType =
  | 'file.ingested'
  | 'table.row_created'
  | 'webhook.received'
  | 'page.updated';

export type BotTriggerStatus = 'idle' | 'running' | 'succeeded' | 'failed';

export const DEFAULT_HARNESS_ENGINE = 'zeroclaw' as const;

export const LOCAL_HARNESS_KINDS = [
  'zeroclaw',
  'claude',
  'codex',
  'pi',
  'acp',
] as const;

export type LocalHarnessKind = (typeof LOCAL_HARNESS_KINDS)[number];

export const LOCAL_WORKTREE_MODES = ['side_by_side', 'always', 'off'] as const;

export type LocalWorktreeMode = (typeof LOCAL_WORKTREE_MODES)[number];

export interface LocalHarnessBinding {
  readonly harness: LocalHarnessKind;
  readonly compute_node_id?: string | null;
  readonly workspace_dir?: string | null;
  readonly fallback_to_cloud: boolean;
  readonly worktree_mode?: LocalWorktreeMode | null;
  readonly max_concurrent_tasks?: number | null;
}

export interface UpdateBotHarnessBindingRequest {
  readonly local_harness_binding: LocalHarnessBinding | null;
}

export interface BotComputeNodeOption {
  readonly slug: string;
  readonly name: string;
  readonly online: boolean;
  readonly capabilities: readonly string[];
  readonly allowed_roots: readonly string[];
  readonly installed_harnesses: readonly string[];
  readonly last_seen_at?: string | null;
}

export interface BotHarnessStatus {
  readonly bot_id: string;
  readonly bot_slug: string;
  readonly harness_engine: string;
  readonly local_harness_binding?: LocalHarnessBinding | null;
  readonly node_online: boolean;
  readonly routing_mode: string;
  readonly status_message: string;
  readonly node_capabilities: readonly string[];
  readonly node_protocol_version?: string | null;
  readonly node_last_seen_at?: string | null;
  readonly available_nodes?: readonly BotComputeNodeOption[];
}

export const ALLOWED_HARNESS_ENGINES = [
  'zeroclaw',
  'react',
  'claude',
  'codex',
  'pi',
  'acp',
  'pty',
] as const;

export const ALLOWED_PLUGIN_DRIVERS = [
  'core',
  'builtin',
  'wire',
  'sidecar',
  'wasm',
  'mcp',
  'skill',
] as const;

export interface BotCapabilityBinding {
  readonly id: string;
  readonly bot_id: string;
  readonly plugin_id: string;
  readonly plugin_driver?: string;
  readonly allowed_capabilities?: readonly string[];
  readonly required_role?: string;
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
  readonly harness_engine?: string;
  readonly local_harness_binding?: LocalHarnessBinding | null;
  readonly model?: string | null;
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
  readonly harness_engine?: string;
  readonly local_harness_binding?: LocalHarnessBinding | null;
  readonly model?: string;
  readonly model_hint?: string;
  readonly system_prompt?: string;
  readonly enabled?: boolean;
}

export interface UpdateBotRequest {
  readonly display_name?: string;
  readonly description?: string;
  readonly harness_engine?: string;
  readonly local_harness_binding?: LocalHarnessBinding | null;
  readonly model?: string;
  readonly model_hint?: string;
  readonly system_prompt?: string;
  readonly enabled?: boolean;
}

export interface UpsertBotBindingRequest {
  readonly plugin_id: string;
  readonly plugin_driver?: string;
  readonly allowed_capabilities?: readonly string[];
  readonly required_role?: string;
  readonly role: BotBindingRole;
  readonly require_hitl: boolean;
  readonly enabled: boolean;
}

export interface BotPluginBindingInput {
  readonly plugin_id: string;
  readonly plugin_driver: string;
  readonly allowed_capabilities: readonly string[];
  readonly required_role: string;
  readonly hitl_required: boolean;
  readonly enabled: boolean;
}

export interface BotThreadSummary {
  readonly id: string;
  readonly space_id: SpaceId;
  readonly title: string;
  readonly participant_bot_ids: readonly string[];
  readonly summarizer_bot_id?: string | null;
  readonly rev?: number;
  readonly message_count?: number;
  readonly last_message_preview?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
}

export interface CreateBotThreadRequest {
  readonly title: string;
  readonly participant_bot_ids?: readonly string[];
  readonly summarizer_bot_id?: string | null;
}

export interface BotThreadMessage {
  readonly id: string;
  readonly thread_id: string;
  readonly sender_kind: 'user' | 'bot' | 'system';
  readonly sender_id: string;
  readonly sender_name: string;
  readonly content: string;
  readonly mentions?: readonly string[];
  readonly is_summary?: boolean;
  readonly rev?: number;
  readonly created_at: string;
}

export interface BotMessageAttachment {
  readonly name: string;
  readonly mime_type: string;
  readonly size_bytes: number;
  readonly excerpt?: string | null;
  readonly blob_id?: string | null;
}

export interface PostBotThreadMessageRequest {
  readonly content: string;
  readonly mentions?: readonly string[];
  readonly reasoning_effort?: ReasoningEffort | null;
  readonly model?: string | null;
  readonly attachments?: readonly BotMessageAttachment[];
}

export interface CancelBotThreadRunResponse {
  readonly cancelled: boolean;
  readonly thread_id: string;
}

export interface BotTeamTask {
  readonly id: string;
  readonly space_id: SpaceId;
  readonly thread_id?: string | null;
  readonly from_bot_id: string;
  readonly to_bot_id: string;
  readonly title: string;
  readonly status:
    | 'pending'
    | 'in_progress'
    | 'queued'
    | 'running'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | string;
  readonly result_text?: string | null;
  readonly created_at: string;
  readonly updated_at?: string;
}

export interface CreateBotTeamTaskRequest {
  readonly thread_id?: string;
  readonly from_bot_id?: string;
  readonly to_bot_id: string;
  readonly title: string;
  readonly instructions?: string;
  readonly payload?: Record<string, unknown>;
}

export interface BotTrigger {
  readonly id: string;
  readonly org_id?: string;
  readonly space_id: SpaceId;
  readonly bot_id: string;
  readonly thread_id: string | null;
  readonly name: string;
  readonly kind: BotTriggerKind;
  readonly cron_expr: string | null;
  readonly event_type: BotTriggerEventType | null;
  readonly prompt_template: string;
  readonly sop_graph_json?: Record<string, unknown> | null;
  readonly enabled: boolean;
  readonly require_hitl: boolean;
  readonly time_zone?: string;
  readonly schedule_summary?: string;
  readonly quiet_pass_enabled?: boolean;
  readonly progress_note?: string;
  readonly setup_wait_reason?: string | null;
  readonly retry_attempt?: number;
  readonly retry_not_before?: string | null;
  readonly last_run_at: string | null;
  readonly next_run_at: string | null;
  readonly last_status: BotTriggerStatus | 'passed' | 'setup_wait';
  readonly created_at: string;
  readonly updated_at: string;
}

export interface BotTriggerRun {
  readonly id: string;
  readonly trigger_id: string;
  readonly bot_id: string;
  readonly thread_id: string | null;
  readonly status: BotTriggerStatus | 'passed' | 'setup_wait' | string;
  readonly trigger_source: string;
  readonly summary: string | null;
  readonly output_message_id: string | null;
  readonly error_message: string | null;
  readonly acted?: boolean;
  readonly started_at: string;
  readonly finished_at: string | null;
}

export interface CreateBotTriggerRequest {
  readonly name: string;
  readonly kind: BotTriggerKind;
  readonly thread_id?: string | null;
  readonly cron_expr?: string | null;
  readonly event_type?: BotTriggerEventType | null;
  readonly prompt_template: string;
  readonly sop_graph_json?: Record<string, unknown> | null;
  readonly enabled?: boolean;
  readonly require_hitl?: boolean;
  readonly time_zone?: string;
  readonly quiet_pass_enabled?: boolean;
  readonly progress_note?: string;
}

export interface UpdateBotTriggerRequest {
  readonly name?: string;
  readonly kind?: BotTriggerKind;
  readonly thread_id?: string | null;
  readonly cron_expr?: string | null;
  readonly event_type?: BotTriggerEventType | null;
  readonly prompt_template?: string;
  readonly sop_graph_json?: Record<string, unknown> | null;
  readonly enabled?: boolean;
  readonly require_hitl?: boolean;
  readonly time_zone?: string;
  readonly quiet_pass_enabled?: boolean;
  readonly progress_note?: string;
}

export interface RunBotTriggerResponse {
  readonly trigger: BotTrigger;
  readonly run: BotTriggerRun;
  readonly posted_messages: readonly BotThreadMessage[];
}

export interface BotPluginCatalogEntry {
  readonly id: BotPluginTarget;
  readonly label: string;
  readonly category: 'core' | 'extension';
}

export const BOT_PLUGIN_CATALOG: readonly BotPluginCatalogEntry[] = [
  { id: 'core.workspace', label: '知识工作区', category: 'core' },
  { id: 'core.tables', label: '多维表格', category: 'core' },
  { id: 'core.meetings', label: '会议录音与纪要', category: 'core' },
  { id: 'core.workflows', label: '工作流引擎', category: 'core' },
  { id: 'core.calendar', label: '日程日历', category: 'core' },
  { id: 'mcp', label: '外部 MCP', category: 'extension' },
  { id: 'skill', label: 'SKILL.md', category: 'extension' },
  { id: 'sidecar', label: 'Wire v2 Sidecar', category: 'extension' },
  { id: 'wasm', label: 'Wasmtime 工具', category: 'extension' },
] as const;
