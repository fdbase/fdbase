/* ==========================================================================
   FDBase OpenAPI 3.1 Type Definitions
   Strictly aligned to docs/openapi.json (v0.1.0).
   ========================================================================== */

export type OrgId = string;
export type UserId = string;
export type SpaceId = string;
export type ConversationId = string;
export type ApprovalId = string;
export type MessageId = string;
export type ProviderId = string;
export type SecretId = string;
export type SessionId = string;
export type OidcProviderId = string;
export type ApiTokenId = string;
export type ShareLinkId = string;
export type UpdateJobId = string;
export type FolderId = string;
export type DocumentId = string;
export type TableId = string;
export type FieldId = string;
export type RecordId = string;

export type Role = 'owner' | 'admin' | 'member';
export type SpaceRole = 'admin' | 'editor' | 'viewer';
export type UserStatus = 'active' | 'disabled';
export type SecretScopeType = 'org' | 'space' | 'provider';
export type ProviderKind =
  | 'openai_compatible'
  | 'openai_responses'
  | 'anthropic'
  | 'ollama'
  | 'gemini';
export type ReasoningEffort = 'off' | 'low' | 'medium' | 'high' | 'auto';
export type ApprovalRiskLevel = 'low' | 'medium' | 'high' | 'critical';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';
export type ApprovalDecision = 'approve' | 'reject';
export type MessageRole = 'user' | 'assistant' | 'system' | 'tool';
export type MessageStatus = 'streaming' | 'completed' | 'cancelled' | 'failed';
export type DocumentKind = 'markdown' | 'file';
export type UpdateMode = 'docker' | 'binary';
export type UpdateJobStatus =
  | 'pending'
  | 'backing_up'
  | 'applying'
  | 'verifying'
  | 'succeeded'
  | 'rolled_back'
  | 'failed';

export interface ErrorBody {
  code: string;
  message: string;
}

export interface HealthResponse {
  status: string;
  version: string;
  timestamp: string;
}

export interface VersionInfo {
  name: string;
  version: string;
  edition: string;
  api_version: string;
}

export interface ModuleMeta {
  id: string;
  name: string;
  version: string;
}

export interface Principal {
  user_id: UserId;
  org_id: OrgId;
  role: Role;
  email: string;
  display_name: string;
  session_id: SessionId;
}

export interface SetupStatusResponse {
  initialized: boolean;
  site_name?: string | null;
}

export interface SetupInitRequest {
  site_name: string;
  admin_email: string;
  admin_display_name: string;
  admin_password: string;
  default_space_name: string;
}

export interface SetupInitResponse {
  token: string;
  user: UserSummary;
  org: OrgSummary;
  default_space: SpaceSummary;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface AuthResponse {
  token: string;
  expires_at: string;
  user: UserSummary;
  org: OrgSummary;
}

export interface MeResponse {
  user: UserSummary;
  org: OrgSummary;
}

export interface UserSummary {
  id: UserId;
  org_id: OrgId;
  email: string;
  display_name: string;
  role: Role;
  status: UserStatus;
  avatar_color: string;
  created_at: string;
}

export interface OrgSummary {
  id: OrgId;
  slug: string;
  name: string;
  brand_json: unknown;
  created_at: string;
}

export interface CreateMemberRequest {
  email: string;
  display_name: string;
  password: string;
  role: Role;
  avatar_color?: string | null;
}

export interface UpdateMemberRequest {
  display_name?: string | null;
  role?: Role | null;
  status?: UserStatus | null;
  avatar_color?: string | null;
}

export interface SpaceSummary {
  id: SpaceId;
  org_id: OrgId;
  slug: string;
  name: string;
  description: string;
  accent_color: string;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

export interface SpaceMemberSummary {
  space_id: SpaceId;
  user_id: UserId;
  email: string;
  display_name: string;
  avatar_color: string;
  role: SpaceRole;
  created_at: string;
}

export interface CreateSpaceRequest {
  name: string;
  slug?: string | null;
  description?: string | null;
  accent_color?: string | null;
}

export interface UpdateSpaceRequest {
  name?: string | null;
  description?: string | null;
  accent_color?: string | null;
}

export interface UpsertSpaceMemberRequest {
  user_id: UserId;
  role: SpaceRole;
}

export interface ProviderSummary {
  id: ProviderId;
  org_id: OrgId;
  name: string;
  kind: ProviderKind;
  base_url: string;
  default_model: string;
  models: string[];
  has_api_key: boolean;
  is_default: boolean;
  enabled: boolean;
  sort_order?: number;
  extra_headers?: Record<string, string>;
  extra_body?: Record<string, unknown>;
  model_overrides?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface CreateProviderRequest {
  name: string;
  kind: ProviderKind;
  base_url: string;
  default_model: string;
  models?: string[] | null;
  api_key?: string | null;
  is_default?: boolean | null;
  enabled?: boolean | null;
  extra_headers?: Record<string, string> | null;
  extra_body?: Record<string, unknown> | null;
  model_overrides?: Record<string, unknown> | null;
  sort_order?: number | null;
  clone_secret_from_provider_id?: ProviderId | null;
}

export interface UpdateProviderRequest {
  name?: string | null;
  kind?: ProviderKind | null;
  base_url?: string | null;
  default_model?: string | null;
  models?: string[] | null;
  api_key?: string | null;
  is_default?: boolean | null;
  enabled?: boolean | null;
  extra_headers?: Record<string, string> | null;
  extra_body?: Record<string, unknown> | null;
  model_overrides?: Record<string, unknown> | null;
  sort_order?: number | null;
}

export type ProviderProbeMode = 'inference' | 'models';

export interface ProviderTestResponse {
  ok: boolean;
  latency_ms: number;
  message: string;
  ttft_ms?: number | null;
  probe_mode?: ProviderProbeMode | null;
  upstream_request_id?: string | null;
  tested_model?: string | null;
  error_code?: string | null;
  http_status?: number | null;
  resolved_url?: string | null;
  remediation?: string | null;
}

export interface FetchProviderModelsResponse {
  ok: boolean;
  models: string[];
  resolved_url?: string | null;
  latency_ms?: number | null;
  error_code?: string | null;
  message?: string | null;
}

export interface GatewayModelCapabilities {
  thinking: boolean;
  vision: boolean;
  tool_use: boolean;
}

export interface GatewayModelEntry {
  id: string;
  display_name: string;
  provider_id: ProviderId;
  provider_name: string;
  provider_kind: string;
  capabilities: GatewayModelCapabilities;
  context_window: number;
  max_output_tokens?: number | null;
  supported_effort_levels: string[];
  default_effort?: string | null;
  is_default: boolean;
  has_override?: boolean;
}

export interface GatewayModelsResponse {
  models: GatewayModelEntry[];
}

export interface ModelUsageBreakdown {
  model: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export interface DailyUsageBreakdown {
  day: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export interface ProviderUsageBreakdown {
  provider_id?: string | null;
  provider_name: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export interface UsageSummary {
  total_requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  by_model: ModelUsageBreakdown[];
  by_day?: DailyUsageBreakdown[];
  by_provider?: ProviderUsageBreakdown[];
}

export interface ApprovalSummary {
  id: ApprovalId;
  org_id: OrgId;
  space_id: SpaceId;
  conversation_id?: ConversationId | null;
  action_kind: string;
  title: string;
  summary: string;
  payload_json: unknown;
  risk_level: ApprovalRiskLevel;
  status: ApprovalStatus;
  requested_by?: UserId | null;
  decided_by?: UserId | null;
  decision_note?: string | null;
  created_at: string;
  decided_at?: string | null;
  expires_at?: string | null;
}

export interface CreateApprovalRequest {
  space_id: SpaceId;
  conversation_id?: ConversationId | null;
  action_kind: string;
  title: string;
  summary: string;
  payload_json?: unknown;
  risk_level?: ApprovalRiskLevel | null;
  expires_at?: string | null;
}

export interface DecideApprovalRequest {
  decision: ApprovalDecision;
  note?: string | null;
}

export interface AuditLogEntry {
  id: number;
  org_id: OrgId;
  space_id?: SpaceId | null;
  actor_user_id?: UserId | null;
  action: string;
  target_type: string;
  target_id?: string | null;
  detail_json: unknown;
  ip_addr?: string | null;
  created_at: string;
}

export interface ModelRoleTarget {
  provider_id?: ProviderId | null;
  model?: string | null;
  reasoning_effort?: string | null;
}

export type ModelRoleValue = ModelRoleTarget | string | null;

export interface ModelRoleAssignments {
  default?: ModelRoleValue;
  title?: ModelRoleValue;
  compact?: ModelRoleValue;
  subagent?: ModelRoleValue;
}

export interface SystemSettingsView {
  site_name: string;
  default_theme: string;
  update_channel: string;
  update_manifest_url?: string | null;
  model_roles?: ModelRoleAssignments | null;
}

export interface UpdateSystemSettingsRequest {
  site_name?: string | null;
  default_theme?: string | null;
  update_channel?: string | null;
  update_manifest_url?: string | null;
  model_roles?: ModelRoleAssignments | null;
}

export interface ConversationSummary {
  id: ConversationId;
  org_id: OrgId;
  space_id: SpaceId;
  title: string;
  agent_name: string;
  agent_color: string;
  provider_id?: ProviderId | null;
  model_override?: string | null;
  last_message_preview: string;
  last_message_at?: string | null;
  pending_approval_count: number;
  pending_approval_title?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateConversationRequest {
  space_id: SpaceId;
  title?: string | null;
  agent_name?: string | null;
  agent_color?: string | null;
  provider_id?: ProviderId | null;
  model_override?: string | null;
}

export interface UpdateConversationRequest {
  title?: string | null;
  provider_id?: ProviderId | null;
  model_override?: string | null;
}

export interface MessageView {
  id: MessageId;
  conversation_id: ConversationId;
  org_id: OrgId;
  space_id: SpaceId;
  role: MessageRole;
  author_user_id?: UserId | null;
  author_name: string;
  content: string;
  reply_to_id?: MessageId | null;
  approval_id?: ApprovalId | null;
  status: MessageStatus;
  metadata_json: unknown;
  created_at: string;
}

export type ChatAttachmentKind = 'image' | 'pdf' | 'code' | 'document';

export interface ChatAttachmentInput {
  kind: ChatAttachmentKind;
  name: string;
  mime_type?: string | null;
  size_bytes?: number | null;
  blob_key?: string | null;
  extracted_text?: string | null;
}

export interface SendMessageRequest {
  content: string;
  reply_to_id?: MessageId | null;
  provider_id?: ProviderId | null;
  model_override?: string | null;
  referenced_doc_ids?: DocumentId[];
  reasoning_effort?: ReasoningEffort | null;
}

/**
 * Streaming send request matching `server/crates/fdbase-server/src/routes/chat.rs::StreamMessageRequest`
 * (`#[serde(flatten)] base: SendMessageRequest` + `attachments` + `workspace_refs`).
 */
export interface StreamMessageRequest extends SendMessageRequest {
  workspace_refs?: string[];
  attachments?: ChatAttachmentInput[];
}

export interface EditMessageAndResendRequest {
  content: string;
  provider_id?: ProviderId | null;
  model_override?: string | null;
  referenced_doc_ids?: DocumentId[];
  workspace_refs?: string[];
  attachments?: ChatAttachmentInput[];
  reasoning_effort?: ReasoningEffort | null;
}

export interface RegenerateMessageRequest {
  provider_id?: ProviderId | null;
  model_override?: string | null;
  reasoning_effort?: ReasoningEffort | null;
}

export interface AutoTitleRequest {
  force?: boolean;
}

export interface ChatMessageSearchHit {
  message_id: MessageId;
  conversation_id: ConversationId;
  conversation_title: string;
  space_id: SpaceId;
  role: MessageRole;
  snippet: string;
  rank: number;
  created_at: string;
}

export interface SearchChatMessagesResponse {
  hits: ChatMessageSearchHit[];
  total: number;
}

export interface CompactionRecord {
  summary: string;
  compacted_count: number;
  created_at: string;
  tokens_before?: number | null;
  tokens_after?: number | null;
  redaction_count?: number | null;
  anchor_message_id?: MessageId | null;
}

export interface StopStreamResponse {
  stopped: boolean;
}

export interface TokenUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  context_window?: number | null;
}

export type ChatStreamEvent =
  | {
      type: 'message_started';
      message_id: MessageId;
      conversation_id: ConversationId;
    }
  | {
      type: 'delta';
      text: string;
    }
  | {
      type: 'thinking_delta';
      delta: string;
      elapsed_ms?: number;
    }
  | {
      type: 'tool_started';
      tool_name: string;
      arguments: unknown;
    }
  | {
      type: 'tool_completed';
      output: ToolExecutionOutput;
    }
  | {
      type: 'approval_required';
      approval: ApprovalSummary;
    }
  | ({
      type: 'compaction';
    } & CompactionRecord)
  | {
      type: 'completed';
      message: MessageView;
      usage?: TokenUsage | null;
    }
  | {
      type: 'done';
      usage?: TokenUsage | null;
    }
  | {
      type: 'cancelled';
    }
  | {
      type: 'error';
      code: string;
      message: string;
    };

export type AttentionDot = 'none' | 'unread' | 'pending_approval' | 'failed';

export interface BotReplyDeltaEvent {
  type: 'bot_reply_delta';
  rev?: number;
  space_id: SpaceId;
  thread_id: string;
  bot_id: string;
  bot_slug: string;
  bot_name: string;
  delta: string;
  done: boolean;
}

export interface BotThinkingDeltaEvent {
  type: 'bot_thinking_delta';
  rev?: number;
  space_id: SpaceId;
  room_id?: string;
  thread_id?: string;
  bot_id: string;
  bot_slug?: string;
  bot_name?: string;
  message_id?: string;
  delta: string;
  done: boolean;
}

export interface BotToolStepEvent {
  type: 'bot_tool_step';
  rev?: number;
  space_id: SpaceId;
  thread_id: string;
  bot_id: string;
  bot_slug: string;
  tool_name: string;
  summary: string;
  status: 'running' | 'completed' | 'failed' | 'pending_approval' | string;
  approval_id?: string | null;
}

export interface BotActivityEvent {
  type: 'bot_activity';
  rev?: number;
  space_id: SpaceId;
  thread_id?: string | null;
  bot_id?: string | null;
  action: string;
  summary: string;
  attention_dot?: AttentionDot;
}

export type SystemEvent =
  | {
      type: 'approval_created';
      rev?: number;
      approval: ApprovalSummary;
      attention_dot?: AttentionDot;
    }
  | {
      type: 'approval_decided';
      rev?: number;
      approval: ApprovalSummary;
      attention_dot?: AttentionDot;
    }
  | {
      type: 'conversation_updated';
      rev?: number;
      conversation: ConversationSummary;
      attention_dot?: AttentionDot;
    }
  | BotReplyDeltaEvent
  | BotThinkingDeltaEvent
  | BotToolStepEvent
  | BotActivityEvent
  | CollabActivityEvent
  | {
      type: 'removed';
      rev?: number;
      org_id: string;
      space_id?: string | null;
      resource_kind: string;
      resource_id: string;
    }
  | {
      type: 'resync_required';
      rev?: number;
      requested_since: number;
      oldest_available_rev: number;
      current_rev: number;
    }
  | {
      type: 'update_available';
      rev?: number;
      version: string;
    }
  | {
      type: 'heartbeat';
      rev?: number;
      timestamp: string;
    };

export interface ReleaseArtifact {
  os: string;
  arch: string;
  url: string;
  sha256: string;
  signature_b64: string;
  size_bytes: number;
}

export interface SignedReleaseManifest {
  version: string;
  channel: string;
  min_compatible_version: string;
  published_at: string;
  seq?: number;
  expires_at?: string | null;
  key_id?: string | null;
  notes_md: string;
  artifacts: ReleaseArtifact[];
}

export interface UpdateCheckResponse {
  current_version: string;
  latest_version?: string | null;
  update_available: boolean;
  notes_md: string;
  channel: string;
  published_at?: string | null;
}

export interface UpdateJobSummary {
  id: UpdateJobId;
  from_version: string;
  to_version: string;
  mode: UpdateMode;
  status: UpdateJobStatus;
  backup_ref?: string | null;
  error_message?: string | null;
  started_by?: UserId | null;
  started_at: string;
  finished_at?: string | null;
}

export interface TriggerUpdateRequest {
  target_version?: string | null;
  mode?: UpdateMode | null;
}

/* ==========================================================================
   Knowledge Base & Files (v0.2.0)
   ========================================================================== */

export interface FolderSummary {
  id: FolderId;
  org_id: OrgId;
  space_id: SpaceId;
  parent_id?: FolderId | null;
  name: string;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CreateFolderRequest {
  space_id: SpaceId;
  parent_id?: FolderId | null;
  name: string;
}

export interface UpdateFolderRequest {
  name?: string | null;
  parent_id?: FolderId | null;
}

export interface DocumentSummary {
  id: DocumentId;
  org_id: OrgId;
  space_id: SpaceId;
  folder_id?: FolderId | null;
  title: string;
  kind: DocumentKind;
  mime_type: string;
  size_bytes: number;
  excerpt: string;
  version: number;
  created_by?: UserId | null;
  updated_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface DocumentDetail {
  id: DocumentId;
  org_id: OrgId;
  space_id: SpaceId;
  folder_id?: FolderId | null;
  title: string;
  kind: DocumentKind;
  mime_type: string;
  size_bytes: number;
  blob_key?: string | null;
  content_md: string;
  version: number;
  created_by?: UserId | null;
  updated_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CreateDocumentRequest {
  space_id: SpaceId;
  folder_id?: FolderId | null;
  title: string;
  content_md?: string | null;
}

export interface UpdateDocumentRequest {
  title?: string | null;
  folder_id?: FolderId | null;
  content_md?: string | null;
}

export interface KbSearchHit {
  document: DocumentSummary;
  snippet: string;
  rank: number;
}

export interface DocumentCitation {
  document_id: DocumentId;
  title: string;
  space_id: SpaceId;
  excerpt: string;
}

/* ==========================================================================
   Structured Multi-Dimensional Tables (v0.3.0)
   ========================================================================== */

export type FieldType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'date'
  | 'select'
  | 'multi_select'
  | 'url'
  | 'email';

export type TableViewKind = 'grid' | 'kanban' | 'calendar' | 'gallery';

export interface TableViewConfig {
  id: string;
  name: string;
  kind: TableViewKind;
  group_by_field?: string | null;
  date_field?: string | null;
  cover_field?: string | null;
  sort_field?: string | null;
  sort_dir?: string | null;
  filter_field?: string | null;
  filter_value?: string | null;
}

export interface TableSummary {
  id: TableId;
  org_id: OrgId;
  space_id: SpaceId;
  slug: string;
  name: string;
  description: string;
  icon: string;
  record_count: number;
  field_count: number;
  views?: TableViewConfig[];
  views_json?: unknown;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface TableFieldView {
  id: FieldId;
  table_id: TableId;
  org_id: OrgId;
  space_id: SpaceId;
  key: string;
  name: string;
  field_type: FieldType;
  required: boolean;
  options_json: Record<string, unknown>;
  position: number;
  width_px: number;
  created_at: string;
}

export interface TableDetail {
  table: TableSummary;
  fields: TableFieldView[];
}

export interface CreateFieldRequest {
  name: string;
  key?: string | null;
  field_type: FieldType;
  required?: boolean | null;
  options_json?: Record<string, unknown> | null;
  position?: number | null;
  width_px?: number | null;
}

export interface UpdateFieldRequest {
  name?: string | null;
  field_type?: FieldType | null;
  required?: boolean | null;
  options_json?: Record<string, unknown> | null;
  position?: number | null;
  width_px?: number | null;
}

export interface CreateTableRequest {
  space_id: SpaceId;
  name: string;
  description?: string | null;
  icon?: string | null;
  fields?: CreateFieldRequest[] | null;
  views?: TableViewConfig[];
}

export interface UpdateTableRequest {
  name?: string | null;
  description?: string | null;
  icon?: string | null;
  views?: TableViewConfig[];
}

export interface TableRecordView {
  id: RecordId;
  table_id: TableId;
  space_id: SpaceId;
  data: Record<string, unknown>;
  body_markdown?: string;
  created_by?: UserId | null;
  updated_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CreateRecordRequest {
  data: Record<string, unknown>;
  body_markdown?: string;
}

export interface UpdateRecordRequest {
  data: Record<string, unknown>;
  body_markdown?: string;
}

export interface RecordMarkdownProjection {
  record_id: RecordId;
  filename: string;
  source_uri: string;
  markdown: string;
}

export interface TableObsidianExportResponse {
  table_id: TableId;
  table_slug: string;
  table_name: string;
  files: RecordMarkdownProjection[];
}

export interface QueryRecordsParams {
  q?: string | null;
  filter_field?: string | null;
  filter_value?: string | null;
  sort_field?: string | null;
  sort_dir?: 'asc' | 'desc' | null;
  limit?: number | null;
  offset?: number | null;
}

export interface QueryRecordsResponse {
  records: TableRecordView[];
  total: number;
}

export interface BulkImportRecordsRequest {
  records: Record<string, unknown>[];
}

export interface BulkImportRecordsResponse {
  inserted: number;
}

/* ==========================================================================
   Extensions: Agent Tool Registry & Unified Global Search (v0.4.0)
   ========================================================================== */

export type ToolRiskLevel = 'read_only' | 'write_requires_approval';

export interface ToolDescriptor {
  name: string;
  module_id: string;
  description: string;
  risk_level: ToolRiskLevel;
  parameters_schema: unknown;
}

export interface ToolExecutionOutput {
  tool_name: string;
  ok: boolean;
  summary: string;
  result_json: unknown;
}

export interface GlobalSearchHit {
  uri: string;
  module_id: string;
  kind: string;
  id: string;
  space_id: SpaceId;
  title: string;
  snippet: string;
}

export interface GlobalSearchResponse {
  query: string;
  hits: GlobalSearchHit[];
}

/* ==========================================================================
   Core Plugins (v0.5.0)
   ========================================================================== */

export interface PluginSummary {
  id: string; // 'core.chat' | 'core.kb' | 'core.tables'
  module_id: string; // 'chat' | 'kb' | 'tables'
  name: string;
  description: string;
  category: string; // 'core'
  default_enabled: boolean;
  org_enabled: boolean;
  space_override: boolean | null;
  enabled: boolean;
  updated_at?: string | null;
}

export interface PluginListResponse {
  space_id?: string | null;
  plugins: PluginSummary[];
}

export interface UpdatePluginStateRequest {
  plugin_id: string;
  space_id?: string | null;
  enabled?: boolean | null; // null clears space override to inherit org
}

/* ==========================================================================
   Enterprise OIDC SSO, Sessions, Scoped API Tokens & Share Links (T15)
   ========================================================================== */

export interface PublicOidcProvider {
  id: OidcProviderId;
  slug: string;
  display_name: string;
}

export interface OidcStartRequest {
  redirect_uri: string;
}

export interface OidcStartResponse {
  authorization_url: string;
  state: string;
}

export interface OidcCallbackRequest {
  code: string;
  state: string;
}

export interface OidcProviderSummary {
  id: OidcProviderId;
  org_id: OrgId;
  slug: string;
  display_name: string;
  issuer_url: string;
  client_id: string;
  has_client_secret: boolean;
  scopes: string;
  auto_provision: boolean;
  enabled: boolean;
  allow_private?: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateOidcProviderRequest {
  slug: string;
  display_name: string;
  issuer_url: string;
  client_id: string;
  client_secret?: string | null;
  scopes?: string | null;
  auto_provision?: boolean | null;
  enabled?: boolean | null;
  allow_private?: boolean | null;
}

export interface SessionSummary {
  id: SessionId;
  user_agent?: string | null;
  ip_addr?: string | null;
  is_current: boolean;
  expires_at: string;
  created_at: string;
}

export type ApiTokenScope = 'read' | 'write';

export interface ApiTokenSummary {
  id: ApiTokenId;
  org_id: OrgId;
  user_id: UserId;
  name: string;
  token_prefix: string;
  scopes: string[];
  expires_at: string;
  last_used_at?: string | null;
  revoked_at?: string | null;
  created_at: string;
}

export interface CreateApiTokenRequest {
  name: string;
  scopes?: ApiTokenScope[];
  expires_in_days?: number | null;
}

export interface CreateApiTokenResponse {
  token: string;
  summary: ApiTokenSummary;
}

export type ShareResourceKind = 'kb_document' | 'table';

export interface ShareLinkSummary {
  id: ShareLinkId;
  org_id: OrgId;
  space_id: SpaceId;
  resource_kind: ShareResourceKind;
  resource_id: string;
  token_prefix: string;
  title: string;
  has_passcode: boolean;
  expires_at?: string | null;
  revoked_at?: string | null;
  access_count: number;
  created_by: UserId;
  created_at: string;
}

export interface CreateShareLinkRequest {
  space_id: SpaceId;
  resource_kind: ShareResourceKind;
  resource_id: string;
  title?: string | null;
  passcode?: string | null;
  expires_in_hours?: number | null;
}

export interface CreateShareLinkResponse {
  share_token: string;
  share_path: string;
  summary: ShareLinkSummary;
}

export interface PublicShareAccessRequest {
  passcode?: string | null;
}

export interface PublicSharedDocument {
  id: string;
  title: string;
  content: string;
  updated_at: string;
}

export interface PublicSharedTable {
  id: string;
  name: string;
  description: string;
  fields: TableFieldView[];
  records: TableRecordView[];
}

export type PublicShareContent =
  | {
      resource_kind: 'kb_document';
      title: string;
      document: PublicSharedDocument;
      expires_at: string | null;
    }
  | {
      resource_kind: 'table';
      title: string;
      table: PublicSharedTable;
      expires_at: string | null;
    };

/* ==========================================================================
   Extensions Center: MCP Connectors, Space SKILL.md & Wire v2 Plugins (T19)
   ========================================================================== */

export type McpTransport = 'http' | 'stdio';

export interface McpDiscoveredTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  read_only?: boolean;
}

export interface McpToolStats {
  call_count?: number;
  error_count?: number;
  avg_latency_ms?: number;
  last_latency_ms?: number;
  last_error?: string | null;
  last_called_at?: string | null;
}

export interface McpServerSummary {
  id: string;
  org_id: OrgId;
  space_id: SpaceId | null;
  name: string;
  transport: McpTransport;
  endpoint_url: string | null;
  command: string | null;
  args: string[];
  has_headers_secret: boolean;
  enabled: boolean;
  allow_private: boolean;
  consecutive_failures: number;
  circuit_open_until: string | null;
  last_error: string | null;
  last_healthy_at: string | null;
  discovered_tools: McpDiscoveredTool[];
  disabled_tools?: string[];
  tool_stats?: Record<string, McpToolStats>;
  created_at: string;
  updated_at: string;
}

export interface CreateMcpServerRequest {
  space_id?: SpaceId | null;
  name: string;
  transport: McpTransport;
  endpoint_url?: string | null;
  command?: string | null;
  args?: string[];
  headers_json?: Record<string, string> | null;
  enabled?: boolean;
  allow_private?: boolean;
  disabled_tools?: string[] | null;
}

export interface UpdateMcpServerRequest {
  name?: string;
  endpoint_url?: string | null;
  command?: string | null;
  args?: string[];
  headers_json?: Record<string, string> | null;
  enabled?: boolean;
  allow_private?: boolean;
  reset_circuit?: boolean;
  disabled_tools?: string[] | null;
}

export interface McpSyncResponse {
  server: McpServerSummary;
  tools_synced: number;
  ok?: boolean;
  error?: string | null;
}

export interface WirePluginInfo {
  plugin_id: string;
  version: string;
  tools: string[];
  connected_at: string;
  capabilities?: string[];
  healthy?: boolean;
  last_heartbeat_at?: string | null;
}

export type SkillFindingSeverity = 'critical' | 'high' | 'medium';

export interface SkillSecurityFinding {
  rule_id: string;
  severity: SkillFindingSeverity;
  category: string;
  line: number;
  snippet: string;
  description: string;
  remediation: string;
}

export interface SkillScanReport {
  safe: boolean;
  findings?: SkillSecurityFinding[];
}

export interface SkillSummary {
  id: string;
  org_id: OrgId;
  space_id: SpaceId;
  slug: string;
  name: string;
  description: string;
  content_md: string;
  triggers: string[];
  enabled: boolean;
  scan_status: string;
  created_by: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CreateSkillRequest {
  space_id: SpaceId;
  slug: string;
  name: string;
  description?: string;
  content_md: string;
  triggers?: string[];
  enabled?: boolean;
}

export interface UpdateSkillRequest {
  name?: string;
  description?: string;
  content_md?: string;
  triggers?: string[];
  enabled?: boolean;
}

/* ==========================================================================
   Calendar & Scheduling (T29)
   ========================================================================== */

export type CalendarId = string;
export type CalendarEventId = string;
export type CalendarEventStatus = 'confirmed' | 'tentative' | 'cancelled';

export interface CalendarSummary {
  id: CalendarId;
  org_id: OrgId;
  space_id: SpaceId;
  name: string;
  description: string;
  color: string;
  timezone: string;
  is_default: boolean;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CreateCalendarRequest {
  space_id: SpaceId;
  name: string;
  description?: string | null;
  color?: string | null;
  timezone?: string | null;
}

export interface UpdateCalendarRequest {
  name?: string | null;
  description?: string | null;
  color?: string | null;
  timezone?: string | null;
}

export interface CalendarEventSummary {
  id: CalendarEventId;
  calendar_id: CalendarId;
  org_id: OrgId;
  space_id: SpaceId;
  title: string;
  description: string;
  location: string;
  starts_at: string;
  ends_at: string;
  all_day: boolean;
  timezone: string;
  rrule?: string | null;
  status: CalendarEventStatus;
  attendees: string[];
  linked_uris: string[];
  external_uid?: string | null;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CalendarEventOccurrence {
  event_id: CalendarEventId;
  calendar_id: CalendarId;
  space_id: SpaceId;
  title: string;
  location: string;
  starts_at: string;
  ends_at: string;
  all_day: boolean;
  status: CalendarEventStatus;
  is_recurring: boolean;
  rrule?: string | null;
}

export interface CreateCalendarEventRequest {
  calendar_id: CalendarId;
  title: string;
  description?: string | null;
  location?: string | null;
  starts_at: string;
  ends_at: string;
  all_day?: boolean | null;
  timezone?: string | null;
  rrule?: string | null;
  status?: CalendarEventStatus | null;
  attendees?: string[] | null;
  linked_uris?: string[] | null;
}

export interface UpdateCalendarEventRequest {
  title?: string | null;
  description?: string | null;
  location?: string | null;
  starts_at?: string | null;
  ends_at?: string | null;
  all_day?: boolean | null;
  timezone?: string | null;
  rrule?: string | null;
  status?: CalendarEventStatus | null;
  attendees?: string[] | null;
  linked_uris?: string[] | null;
}

export interface CalendarConflict {
  event_a: CalendarEventOccurrence;
  event_b: CalendarEventOccurrence;
  overlap_start: string;
  overlap_end: string;
}

export interface FreeBusyResponse {
  space_id: SpaceId;
  range_start: string;
  range_end: string;
  occurrences: CalendarEventOccurrence[];
  conflicts: CalendarConflict[];
}

export interface ImportIcsRequest {
  calendar_id: CalendarId;
  ics_content: string;
}

export interface ImportIcsResponse {
  imported_count: number;
  updated_count: number;
  events: CalendarEventSummary[];
}

/* ==========================================================================
   Meetings & Action Items (T29)
   ========================================================================== */

export type MeetingId = string;
export type MeetingActionItemId = string;
export type MeetingStatus =
  | 'scheduled'
  | 'in_progress'
  | 'completed'
  | 'cancelled';
export type MeetingActionStatus =
  | 'open'
  | 'in_progress'
  | 'done'
  | 'cancelled';
export type MeetingActionPriority = 'low' | 'medium' | 'high';

export interface MeetingActionItemSummary {
  id: MeetingActionItemId;
  meeting_id: MeetingId;
  org_id: OrgId;
  space_id: SpaceId;
  title: string;
  assignee_name?: string | null;
  due_at?: string | null;
  priority: MeetingActionPriority;
  status: MeetingActionStatus;
  linked_uri?: string | null;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface MeetingSummary {
  id: MeetingId;
  org_id: OrgId;
  space_id: SpaceId;
  title: string;
  status: MeetingStatus;
  started_at?: string | null;
  ended_at?: string | null;
  location: string;
  participants: string[];
  summary_md: string;
  has_audio_blob: boolean;
  audio_filename?: string | null;
  audio_mime_type?: string | null;
  audio_size_bytes: number;
  linked_uris: string[];
  action_item_count: number;
  open_action_count: number;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface MeetingDetail {
  meeting: MeetingSummary;
  transcript_md: string;
  notes_md: string;
  action_items: MeetingActionItemSummary[];
}

export interface CreateMeetingRequest {
  space_id: SpaceId;
  title: string;
  status?: MeetingStatus | null;
  started_at?: string | null;
  ended_at?: string | null;
  location?: string | null;
  participants?: string[] | null;
  summary_md?: string | null;
  transcript_md?: string | null;
  notes_md?: string | null;
  linked_uris?: string[] | null;
}

export interface UpdateMeetingRequest {
  title?: string | null;
  status?: MeetingStatus | null;
  started_at?: string | null;
  ended_at?: string | null;
  location?: string | null;
  participants?: string[] | null;
  summary_md?: string | null;
  transcript_md?: string | null;
  notes_md?: string | null;
  linked_uris?: string[] | null;
}

export interface CreateMeetingActionItemRequest {
  title: string;
  assignee_name?: string | null;
  due_at?: string | null;
  priority?: MeetingActionPriority | null;
  linked_uri?: string | null;
}

export interface UpdateMeetingActionItemRequest {
  title?: string | null;
  assignee_name?: string | null;
  due_at?: string | null;
  priority?: MeetingActionPriority | null;
  status?: MeetingActionStatus | null;
  linked_uri?: string | null;
}

/* ==========================================================================
   Projects, Milestones & Tasks (T31)
   ========================================================================== */

export type ProjectId = string;
export type MilestoneId = string;
export type TaskId = string;

export type ProjectStatus = 'active' | 'archived';
export type MilestoneStatus = 'open' | 'completed';
export type TaskStatus =
  | 'backlog'
  | 'todo'
  | 'in_progress'
  | 'in_review'
  | 'done'
  | 'cancelled';
export type TaskPriority = 'low' | 'medium' | 'high' | 'urgent';

export interface ProjectSummary {
  id: ProjectId;
  org_id: OrgId;
  space_id: SpaceId;
  key: string;
  name: string;
  description: string;
  status: ProjectStatus;
  lead_name?: string | null;
  color: string;
  milestone_count: number;
  task_count: number;
  done_task_count: number;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CreateProjectRequest {
  space_id: SpaceId;
  key?: string | null;
  name: string;
  description?: string | null;
  lead_name?: string | null;
  color?: string | null;
}

export interface UpdateProjectRequest {
  name?: string | null;
  description?: string | null;
  status?: ProjectStatus | null;
  lead_name?: string | null;
  color?: string | null;
}

export interface MilestoneSummary {
  id: MilestoneId;
  project_id: ProjectId;
  org_id: OrgId;
  space_id: SpaceId;
  title: string;
  description: string;
  status: MilestoneStatus;
  due_at?: string | null;
  task_count: number;
  done_task_count: number;
  position: number;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CreateMilestoneRequest {
  title: string;
  description?: string | null;
  due_at?: string | null;
  position?: number | null;
}

export interface UpdateMilestoneRequest {
  title?: string | null;
  description?: string | null;
  status?: MilestoneStatus | null;
  due_at?: string | null;
  position?: number | null;
}

export interface TaskSummary {
  id: TaskId;
  project_id: ProjectId;
  milestone_id?: MilestoneId | null;
  org_id: OrgId;
  space_id: SpaceId;
  sequence_no: number;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  assignee_name?: string | null;
  due_at?: string | null;
  labels: string[];
  linked_uris: string[];
  position: number;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface CreateTaskRequest {
  milestone_id?: MilestoneId | null;
  title: string;
  description?: string | null;
  status?: TaskStatus | null;
  priority?: TaskPriority | null;
  assignee_name?: string | null;
  due_at?: string | null;
  labels?: string[] | null;
  linked_uris?: string[] | null;
  position?: number | null;
}

export interface UpdateTaskRequest {
  milestone_id?: MilestoneId | null;
  title?: string | null;
  description?: string | null;
  status?: TaskStatus | null;
  priority?: TaskPriority | null;
  assignee_name?: string | null;
  due_at?: string | null;
  labels?: string[] | null;
  linked_uris?: string[] | null;
  position?: number | null;
}

export interface TransitionTaskRequest {
  status: TaskStatus;
  note?: string | null;
}

export interface BatchTransitionTasksRequest {
  task_ids: TaskId[];
  status: TaskStatus;
  note?: string | null;
}

export interface BatchTransitionTasksResponse {
  updated_count: number;
  tasks: TaskSummary[];
}

export interface ProjectDetail {
  project: ProjectSummary;
  milestones: MilestoneSummary[];
  tasks: TaskSummary[];
}

/* ==========================================================================
   Collaboration Annotations, Mentions & Presence (T33)
   ========================================================================== */

export type CollabThreadId = string;
export type CollabCommentId = string;
export type CollabThreadStatus = 'open' | 'resolved';

export interface CollabActivityEvent {
  type: 'collab_activity';
  rev?: number;
  org_id: OrgId;
  space_id: SpaceId;
  target_uri: string;
  thread_id: CollabThreadId;
  action: string;
  actor_name: string;
  mentions?: string[];
  attention_dot?: AttentionDot;
}

export interface CollabAnchor {
  quote?: string | null;
  section_path?: string | null;
  page_no?: number | null;
  start_offset?: number | null;
  end_offset?: number | null;
  bbox_json?: unknown;
}

export interface CollabCommentView {
  id: CollabCommentId;
  thread_id: CollabThreadId;
  org_id: OrgId;
  space_id: SpaceId;
  author_user_id: UserId;
  author_name: string;
  body: string;
  mentions: string[];
  created_at: string;
  updated_at: string;
}

export interface CollabThreadSummary {
  id: CollabThreadId;
  org_id: OrgId;
  space_id: SpaceId;
  target_uri: string;
  status: CollabThreadStatus;
  anchor: CollabAnchor;
  created_by: UserId;
  created_by_name: string;
  resolved_by?: UserId | null;
  resolved_at?: string | null;
  comment_count: number;
  comments: CollabCommentView[];
  created_at: string;
  updated_at: string;
}

export interface CreateCollabThreadRequest {
  space_id: SpaceId;
  target_uri: string;
  anchor?: CollabAnchor | null;
  body: string;
}

export interface CreateCollabCommentRequest {
  body: string;
}

export interface UpdateCollabThreadStatusRequest {
  status: CollabThreadStatus;
}

export interface CollabPresenceHeartbeatRequest {
  space_id: SpaceId;
  target_uri: string;
  cursor_label?: string | null;
}

export interface CollabPresenceMember {
  user_id: UserId;
  display_name: string;
  target_uri: string;
  cursor_label?: string | null;
  last_seen_at: string;
}

/* ==========================================================================
   Asynchronous Document Refinery & Provenance Chunks (T33)
   ========================================================================== */

export type RefineryDocumentId = string;
export type RefineryChunkId = string;
export type RefineryJobStatus = 'queued' | 'processing' | 'ready' | 'failed';
export type RefineryParserKind = 'builtin' | 'wire_external';

export interface ChunkBbox {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RefineryDocumentSummary {
  id: RefineryDocumentId;
  org_id: OrgId;
  space_id: SpaceId;
  source_uri: string;
  title: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  content_sha256: string;
  parser_kind: RefineryParserKind;
  status: RefineryJobStatus;
  job_id?: string | null;
  chunk_count: number;
  page_count: number;
  error_message?: string | null;
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface RefineryChunkView {
  id: RefineryChunkId;
  refinery_doc_id: RefineryDocumentId;
  org_id: OrgId;
  space_id: SpaceId;
  source_uri: string;
  chunk_index: number;
  heading_path: string[];
  page_no: number;
  start_offset: number;
  end_offset: number;
  bbox?: ChunkBbox | null;
  content: string;
  token_estimate: number;
  created_at: string;
}

export interface RefineryDocumentDetail {
  document: RefineryDocumentSummary;
  chunks: RefineryChunkView[];
}

export interface SubmitRefineryTextRequest {
  space_id: SpaceId;
  source_uri: string;
  title: string;
  filename?: string | null;
  mime_type?: string | null;
  content: string;
  parser_kind?: RefineryParserKind | null;
}

export interface RefinerySearchHit {
  chunk: RefineryChunkView;
  document_title: string;
  snippet: string;
  rank: number;
}

/* ==========================================================================
   MemoryHub: Pluggable Space Memory & Provenance (ADR-0002 Step 3 & ADR-0006 P1)
   ========================================================================== */

export type MemoryKind =
  | 'fact'
  | 'preference'
  | 'decision'
  | 'procedure'
  | 'episode';

export type MemoryTier = 'hot_index' | 'cold_note';

export type MemoryAuthorKind =
  | 'user'
  | 'agent_hitl'
  | 'dream'
  | 'import'
  | 'system';

export type MemoryDriverKind = 'builtin.space' | 'mcp';

export interface MemoryEntryView {
  id: string;
  org_id: OrgId;
  space_id: SpaceId;
  provider_id: string;
  strategy_skill_slug: string;
  kind: MemoryKind;
  tier?: MemoryTier;
  topic_path?: string;
  summary_line?: string;
  content_fingerprint?: string;
  author_kind?: MemoryAuthorKind;
  token_estimate?: number;
  redaction_count?: number;
  version_rev?: number;
  content: string;
  source_uri: string;
  source_label: string;
  tags: string[];
  created_by?: UserId | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryIngestRequest {
  kind?: MemoryKind;
  content: string;
  source_uri: string;
  source_label?: string | null;
  tags?: string[];
  strategy_skill_slug?: string | null;
  tier?: MemoryTier;
  topic_path?: string | null;
  summary_line?: string | null;
  author_kind?: MemoryAuthorKind;
}

export interface MemoryRecallRequest {
  query: string;
  limit?: number;
  kind?: MemoryKind;
  include_external_mcp?: boolean;
}

export interface MemoryRecallHit {
  entry: MemoryEntryView;
  score: number;
  matched_via: string;
}

export interface MemoryRecallResponse {
  hits: MemoryRecallHit[];
  active_driver: MemoryDriverKind;
  external_fallback_notice?: string | null;
}

export interface MemoryUpdateRequest {
  content?: string;
  kind?: MemoryKind;
  tags?: string[];
  source_label?: string;
  tier?: MemoryTier;
  topic_path?: string;
  summary_line?: string;
  expected_rev?: number;
}

export interface MemoryVersionView {
  id: string;
  entry_id: string;
  version_rev: number;
  content: string;
  summary_line: string;
  tier: MemoryTier;
  topic_path: string;
  author_kind: MemoryAuthorKind;
  actor_user_id?: UserId | null;
  change_reason: string;
  created_at: string;
}

export interface RestoreMemoryVersionRequest {
  version_rev: number;
}

export interface MemoryConflictBody {
  error: string;
  expected_rev: number;
  current_rev: number;
  latest: MemoryEntryView;
}

export type UpdateSpaceMemoryResult =
  | { ok: true; entry: MemoryEntryView }
  | { ok: false; conflict: MemoryConflictBody };

export interface MemoryForgetResponse {
  forgotten: boolean;
  entry_id: string;
  provider_id: string;
}

export interface MemoryProviderConfigView {
  space_id: SpaceId;
  active_driver: MemoryDriverKind;
  mcp_server_id?: string | null;
  strategy_skill_slug: string;
  memory_rev?: number;
  hot_token_cap?: number;
  index_token_cap?: number;
  updated_at?: string | null;
}

export interface UpdateMemoryProviderConfigRequest {
  active_driver: MemoryDriverKind;
  mcp_server_id?: string | null;
  strategy_skill_slug?: string | null;
  hot_token_cap?: number | null;
  index_token_cap?: number | null;
}

/* ==========================================================================
   Channels (`core.channels`) — 1-to-1 with crates/fdbase-proto/src/dto/channels.rs
   & crates/fdbase-mod-channels/src/protocol.rs
   ========================================================================== */

export type ChannelBindingId = string;
export type ChannelCardId = string;

export type ChannelProviderKind =
  | 'feishu'
  | 'wecom'
  | 'email'
  | 'webhook'
  | 'custom';

export type ChannelCardStatus = 'sent' | 'approved' | 'rejected' | 'expired';

export type ApprovalActionKind = 'approve' | 'reject' | 'comment';

export interface ChannelBindingSummary {
  id: ChannelBindingId;
  org_id: OrgId;
  space_id: SpaceId;
  provider_kind: ChannelProviderKind;
  display_name: string;
  external_chat_id: string;
  conversation_id: ConversationId | null;
  enabled: boolean;
  has_signing_secret: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateChannelBindingRequest {
  space_id: SpaceId;
  provider_kind: ChannelProviderKind;
  display_name: string;
  external_chat_id: string;
  conversation_id?: ConversationId | null;
  signing_secret?: string | null;
}

export interface ChannelImCardSummary {
  id: ChannelCardId;
  binding_id: ChannelBindingId;
  space_id: SpaceId;
  approval_id: ApprovalId;
  callback_token: string;
  title: string;
  summary: string;
  status: ChannelCardStatus;
  expires_at: string;
  created_at: string;
  resolved_at: string | null;
}

export interface SendChannelImCardRequest {
  binding_id: ChannelBindingId;
  approval_id: ApprovalId;
  title: string;
  summary: string;
  ttl_secs?: number | null;
}

export interface ChannelImCardCallbackRequest {
  callback_token: string;
  decision: ApprovalDecision;
  timestamp: number;
  nonce: string;
  signature: string;
  actor_external_id: string;
  note?: string | null;
}

export interface ChannelImCardCallbackResponse {
  card: ChannelImCardSummary;
  approval_id: ApprovalId;
  decision: ApprovalDecision;
  verified: boolean;
}

export interface DispatchApprovalNotificationRequest {
  channel_id: ChannelBindingId;
  approval_id: ApprovalId;
  title?: string | null;
  summary?: string | null;
  ttl_secs?: number | null;
}

export interface OutboundApprovalCard {
  card_id: ChannelCardId;
  channel_id: ChannelBindingId;
  space_id: SpaceId;
  approval_id: ApprovalId;
  provider_kind: ChannelProviderKind;
  external_chat_id: string;
  title: string;
  summary: string;
  rendered_markdown: string;
  action_token: string;
  available_actions: ApprovalActionKind[];
  expires_at: string;
  signed_timestamp: number;
  callback_signature: string;
}

export interface ApprovalCallbackAction {
  action: ApprovalActionKind;
  approval_id: ApprovalId;
  actor_external_id: string;
  channel_id: ChannelBindingId;
  callback_token: string;
  comment?: string | null;
}

export interface ApprovalCallbackRequest {
  action: ApprovalCallbackAction;
  timestamp: number;
  nonce: string;
  signature: string;
}

export interface ApprovalCallbackResponse {
  card: ChannelImCardSummary;
  action: ApprovalCallbackAction;
  verified: boolean;
  approval_bridged: boolean;
  approval_status?: ApprovalStatus | null;
  bridge_error?: string | null;
}

/* ==========================================================================
   60s Onboarding: Preset Bot Templates & Batch Local Provider Import (P2-1)
   ========================================================================== */

export interface PresetBotTriggerTemplate {
  name: string;
  kind: string;
  cron_expr: string;
  prompt_template: string;
  enabled: boolean;
  require_hitl: boolean;
}

export interface PresetBotPermissionBinding {
  plugin_id: string;
  plugin_driver: string;
  allowed_capabilities: string[];
  required_role: string;
  hitl_required: boolean;
}

export interface PresetBotTemplate {
  template_id: string;
  slug: string;
  name: string;
  description: string;
  avatar_emoji: string;
  system_prompt: string;
  harness_engine: string;
  permission_matrix: PresetBotPermissionBinding[];
  default_trigger: PresetBotTriggerTemplate;
}

export interface SetupTemplatesResponse {
  templates: PresetBotTemplate[];
}

export interface BootstrapSetupTemplatesRequest {
  space_id: SpaceId;
  template_ids?: string[];
  model?: string | null;
}

export interface BootstrappedPresetBot {
  template_id: string;
  bot: Record<string, unknown>;
  trigger: Record<string, unknown>;
  bindings_applied: number;
}

export interface BootstrapSetupTemplatesResponse {
  space_id: SpaceId;
  created: BootstrappedPresetBot[];
}

export interface DetectedLocalProviderInput {
  source_tool: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  default_model: string;
  models?: string[] | null;
  api_key?: string | null;
  is_default?: boolean | null;
}

export interface ImportLocalProvidersRequest {
  providers: DetectedLocalProviderInput[];
  skip_duplicates?: boolean;
}

export interface ImportedProviderResult {
  source_tool: string;
  name: string;
  kind: ProviderKind;
  status: string;
  api_key_hint?: string | null;
  provider?: ProviderSummary | null;
  reason?: string | null;
}

export interface ImportLocalProvidersResponse {
  imported_count: number;
  skipped_count: number;
  failed_count: number;
  results: ImportedProviderResult[];
}

/* ==========================================================================
   Auto-Incremental Updater & Encrypted Backup/Restore/Sync (P2-2)
   ========================================================================== */

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'staged'
  | 'applying'
  | 'health_probing'
  | 'completed'
  | 'rolled_back'
  | 'failed';

export interface UpdateProgressSnapshot {
  phase: UpdatePhase;
  current_version: string;
  target_version?: string | null;
  downloaded_bytes: number;
  total_bytes?: number | null;
  progress_percent: number;
  staged_path?: string | null;
  backup_path?: string | null;
  rollback_performed: boolean;
  last_error?: string | null;
  updated_at: string;
}

export interface VerifyManifestRequest {
  manifest_raw_b64: string;
  detached_signature_b64: string;
  public_key_override?: string | null;
  require_expires_at?: boolean;
}

export interface VerifyManifestResponse {
  verified: boolean;
  manifest: SignedReleaseManifest;
  evaluation: unknown;
}

export interface ApplyUpdateRequest {
  target_version: string;
  artifact_url: string;
  expected_sha256: string;
  signature_b64: string;
  public_key_override?: string | null;
  target_binary_path: string;
  healthz_url?: string | null;
  health_timeout_secs?: number | null;
  mode?: UpdateMode | null;
}

export interface ApplyUpdateOutcome {
  phase: UpdatePhase;
  target_version: string;
  backup_path: string;
  rollback_performed: boolean;
  message: string;
}

export interface ApplyUpdateResponse {
  outcome: ApplyUpdateOutcome;
  job?: UpdateJobSummary | null;
}

export interface BackupBlobEntry {
  key: string;
  size_bytes: number;
  sha256: string;
}

export interface EncryptedBackupManifest {
  format_version: number;
  created_at: string;
  source_instance: string;
  fdbase_version: string;
  pg_dump_included: boolean;
  pg_dump_size_bytes: number;
  pg_dump_sha256?: string | null;
  blob_count: number;
  total_blob_bytes: number;
  blobs: BackupBlobEntry[];
  manifest_digest_sha256: string;
}

export interface CreateEncryptedBackupRequest {
  passphrase: string;
  source_instance?: string | null;
  filename?: string | null;
  include_pg_dump?: boolean;
  include_blobs?: boolean;
}

export interface CreateEncryptedBackupResponse {
  backup_filename: string;
  backup_path: string;
  archive_size_bytes: number;
  archive_sha256: string;
  manifest: EncryptedBackupManifest;
}

export type BackupRestoreMode = 'verify_only' | 'restore';

export interface VerifyOrRestoreBackupRequest {
  passphrase: string;
  backup_filename?: string | null;
  archive_b64?: string | null;
  mode: BackupRestoreMode;
  restore_subdir?: string | null;
}

export interface RestoreBackupReceipt {
  manifest: EncryptedBackupManifest;
  restored_blobs: number;
  pg_dump_restored_path?: string | null;
}

export interface VerifyOrRestoreBackupResponse {
  verified: boolean;
  mode: BackupRestoreMode;
  manifest: EncryptedBackupManifest;
  restore_receipt?: RestoreBackupReceipt | null;
}

export interface SyncBackupToRemoteRequest {
  backup_filename: string;
  remote_url: string;
  remote_bearer_token: string;
}

export interface RemoteSyncReceipt {
  remote_url: string;
  status_code: number;
  archive_size_bytes: number;
  archive_sha256: string;
  synced_at: string;
}

export * from './gitkb';
export * from './workflows';
export * from './ontology';
export * from './devstudio';
export type {
  PluginCapabilitySlot,
  PluginDriver,
  PluginGrade,
  UiSlot,
  UnifiedExtensionCatalogResponse,
  UnifiedExtensionEntry,
} from '../plugins/types';
