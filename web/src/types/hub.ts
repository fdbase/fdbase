export type TaskMode = "execute" | "plan" | "deep_plan";

export interface ToolCallView {
  tool_call_id: string;
  tool_name: string;
  args?: unknown;
  result?: unknown;
  logs?: string;
  error?: string;
  status: "running" | "done" | "error";
  duration_ms?: number;
}

export interface MessageView {
  id: string;
  seq?: number;
  role: "user" | "assistant";
  sender_name?: string;
  content: string;
  thinking?: string;
  tool_calls?: ToolCallView[];
  citations?: unknown[];
  messageKind?: string;
  status: "streaming" | "done" | "error" | "aborted";
  error?: string;
  created_at: string;
}

export interface SessionRecord {
  id: string;
  space_slug: string;
  space_id: string;
  title: string;
  mode: TaskMode;
  status: string;
  model_pattern?: string;
  session_dir: string;
  last_seq: number;
  messages: MessageView[];
  created_at: string;
  updated_at: string;
}

export interface ConversationRecord {
  id: string;
  org_id?: string;
  space_id: string;
  space_slug?: string;
  project_id?: string | null;
  slug?: string;
  title: string;
  kind?: string;
  mode?: string;
  status: string;
  pinned?: boolean;
  policy?: Record<string, unknown>;
  memory_md?: string;
  memory_version?: number;
  summary_text?: string;
  channel_id?: string | null;
  source_driver?: string;
  external_thread_key?: string;
  origin?: string;
  last_seq: number;
  last_message_at?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface UpdateConversationRequest {
  title?: string;
  pinned?: boolean;
  policy?: Record<string, unknown>;
}

export interface CompactConversationResponse {
  conversation_id: string;
  compacted: boolean;
  compacted_messages: number;
  kept_messages: number;
  estimated_tokens_before: number;
  estimated_tokens_after: number;
  summary_text: string;
}

export interface UpdateConversationMemoryResponse {
  conversation_id: string;
  memory_md: string;
  memory_version: number;
}

export interface ConversationMessage {
  id: string | number;
  conversation_id?: string;
  seq?: number;
  sender_type?: "user" | "agent" | "contact" | "system";
  sender_id?: string | null;
  sender_name?: string;
  role?: "user" | "assistant" | "system";
  message_kind?: string;
  content_md?: string;
  content?: string;
  content_json?: Record<string, unknown> | null;
  thinking?: string;
  tool_calls?: ToolCallView[];
  tool_meta?: Record<string, unknown>;
  citations?: unknown[];
  run_id?: string;
  token_usage?: Record<string, unknown>;
  pinned?: boolean;
  status?: "streaming" | "done" | "error" | "aborted";
  error?: string;
  sent_at?: string;
  created_at?: string;
}

export interface StreamEventEnvelope {
  seq: number;
  type: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export type AgentApprovalMode = "auto" | "confirm_write" | "confirm_all";

export interface SendConversationMessageInput {
  content: string;
  mode?: TaskMode;
  model_alias?: string;
  engine?: string;
  agent_profile_id?: string;
  approval_mode?: AgentApprovalMode | string;
  temperature?: number;
  reasoning_effort?: string;
  streaming_behavior?: "steer" | "followUp";
  execution_locality?:
    | "server_process"
    | "server_container"
    | "desktop_local"
    | "remote_node"
    | string;
  billing_mode?: "byok_api" | "byos_subscription" | "local_free" | string;
  work_dir?: string;
  compute_node_slug?: string;
}

export interface RunContextManifest {
  agent_profile_id?: string;
  agent_profile_slug?: string;
  agent_profile_name?: string;
  engine?: string;
  model_alias?: string;
  approval_mode?: AgentApprovalMode | string;
  skills_catalog_count?: number;
  skills_activated?: string[];
  mcp_servers_used?: string[];
  tools_count?: number;
  memory_injected?: boolean;
  summary_injected?: boolean;
  project_pack_injected?: boolean;
  compacted?: boolean;
  compacted_messages?: number;
  estimated_tokens?: number;
  budget_tokens?: number;
  [key: string]: unknown;
}

export interface AgentRunSummary {
  id: string;
  conversation_id?: string;
  engine?: string;
  model_alias?: string;
  mode?: string;
  status?: string;
  execution_locality?: string;
  billing_mode?: string;
  external_session_id?: string;
  context_manifest?: RunContextManifest;
  runner_meta?: Record<string, unknown>;
  started_at?: string;
  finished_at?: string | null;
  error?: string;
}

export interface SendConversationMessageResponse {
  conversation?: ConversationRecord;
  user_message?: ConversationMessage;
  run?: AgentRunSummary;
  status?: string;
}

export interface SyncExternalRunRequest {
  lease_epoch: number;
  phase: "checkpoint" | "final";
  status?: "queued" | "running" | "waiting_approval" | "completed" | "failed" | "aborted" | string;
  content_md?: string;
  content_json?: Record<string, unknown>;
  tool_meta?: Record<string, unknown>;
  citations?: unknown[];
  token_usage?: Record<string, unknown>;
  external_message_id?: string;
  external_session_id?: string;
  runner_meta?: Record<string, unknown>;
  error?: string;
  billing_mode?: "byok_api" | "byos_subscription" | "local_free" | string;
}

export interface SyncExternalRunResponse {
  run?: AgentRunSummary;
  assistant_message?: ConversationMessage;
  message?: ConversationMessage;
  deduplicated?: boolean;
  status?: string;
}

// --- M5: Multi-AI Agent Rooms & Omnichannel Inbox (mod-agent-rooms) ---

export type AgentProfileKind =
  | "internal"
  | "external_acp"
  | "external_mcp"
  | "webhook_bot"
  | "service"
  | string;

export interface AgentToolScope {
  allowed_tools?: string[];
  denied_tools?: string[];
  mcp_servers?: string[];
  skill_slugs?: string[];
  [key: string]: unknown;
}

export interface AgentDefaultPolicy {
  max_tool_turns?: number;
  context_budget_tokens?: number;
  approval_mode?: AgentApprovalMode | string;
  auto_compact?: boolean;
  [key: string]: unknown;
}

export interface AgentProfile {
  id: string;
  org_id?: string;
  space_id?: string | null;
  slug: string;
  name: string;
  kind: AgentProfileKind;
  engine?: string;
  billing_mode?: "byok_api" | "byos_subscription" | "local_free" | string;
  node_selector?: Record<string, unknown>;
  model_alias?: string;
  persona_md?: string;
  avatar_ref?: string;
  capabilities?: Record<string, unknown>;
  tool_scope?: AgentToolScope;
  default_policy?: AgentDefaultPolicy;
  status?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CreateAgentProfileRequest {
  slug: string;
  name: string;
  kind: AgentProfileKind;
  engine?: string;
  billing_mode?: "byok_api" | "byos_subscription" | "local_free" | string;
  node_selector?: Record<string, unknown>;
  model_alias?: string;
  persona_md?: string;
  avatar_ref?: string;
  capabilities?: Record<string, unknown>;
  tool_scope?: AgentToolScope;
  default_policy?: AgentDefaultPolicy;
  space_id?: string;
}

export type RoomOrchestrationMode =
  | "mention"
  | "parallel_synthesis"
  | "debate"
  | "relay"
  | "round_robin"
  | "moderator";

export interface RoomTurnReply {
  agent_slug?: string;
  agent_name?: string;
  content?: string;
  status?: string;
  tokens?: number;
  error?: string;
}

export interface RoomTurnRequest {
  content: string;
  mode: RoomOrchestrationMode;
  mentions: string[];
}

export interface RoomTurnResponse {
  conversation_id?: string;
  turn_id?: string;
  mode?: string;
  replies?: RoomTurnReply[];
  messages?: ConversationMessage[];
  summary?: string;
  circuit_tripped?: boolean;
  total_tokens?: number;
}

export type ChatImportFormat = "whatsapp_txt" | "telegram_json" | "wechat_json" | "slack_json";

export interface ConversationImportRequest {
  format: ChatImportFormat;
  title: string;
  raw_text: string;
}

export interface ConversationImportResponse {
  conversation?: ConversationRecord;
  conversation_id?: string;
  title?: string;
  imported_count?: number;
  skipped_count?: number;
  deduplicated_count?: number;
}

export interface UpdateAgentProfileRequest {
  name?: string;
  kind?: AgentProfileKind;
  engine?: string;
  billing_mode?: "byok_api" | "byos_subscription" | "local_free" | string;
  node_selector?: Record<string, unknown>;
  model_alias?: string;
  persona_md?: string;
  avatar_ref?: string;
  capabilities?: Record<string, unknown>;
  tool_scope?: AgentToolScope;
  default_policy?: AgentDefaultPolicy;
  status?: string;
}

export interface PromoteConversationKBResponse {
  count: number;
  promoted?: Array<{
    chunk_id?: string;
    source_uri?: string;
    seq?: number;
  }>;
}

export interface StopRoomTurnResponse {
  cancelled?: number;
  stopped?: boolean;
  message?: string;
}
