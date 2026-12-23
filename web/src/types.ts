import type { BrandConfig } from "./lib/brand";

export interface HarnessStatus {
  engine: string;
  binary: string;
  available: boolean;
  version?: string;
  error?: string;
}

export type UpdateChannel = "stable" | "beta" | "lts";

export type DeployMode =
  | "docker"
  | "1panel"
  | "casaos"
  | "kubernetes"
  | "helm"
  | "systemd"
  | "oem"
  | "binary";

export type MigrationRisk = "safe" | "backup_recommended" | "breaking";

export type UpdateUrgency = "none" | "routine" | "recommended" | "immediate";

export interface SystemInfo {
  name: string;
  version: string;
  commit?: string;
  build_time?: string;
  image_variant?: "full" | "slim" | "native" | string;
  deploy_mode?: DeployMode | string;
  offline_mode?: boolean;
  boot_id?: string;
  update_check_enabled?: boolean;
  update_channel?: UpdateChannel | string;
  external_db_backup?: boolean;
  control_base: string;
  storage_backend: string;
  data_dir: string;
  database_configured: boolean;
  harness: HarnessStatus;
  modules: string[];
}

export type OrgMode = "opc" | "enterprise";
export type UserRole = "owner" | "admin" | "fde" | "member";

export interface AuthUser {
  id: string;
  org_id: string;
  username: string;
  display_name: string;
  email?: string | null;
  role: UserRole;
  locale: string;
  timezone: string;
  status: string;
  must_change_password?: boolean;
  has_password?: boolean;
}

export interface AuthOrg {
  id: string;
  name: string;
  mode: OrgMode;
  base_currency: string;
  default_locale: string;
  default_timezone: string;
}

export interface AuthMeResponse {
  user: AuthUser;
  org: AuthOrg;
}

export interface CapabilitiesResponse {
  server_version?: string;
  api_version?: string;
  min_desktop_version?: string;
  hard_block_below?: string;
  desktop_update_feed_url?: string;
  ws_protocol_version?: number;
  setup_required?: boolean;
  setup_token_required?: boolean;
  password_login_enabled?: boolean;
  oidc_enabled?: boolean;
  auth_disabled?: boolean;
  features?: string[];
}

export interface ChangePasswordRequest {
  current_password: string;
  new_password: string;
  revoke_other_sessions?: boolean;
  revoke_tokens_and_nodes?: boolean;
}

export interface ChangePasswordResponse {
  ok: boolean;
  revoked_sessions?: number;
}

export interface AdminResetPasswordRequest {
  new_password?: string;
  require_change?: boolean;
}

export interface AdminResetPasswordResponse {
  ok?: boolean;
  user_id?: string;
  user?: AuthUser;
  must_change_password?: boolean;
  temporary_password?: string;
  revoked_sessions?: number;
  revoked_nodes?: number;
}

export interface UpdateMeRequest {
  display_name?: string;
  locale?: string;
  timezone?: string;
}

export interface UpdateMeResponse {
  user: AuthUser;
  org?: AuthOrg;
}

export interface AuthSessionItem {
  id: string;
  ip_addr?: string;
  user_agent?: string;
  client_kind?: "desktop" | "browser" | "mobile" | string;
  client_label?: string;
  is_current?: boolean;
  current?: boolean;
  last_seen_at?: string;
  created_at?: string;
  expires_at?: string;
}

export interface PairCodeResponse {
  code: string;
  expires_at: string;
  pair_uri: string;
}

export interface UpdateOrganizationRequest {
  name?: string;
  mode?: OrgMode;
  base_currency?: string;
  default_locale?: string;
  default_timezone?: string;
}

export interface UpdateOrganizationResponse {
  org: AuthOrg;
}

export interface SetupStatusResponse {
  initialized: boolean;
  default_locale?: string;
  base_currency?: string;
  mode?: OrgMode;
  setup_token_required?: boolean;
  requires_bootstrap_token?: boolean;
  brand?: Partial<BrandConfig> & Record<string, unknown>;
}

export interface SetupBootstrapProviderInput {
  preset_slug: string;
  name: string;
  protocol: GatewayProtocol;
  auth_mode?: GatewayAuthMode;
  pricing_currency?: string;
  base_url: string;
  api_key: string;
  extra_headers?: Record<string, string>;
  is_local?: boolean;
  compat_flags?: Record<string, unknown>;
  request_options?: Record<string, unknown>;
  default_model: string;
}

export interface SetupBootstrapRequest {
  org_name: string;
  mode: OrgMode;
  base_currency: string;
  default_locale: string;
  default_timezone: string;
  username: string;
  display_name: string;
  password: string;
  setup_token?: string;
  provider?: SetupBootstrapProviderInput;
}

export interface SetupBootstrapResponse {
  initialized?: boolean;
  user?: AuthUser;
  org?: AuthOrg;
}

export type GatewayProtocol =
  | "openai"
  | "openai_responses"
  | "anthropic"
  | "gemini"
  | "bedrock"
  | "vertex";

export type GatewayAuthMode = "api_key" | "none" | "oauth2" | "aws_sigv4" | "vertex_sa";

export type GatewayHealthStatus = "unknown" | "healthy" | "degraded" | "unhealthy";

export type RoutingStrategy = "priority" | "failover" | "latency" | "cost" | "round_robin";

export type CatalogIconTone = "mono" | "color" | "";
export type CatalogIconFrame = "none" | "light" | "dark" | "";
export type CatalogGroup = "domestic" | "global" | "gateway" | "local" | string;
export type CatalogTier = "curated" | "more" | string;

export interface CatalogEntry {
  slug: string;
  name: string;
  name_zh?: string;
  region?: string;
  group?: CatalogGroup;
  tier?: CatalogTier;
  protocol: GatewayProtocol;
  base_url: string;
  pricing_currency: string;
  gateway_rewrite_profile?: string;
  is_local: boolean;
  icon?: string;
  icon_path?: string;
  icon_tone?: CatalogIconTone;
  icon_frame?: CatalogIconFrame;
  sample_models: string[];
  key_prefix_hints?: string[];
  note?: string;
  note_zh?: string;
  aliases?: string[];
}

export interface CatalogResponse {
  items: CatalogEntry[];
  total: number;
  curated_count: number;
}

export interface PasteParseResult {
  format: "api_key" | "key_pool" | "curl" | "env" | "json" | "yaml" | string;
  provider_slug?: string;
  provider_name?: string;
  protocol?: GatewayProtocol | string;
  base_url?: string;
  model?: string;
  pricing_currency?: string;
  has_api_key: boolean;
  api_key_masked?: string;
  api_keys_masked?: string[];
  key_count: number;
  header_names?: string[];
  headers_masked?: Record<string, string>;
  warnings?: string[];
}

export interface DiscoveredModel {
  id: string;
  name?: string;
  owned_by?: string;
  context_window?: number;
  max_output_tokens?: number;
  capabilities?: {
    tools?: boolean;
    vision?: boolean;
    reasoning?: boolean;
    embedding?: boolean;
    [key: string]: unknown;
  };
  pricing?: Record<string, unknown>;
}

export interface DiscoverDraftRequest {
  preset_slug?: string;
  protocol: GatewayProtocol;
  base_url: string;
  api_key?: string;
  auth_mode?: GatewayAuthMode;
  is_local?: boolean;
  extra_headers?: Record<string, string>;
}

export interface DiscoverModelsResult {
  ok: boolean;
  provider_id?: string;
  protocol: GatewayProtocol | string;
  target_url: string;
  latency_ms: number;
  models: DiscoveredModel[];
}

export interface ProbeDraftRequest {
  protocol: GatewayProtocol;
  base_url: string;
  api_key?: string;
  auth_mode?: GatewayAuthMode;
  model: string;
  is_local?: boolean;
  extra_headers?: Record<string, string>;
}

export interface ProbeModelResult {
  ok: boolean;
  provider_id?: string;
  protocol: GatewayProtocol | string;
  model: string;
  target_url: string;
  status_code: number;
  latency_ms: number;
  health_status: GatewayHealthStatus | string;
  error_code?: string;
  message: string;
  detail?: string;
}

export interface FallbackTarget {
  provider_id?: string;
  provider_slug?: string;
  model: string;
  weight?: number;
  on_errors?: string[];
}

export interface RunnerCapabilities {
  engine: string;
  display_name: string;
  protocol: string;
  billing_mode: "byok_api" | "byos_subscription" | "local_free" | string;
  supports_streaming: boolean;
  supports_steer: boolean;
  supports_fork: boolean;
  supports_hitl: boolean;
  supports_local_only: boolean;
  locality: "server_process" | "server_container" | "desktop_local" | "remote_node" | string;
  tools?: string[];
}

export interface LocalModelServer {
  engine: "ollama" | "lmstudio" | "vllm" | "mlx" | string;
  base_url?: string;
  probe_url?: string;
  protocol?: GatewayProtocol | string;
  status: "online" | "offline" | string;
  latency_ms?: number;
  models: string[];
}

export interface RuntimeInfo {
  engine: string;
  display_name: string;
  protocol: string;
  billing_mode: "byok_api" | "byos_subscription" | "local_free" | string;
  locality: "server_process" | "server_container" | "desktop_local" | "remote_node" | string;
  node_slug?: string;
  node_name?: string;
  available: boolean;
  auth_ready: boolean;
  version?: string;
  binary?: string;
  error?: string;
  allowed_in_space: boolean;
  blocked_reason?: string;
  capabilities: RunnerCapabilities;
  local_models?: LocalModelServer[];
}

export interface RuntimesResponse {
  space_id?: string;
  model_policy: "any" | "local_only" | string;
  items: RuntimeInfo[];
  local_models: LocalModelServer[];
}

export interface ComputeNodeEnrollRequest {
  slug: string;
  name?: string;
  scope?: "personal" | "org";
  owner_user_id?: string;
  kind?: ComputeNodeKind;
  runtime_driver?: string;
  transport?: "reverse_ws" | "netmesh_http" | "heartbeat_only" | string;
  max_slots?: number;
  labels?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
}

export interface ComputeNodeEnrollResponse {
  node: ComputeNodeItem;
  node_token: string;
  ws_path: string;
}

export interface GatewayPreset {
  slug: string;
  name: string;
  name_zh?: string;
  region?: string;
  group?: CatalogGroup;
  tier?: CatalogTier;
  protocol: GatewayProtocol;
  base_url: string;
  pricing_currency: string;
  gateway_rewrite_profile?: string;
  is_local: boolean;
  icon?: string;
  icon_path?: string;
  icon_tone?: CatalogIconTone;
  icon_frame?: CatalogIconFrame;
  sample_models: string[];
  note?: string;
  note_zh?: string;
}

export interface ModelProvider {
  id: string;
  org_id?: string;
  slug: string;
  name: string;
  provider_preset?: string;
  protocol: GatewayProtocol;
  auth_mode?: GatewayAuthMode;
  pricing_currency: string;
  base_url: string;
  api_key_masked?: string;
  has_api_key?: boolean;
  key_count?: number;
  extra_header_keys?: string[];
  extra_headers_masked?: Record<string, string>;
  is_local: boolean;
  gateway_rewrite_profile?: string;
  capabilities?: Record<string, unknown>;
  compat_flags?: Record<string, unknown>;
  request_options?: Record<string, unknown>;
  discovered_models?: DiscoveredModel[];
  health_status?: GatewayHealthStatus | string;
  last_probe_at?: string | null;
  last_probe_latency_ms?: number | null;
  last_probe_error?: string;
  revision?: number;
  enabled: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface CreateProviderRequest {
  slug: string;
  name: string;
  provider_preset?: string;
  protocol: GatewayProtocol;
  auth_mode?: GatewayAuthMode;
  pricing_currency: string;
  base_url: string;
  api_key?: string;
  extra_headers?: Record<string, string>;
  is_local?: boolean;
  gateway_rewrite_profile?: string;
  capabilities?: Record<string, unknown>;
  compat_flags?: Record<string, unknown>;
  request_options?: Record<string, unknown>;
  discovered_models?: DiscoveredModel[];
  enabled?: boolean;
}

export interface UpdateProviderRequest {
  name?: string;
  protocol?: GatewayProtocol;
  auth_mode?: GatewayAuthMode;
  pricing_currency?: string;
  base_url?: string;
  api_key?: string;
  extra_headers?: Record<string, string>;
  clear_extra_headers?: boolean;
  remove_extra_header_keys?: string[];
  is_local?: boolean;
  gateway_rewrite_profile?: string;
  capabilities?: Record<string, unknown>;
  compat_flags?: Record<string, unknown>;
  request_options?: Record<string, unknown>;
  discovered_models?: DiscoveredModel[];
  expected_revision?: number;
  revision?: number;
  enabled?: boolean;
}

export interface ModelAlias {
  id?: string;
  alias: string;
  provider_id: string;
  provider_slug?: string;
  provider_name?: string;
  upstream_model: string;
  fallback_provider_id?: string | null;
  fallback_model?: string | null;
  fallback_chain?: FallbackTarget[];
  routing_strategy?: RoutingStrategy | string;
  rate_limit_rpm?: number | null;
  rate_limit_tpm?: number | null;
  daily_budget_micros?: number | null;
  pricing_currency?: string;
  pricing_overrides?: Record<string, unknown>;
  model_capabilities?: Record<string, unknown>;
  embedding_dim?: number | null;
  input_price_per_1m_cents?: number;
  output_price_per_1m_cents?: number;
  cached_input_price_per_1m_cents?: number;
  updated_at?: string;
}

export interface UpsertAliasRequest {
  alias: string;
  provider_id: string;
  upstream_model: string;
  fallback_provider_id?: string;
  fallback_model?: string;
  fallback_chain?: FallbackTarget[];
  routing_strategy?: RoutingStrategy;
  rate_limit_rpm?: number | null;
  rate_limit_tpm?: number | null;
  daily_budget_micros?: number | null;
  pricing_currency?: string;
  pricing_overrides?: Record<string, unknown>;
  model_capabilities?: Record<string, unknown>;
  embedding_dim?: number | null;
}

export interface UsageModelBreakdown {
  model: string;
  original_currency?: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  total_tokens?: number;
  cost_cents?: number;
  estimated_cost_cents?: number;
  cache_saved_cents?: number;
  currency?: string;
}

export interface UsageSummaryResponse {
  days?: number;
  base_currency?: string;
  currency?: string;
  total_requests?: number;
  requests?: number;
  total_prompt_tokens?: number;
  total_completion_tokens?: number;
  total_cached_tokens?: number;
  total_tokens?: number;
  total_cost_cents?: number;
  estimated_cost_cents?: number;
  cache_saved_cents?: number;
  by_model?: UsageModelBreakdown[];
  models?: UsageModelBreakdown[];
}

export type SpaceKind = "personal" | "department" | "enterprise" | "project";

export interface SpaceSummary {
  id: string;
  slug: string;
  name: string;
  kind: SpaceKind;
  description: string;
  mount_path: string;
  model_policy?: "any" | "local_only" | string;
  allow_cross_ref?: boolean;
  created_at?: string;
}

export interface UpdateSpaceRequest {
  name?: string;
  description?: string;
  model_policy?: "any" | "local_only" | string;
  allow_cross_ref?: boolean;
}

export interface FileEntry {
  name: string;
  rel_path: string;
  is_dir: boolean;
  size_bytes: number;
  mime_type: string;
  updated_at: string;
}

export interface FileContent {
  rel_path: string;
  name: string;
  size_bytes: number;
  mime_type: string;
  content: string;
  updated_at: string;
}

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

// --- M3: Space VFS Chunked Uploads, Sheet Preview & KB Search ---

export interface UploadInitRequest {
  path: string;
  size_bytes: number;
  mime_type?: string;
}

export interface UploadInitResponse {
  upload_id: string;
  part_size: number;
}

export interface UploadCompleteResponse {
  file?: FileEntry;
  rel_path?: string;
  name?: string;
  size_bytes?: number;
}

export interface SheetPreviewResponse {
  sheets: string[];
  active_sheet: string;
  headers: string[];
  rows: Array<Array<string | number | boolean | null>>;
  total_rows: number;
  offset?: number;
  limit?: number;
}

export interface SearchHit {
  id?: string;
  chunk_id?: string;
  source_provider?: string;
  source_uri: string;
  source_kind?: string;
  source_rev?: string;
  rel_path?: string;
  path?: string;
  title?: string;
  snippet?: string;
  content?: string;
  score: number;
  anchor_meta?: Record<string, unknown>;
}

export interface KBSearchResponse {
  items: SearchHit[];
}

// --- M3: Multi-Dimensional Tables (Base) ---

export type TableFieldType =
  | "text"
  | "number"
  | "currency"
  | "percent"
  | "single_select"
  | "select"
  | "multi_select"
  | "checkbox"
  | "date"
  | "datetime"
  | "email"
  | "url"
  | "user"
  | "attachment"
  | "formula"
  | "ai"
  | "link"
  | "lookup"
  | "relation"
  | "rollup"
  | "auto_number"
  | string;

export interface TableSummary {
  id: string;
  org_id?: string;
  space_id?: string;
  slug: string;
  name: string;
  description?: string;
  primary_field_id?: string | null;
  approval_lock_fields?: string[];
  created_at?: string;
  updated_at?: string;
}

export interface TableField {
  id: string;
  table_id?: string;
  field_key: string;
  name: string;
  type: TableFieldType;
  ai_block_preset?: string | null;
  options?: Record<string, unknown>;
  position?: number;
  indexed?: boolean;
  sensitive?: boolean;
}

export type TableViewKind = "grid" | "kanban" | "calendar" | "form";

export interface TableView {
  id: string;
  table_id?: string;
  name: string;
  kind: TableViewKind;
  config?: Record<string, unknown>;
  position?: number;
}

export interface TableDetailResponse {
  table: TableSummary;
  fields: TableField[];
  views: TableView[];
}

export interface CellSource {
  // Canonical Go tables.CellSource schema fields (accepted by Huma strict validation)
  uri?: string;
  file_id?: string;
  page?: number;
  bbox?: number[];
  confidence?: number;
  anchor?: string;
  // Extended/display compatibility aliases
  rel_path?: string;
  path?: string;
  source_uri?: string;
  title?: string;
  total_pages?: number;
  sheet?: string;
  row?: number;
  snippet?: string;
  excerpt?: string;
  flag?: string;
  anomaly?: boolean;
  reason?: string;
}

export interface TableRecord {
  id: string;
  table_id?: string;
  space_id?: string;
  auto_number: number;
  data: Record<string, unknown>;
  computed?: Record<string, unknown>;
  cell_sources?: Record<string, CellSource>;
  recalc_status?: "idle" | "calculating";
  data_version: number;
  locked?: boolean;
  updated_by_type?: string;
  created_at?: string;
  updated_at?: string;
}

export interface TableQueryRequest {
  limit?: number;
  offset?: number;
  filter?: Record<string, unknown>;
  sort?: Array<{ field: string; dir: "asc" | "desc" }>;
}

export interface TableQueryResponse {
  items: TableRecord[];
  total: number;
  fields?: TableField[];
}

export interface BatchOperation {
  record_id?: string;
  expected_data_version?: number;
  data: Record<string, unknown>;
  cell_sources?: Record<string, CellSource>;
}

export interface BatchCellException {
  row_index?: number;
  record_id?: string;
  field_key: string;
  field_name?: string;
  code: string;
  severity: "error" | "warning" | string;
  message: string;
  value?: unknown;
  confidence?: number;
}

export interface BatchProposalSummary {
  total_rows: number;
  insert_count: number;
  update_count: number;
  exception_rows: number;
  exception_cells: number;
}

export interface BatchDiffCell {
  field_key: string;
  before?: unknown;
  after?: unknown;
  confidence?: number;
  anomaly?: boolean;
  reason?: string;
  source?: CellSource;
}

export interface BatchDiffItem {
  row_index?: number;
  record_id?: string;
  auto_number?: number;
  data_version?: number;
  action?: "insert" | "create" | "update" | "upsert";
  row_label?: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  before_data?: Record<string, unknown>;
  after_data?: Record<string, unknown>;
  preview_computed?: Record<string, unknown>;
  data?: Record<string, unknown>;
  cells?: BatchDiffCell[];
  cell_sources?: Record<string, CellSource>;
  exceptions?: BatchCellException[];
  has_exception?: boolean;
  anomaly?: boolean;
  exception_reason?: string;
}

export interface BatchProposeResponse {
  batch_id: string;
  proposal_id?: string;
  table_id?: string;
  rows?: BatchDiffItem[];
  items?: BatchDiffItem[];
  diffs?: BatchDiffItem[];
  changes?: BatchDiffItem[];
  total_changes?: number;
  exception_count?: number;
  summary?: string | BatchProposalSummary;
  summary_text?: string;
  created_at?: string;
}

export interface BatchCommitResponse {
  batch_id: string;
  applied?: number;
  created?: number;
  updated?: number;
}

export interface BatchUndoResponse {
  batch_id?: string;
  undo_batch_id?: string;
  deleted?: number;
  undone?: number;
  restored?: number;
  revisions_created?: number;
}

// --- M3: HITL Approvals & Impact Metrics ---

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "cancelled";
export type ApprovalKind =
  | "tool_l3"
  | "workflow_gate"
  | "extract_import"
  | "dev_work_publish"
  | "git_write"
  | string;

export interface ApprovalItem {
  id: string;
  org_id?: string;
  space_id?: string;
  space_slug?: string;
  conversation_id?: string | null;
  run_id?: string | null;
  kind: ApprovalKind;
  status: ApprovalStatus;
  title?: string;
  risk_level?: "low" | "medium" | "high" | "critical";
  context_summary: Record<string, unknown>;
  payload?: Record<string, unknown>;
  requested_by?: string | null;
  decided_by?: string | null;
  decision_note?: string;
  decided_at?: string | null;
  expires_at?: string | null;
  created_at: string;
  updated_at?: string;
}

export interface ImpactSummaryResponse {
  docs_processed: number;
  exceptions_blocked: number;
  approvals_decided: number;
  pending_approvals?: number;
  estimated_hours_saved: number;
  days?: number;
}

// --- M3: Sample Kits ---

export interface SampleKitInfo {
  kit?: string;
  slug?: string;
  id?: string;
  name: string;
  name_zh?: string;
  description?: string;
  description_zh?: string;
  tables_count?: number;
  files_count?: number;
  approvals_count?: number;
}

export interface SampleInstallResponse {
  installed: boolean;
  tables_created: number;
  files_created: number;
  approvals_created: number;
}

// --- M4: Boss Dual Ledger, Ops Support Bundle & GDPR DSAR ---

export interface DualLedgerSpaceCost {
  space_id?: string;
  space_slug?: string;
  space_name?: string;
  name?: string;
  cost_cents: number;
  total_tokens?: number;
  requests?: number;
}

export interface DualLedgerModelCost {
  model: string;
  provider?: string;
  cost_cents: number;
  total_tokens?: number;
  requests?: number;
  cached_tokens?: number;
}

export interface DualLedgerCostLedger {
  total_cost_cents: number;
  total_tokens: number;
  cache_saved_cents: number;
  local_ratio: number;
  by_space: DualLedgerSpaceCost[];
  by_model: DualLedgerModelCost[];
  security_events: number;
}

export interface DualLedgerImpactLedger {
  documents_processed: number;
  risks_blocked: number;
  approvals_decided: number;
  pending_approvals: number;
  estimated_hours_saved: number;
}

export interface DualLedgerResponse {
  base_currency: string;
  days: number;
  cost_ledger: DualLedgerCostLedger;
  impact_ledger: DualLedgerImpactLedger;
}

export interface DSARExportResponse {
  exported_at?: string;
  user?: Record<string, unknown>;
  spaces?: unknown[];
  conversations?: unknown[];
  messages?: unknown[];
  approvals?: unknown[];
  audit_logs?: unknown[];
  [key: string]: unknown;
}

export interface DSAREraseResponse {
  certificate_id: string;
  erased_at: string;
  counts: Record<string, number>;
}

// --- M4: Automations (Workflows) & Multi-Country Holidays ---

export type WorkflowTriggerType = "schedule" | "table_change" | "file_ingested" | "manual" | string;
export type WorkflowStepType =
  | "notify"
  | "http_webhook"
  | "table_upsert"
  | "approval_gate"
  | "agent_prompt"
  | string;

export interface WorkflowStepConfig {
  agent_profile_id?: string;
  model_alias?: string;
  engine?: string;
  conversation_id?: string;
  timeout_seconds?: number;
  channel_slugs?: string[];
  prompt?: string;
  title?: string;
  body?: string;
  digest_by_user?: boolean;
  [key: string]: unknown;
}

export interface WorkflowStep {
  type: WorkflowStepType;
  name?: string;
  agent_profile_id?: string;
  model_alias?: string;
  engine?: string;
  conversation_id?: string;
  timeout_seconds?: number;
  channel_slugs?: string[];
  config?: WorkflowStepConfig;
}

export interface WorkflowSchedulePreviewRequest {
  cron_expr: string;
  timezone?: string;
  holiday_country?: string;
  workdays_only?: boolean;
  count?: number;
}

export interface WorkflowSchedulePreviewOccurrence {
  run_at: string;
  local_time?: string;
  weekday?: string;
  skipped_holidays?: Array<{ date: string; name?: string; reason?: string }>;
  adjusted?: boolean;
  note?: string;
}

export interface WorkflowSchedulePreviewResponse {
  valid: boolean;
  cron_expr: string;
  timezone: string;
  holiday_country?: string;
  workdays_only?: boolean;
  next_runs: string[];
  occurrences?: WorkflowSchedulePreviewOccurrence[];
  error?: string;
}

export interface WorkflowSchedule {
  id?: string;
  workflow_id?: string;
  cron_expr: string;
  timezone: string;
  holiday_country?: string;
  workdays_only: boolean;
  misfire_policy?: string;
  next_run_at?: string | null;
  enabled?: boolean;
}

export interface WorkflowLatestRun {
  id: string;
  workflow_id?: string;
  space_id?: string;
  status: WorkflowRunStatus;
  depth?: number;
  current_step_index?: number;
  error?: string;
  waiting_approval_id?: string;
  nodes?: WorkflowNodeRun[];
  started_at?: string;
  finished_at?: string | null;
  created_at?: string;
}

export interface WorkflowItem {
  id: string;
  org_id?: string;
  space_id?: string;
  space_slug?: string;
  name: string;
  description?: string;
  run_as_service_principal: boolean;
  trigger_type: WorkflowTriggerType;
  trigger_config?: Record<string, unknown>;
  steps: WorkflowStep[];
  schedule?: WorkflowSchedule | null;
  enabled: boolean;
  version?: number;
  latest_run?: WorkflowLatestRun | null;
  created_at?: string;
  updated_at?: string;
}

export interface CreateWorkflowRequest {
  name: string;
  run_as_service_principal?: boolean;
  trigger_type: WorkflowTriggerType;
  trigger_config?: Record<string, unknown>;
  steps: WorkflowStep[];
  enabled?: boolean;
  schedule?: {
    cron_expr: string;
    timezone: string;
    holiday_country?: string;
    workdays_only: boolean;
    misfire_policy?: string;
  };
}

export type WorkflowRunStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "succeeded"
  | "failed"
  | "deduped"
  | string;

export interface WorkflowNodeRun {
  id?: string;
  run_id?: string;
  step_index: number;
  step_type: string;
  status: string;
  attempt?: number;
  output?: Record<string, unknown>;
  output_json?: Record<string, unknown>;
  error?: string;
  started_at?: string;
  finished_at?: string | null;
  created_at?: string;
}

export interface WorkflowRunItem {
  id: string;
  workflow_id: string;
  space_id?: string;
  status: WorkflowRunStatus;
  depth: number;
  dedupe_key?: string;
  current_step_index: number;
  error?: string;
  trigger_event?: Record<string, unknown>;
  nodes?: WorkflowNodeRun[];
  started_at?: string;
  finished_at?: string | null;
  created_at?: string;
}

export interface HolidayCheckResponse {
  country?: string;
  country_code?: string;
  date?: string;
  is_workday: boolean;
  name: string;
  source: string;
}

// --- M4: Messaging Channels (3 Built-in + Plugin Protocol v1.0) ---

export type ChannelKind = "official_builtin" | "official_plugin" | "external_plugin";
export type ChannelDriver =
  | "feishu_larkws"
  | "wecom_openws"
  | "wecom_app"
  | "email_imap_smtp"
  | "email_oauth2"
  | "plugin";
export type ChannelTransport = "builtin" | "reverse_ws" | "webhook";
export type ChannelRiskLevel = "official_api" | "unofficial_bridge";

export interface ChannelItem {
  id: string;
  org_id?: string;
  kind: ChannelKind;
  driver: ChannelDriver;
  transport: ChannelTransport;
  slug: string;
  name: string;
  plugin_endpoint_url?: string;
  manifest_json?: Record<string, unknown>;
  risk_level: ChannelRiskLevel;
  enabled: boolean;
  risk_ack_at?: string | null;
  has_credentials?: boolean;
  credentials_masked?: string;
  has_webhook_secret?: boolean;
  webhook_secret_masked?: string;
  connected?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface CreateChannelRequest {
  kind: ChannelKind;
  driver: ChannelDriver;
  transport: ChannelTransport;
  slug: string;
  name: string;
  plugin_endpoint_url?: string;
  manifest_json?: Record<string, unknown>;
  credentials?: Record<string, string>;
  webhook_secret?: string;
  risk_level: ChannelRiskLevel;
  risk_ack?: boolean;
  enabled?: boolean;
}

export interface UpdateChannelRequest {
  name?: string;
  plugin_endpoint_url?: string;
  manifest_json?: Record<string, unknown>;
  credentials?: Record<string, string>;
  clear_credentials?: boolean;
  webhook_secret?: string;
  risk_level?: ChannelRiskLevel;
  risk_ack?: boolean;
  enabled?: boolean;
}

export interface ChannelTestResult {
  ok: boolean;
  status: string;
  connected?: boolean;
  latency_ms?: number;
  detail?: string;
  driver?: string;
  transport?: string;
}

// --- M5: Projects & Context Pack IR (mod-projects) ---

export type ProjectVisibility = "space" | "private";
export type ProjectStatus = "active" | "paused" | "archived";
export type ProjectMemberRole = "owner" | "editor" | "viewer";
export type ProjectMemoryKind =
  | "decision"
  | "constraint"
  | "fact"
  | "glossary"
  | "stakeholder"
  | "lesson"
  | "open_question"
  | string;
export type ProjectMemoryStatus = "proposed" | "active" | "superseded" | "rejected" | "archived";
export type ContextAuthority = "human" | "agent" | "inferred" | string;
export type ContextFreshness = "fresh" | "stale" | "unknown" | string;

export interface ProjectItem {
  id: string;
  org_id?: string;
  space_id?: string;
  space_slug?: string;
  slug: string;
  name: string;
  brief_md: string;
  status: ProjectStatus;
  visibility: ProjectVisibility;
  owner_id?: string;
  context_policy?: Record<string, unknown>;
  memory_version: number;
  created_at?: string;
  updated_at?: string;
}

export interface ProjectMember {
  project_id: string;
  user_id: string;
  role: ProjectMemberRole | string;
  display_name?: string;
  username?: string;
  email?: string;
  added_by?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CreateProjectRequest {
  slug?: string;
  name: string;
  brief_md?: string;
  visibility?: ProjectVisibility;
  context_policy?: Record<string, unknown>;
}

export interface UpdateProjectRequest {
  name?: string;
  brief_md?: string;
  status?: ProjectStatus;
  visibility?: ProjectVisibility;
  context_policy?: Record<string, unknown>;
}

export interface ProjectLink {
  id: string;
  project_id?: string;
  target_uri: string;
  relation?: string;
  pinned?: boolean;
  weight?: number;
  note?: string;
  resolved_title?: string;
  created_at?: string;
}

export interface CreateProjectLinkRequest {
  target_uri: string;
  relation?: string;
  pinned?: boolean;
  weight?: number;
  note?: string;
}

export interface UpdateProjectLinkRequest {
  relation?: string;
  pinned?: boolean;
  weight?: number;
  note?: string;
}

export interface ProjectMemory {
  id: string;
  project_id?: string;
  kind: ProjectMemoryKind;
  title: string;
  content_md: string;
  status: ProjectMemoryStatus;
  authority: ContextAuthority;
  confidence?: number;
  source_links: string[];
  supersedes_id?: string | null;
  version: number;
  stale: boolean;
  stale_reason?: string;
  proposed_by?: string | null;
  approved_by?: string | null;
  approved_at?: string | null;
  expires_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface ProposeProjectMemoryRequest {
  kind: ProjectMemoryKind;
  title: string;
  content_md: string;
  authority?: ContextAuthority;
  confidence?: number;
  source_links?: string[];
  supersedes_id?: string;
}

export interface ContextPackItem {
  id?: string;
  kind?: string;
  title?: string;
  content: string;
  citation?: string;
  authority?: ContextAuthority;
  freshness?: ContextFreshness;
  source_rev?: string;
  pinned?: boolean;
  compressed?: boolean;
  tokens?: number;
  truncated?: boolean;
  stale_reason?: string;
}

export interface ContextPackSection {
  name: string;
  key?: string;
  title?: string;
  weight?: number;
  budget_tokens?: number;
  allocated_tokens?: number;
  used_tokens?: number;
  tokens?: number;
  compressed_count?: number;
  dropped_count?: number;
  items: ContextPackItem[];
}

export interface ContextManifest {
  project_id?: string;
  space_id?: string;
  space_slug?: string;
  memory_version?: number;
  query_hash?: string;
  pack_hash?: string;
  budget_tokens: number;
  used_tokens: number;
  l1_tokens?: number;
  source_revisions?: Record<string, string>;
  generated_at?: string;
}

export interface ContextPackResponse {
  manifest: ContextManifest;
  l1_invariants?: string[];
  sections: ContextPackSection[];
  total_tokens?: number;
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

// --- M5: Git Knowledge Source (mod-git-kb) ---

export type GitProvider = "github" | "gitlab" | "gitee" | "generic" | string;

export interface GitRepository {
  id: string;
  org_id?: string;
  space_id?: string;
  slug: string;
  name: string;
  provider: GitProvider;
  remote_url: string;
  default_ref?: string;
  tracked_refs?: string[];
  status?: string;
  last_commit_sha?: string;
  last_synced_commit?: string;
  last_synced_at?: string | null;
  last_error?: string;
  quota_bytes?: number;
  repo_bytes?: number;
  storage_bytes?: number;
  allow_lan?: boolean;
  path_filters?: { include?: string[]; exclude?: string[] };
  created_at?: string;
  updated_at?: string;
}

export interface BindGitRepositoryRequest {
  slug?: string;
  name: string;
  provider: GitProvider;
  remote_url: string;
  default_ref?: string;
  tracked_refs?: string[];
  auth_token?: string;
  auth_secret?: string;
  allow_lan?: boolean;
  path_filters?: { include: string[]; exclude?: string[] };
}

export interface GitSyncRun {
  id?: string;
  repository_id?: string;
  repo_id?: string;
  status?: string;
  ref?: string;
  commit_sha?: string;
  after_sha?: string;
  files_indexed?: number;
  chunks_written?: number;
  files_skipped?: number;
  error?: string;
  stats?: {
    files_indexed?: number;
    chunks_written?: number;
    files_skipped?: number;
    [key: string]: unknown;
  };
  started_at?: string;
  finished_at?: string;
}

export interface GitIssue {
  id: string;
  repository_id?: string;
  repo_id?: string;
  number: number;
  title: string;
  body?: string;
  body_md?: string;
  state: string;
  labels?: string[];
  assignees?: string[];
  author?: string;
  html_url?: string;
  url?: string;
  source_uri?: string;
  updated_at?: string;
  created_at?: string;
}

// --- M5: Meetings Co-Writing Center (mod-meetings) ---

export type MeetingSource = "upload" | "im_import" | "audio_ingest" | "desktop_dual_track" | string;
export type MeetingRetentionPolicy = "keep" | "burn_24h" | "burn_7d";
export type MeetingTranscriptFormat = "srt" | "vtt" | "markdown" | "json" | "plain";
export type MeetingRuleKind = "template" | "recipe";
export type MeetingStatus =
  | "uploaded"
  | "transcribing"
  | "analyzing"
  | "ready"
  | "audio_only"
  | "failed"
  | string;
export type MeetingTemplateKey = "general" | "sales" | "review" | "interview" | "weekly" | string;
export type MeetingAttachmentKind = "document" | "transcript" | "slides" | "notes" | string;
export type MeetingAttachmentParseStatus = "pending" | "ready" | "fallback" | "failed" | string;

export interface MeetingSegment {
  id: string;
  speaker_id?: string;
  speaker_name?: string;
  speaker?: string;
  start_ms: number;
  end_ms: number;
  start_sec?: number;
  end_sec?: number;
  timestamp?: string;
  text: string;
  edited?: boolean;
  bookmarked?: boolean;
  bookmark_note?: string;
}

export interface MeetingSpeakerStat {
  speaker_id: string;
  name: string;
  duration_ms: number;
  ratio: number;
  turns: number;
  word_count?: number;
}

export interface MeetingChapter {
  id: string;
  title: string;
  summary: string;
  start_ms: number;
  end_ms: number;
  timestamp?: string;
}

export interface MeetingKeyword {
  term: string;
  count: number;
  segment_ids: string[];
  timestamps_ms?: number[];
}

export interface MeetingAttachment {
  id: string;
  meeting_id?: string;
  file_id?: string | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  kind: MeetingAttachmentKind;
  parse_status: MeetingAttachmentParseStatus;
  parse_error?: string;
  extracted_text?: string;
  char_count: number;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface MeetingActionItemPushTarget {
  target_kind: "table" | "project" | string;
  target_id: string;
  record_id?: string;
  batch_id?: string;
  link_id?: string;
  pushed_at?: string;
}

export interface MeetingActionItem {
  id?: string;
  title?: string;
  task?: string;
  owner?: string;
  assignee?: string;
  due?: string;
  due_date?: string;
  priority?: "high" | "medium" | "low" | string;
  timestamp?: string;
  start_ms?: number;
  source_uri?: string;
  meeting_id?: string;
  meeting_title?: string;
  confidence?: number;
  status?: string;
  pushed_targets?: MeetingActionItemPushTarget[];
}

export interface MeetingItem {
  id: string;
  org_id?: string;
  space_id?: string;
  space_slug?: string;
  title: string;
  source: MeetingSource;
  status?: MeetingStatus;
  progress_pct?: number;
  stage_message?: string;
  error_message?: string;
  asr_model?: string;
  audio_file_id?: string | null;
  audio_filename?: string;
  audio_mime_type?: string;
  audio_size_bytes?: number;
  audio_url?: string;
  transcript_md_path?: string;
  transcript_md?: string;
  user_notes_md: string;
  enhanced_md: string;
  summary_json?: Record<string, unknown>;
  action_items?: MeetingActionItem[];
  segments?: MeetingSegment[];
  speakers?: MeetingSpeakerStat[];
  chapters?: MeetingChapter[];
  keywords?: MeetingKeyword[];
  attachments?: MeetingAttachment[];
  template_key?: MeetingTemplateKey;
  project_id?: string | null;
  consent_mode?: string;
  consent_ack_at?: string | null;
  retention_policy: MeetingRetentionPolicy;
  purge_raw_at?: string | null;
  raw_purged_at?: string | null;
  duration_sec?: number;
  created_by?: string | null;
  source_uri?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CreateMeetingRequest {
  title: string;
  source: MeetingSource;
  transcript_raw: string;
  format: MeetingTranscriptFormat;
  user_notes_md?: string;
  consent_ack: boolean;
  retention_policy: MeetingRetentionPolicy;
  template_key?: MeetingTemplateKey;
  project_id?: string;
}

export interface TranscribeMeetingAudioRequest {
  title: string;
  file?: File | Blob;
  filename?: string;
  audio_base64?: string;
  mime_type?: string;
  language?: string;
  prompt?: string;
  hotwords?: string[];
  user_notes_md?: string;
  source?: MeetingSource;
  consent_ack: boolean;
  retention_policy?: MeetingRetentionPolicy;
  template_key?: MeetingTemplateKey;
  auto_enhance?: boolean;
  async?: boolean;
}

export interface MeetingASRStatus {
  configured: boolean;
  source: "env" | "gateway" | "unconfigured" | string;
  model?: string;
  provider_name?: string;
  hint?: string;
}

export interface UpdateMeetingRequest {
  title?: string;
  retention_policy?: MeetingRetentionPolicy;
  project_id?: string | null;
  template_key?: MeetingTemplateKey;
}

export interface RetryMeetingTranscribeRequest {
  language?: string;
  prompt?: string;
  hotwords?: string[];
  async?: boolean;
  template_key?: MeetingTemplateKey;
  auto_enhance?: boolean;
}

export interface RenameMeetingSpeakerRequest {
  from: string;
  to: string;
  segment_ids?: string[];
}

export interface UpdateMeetingSegmentRequest {
  text?: string;
  speaker_name?: string;
}

export interface EnhanceMeetingOptions {
  template_key?: MeetingTemplateKey;
  template_id?: string;
  rule_id?: string;
  include_attachments?: boolean;
}

export interface CreateMeetingActionItemRequest {
  title: string;
  owner?: string;
  due_date?: string;
  priority?: "high" | "medium" | "low" | string;
  timestamp?: string;
  start_ms?: number;
}

export interface PushMeetingActionItemRequest {
  target_kind: "table" | "project";
  target_id: string;
}

export interface PushMeetingActionItemResponse {
  meeting: MeetingItem;
  target_kind: "table" | "project";
  target_id: string;
  record_id?: string;
  batch_id?: string;
  link_id?: string;
}

export interface MeetingRule {
  id: string;
  org_id?: string;
  space_id?: string;
  kind: MeetingRuleKind;
  name: string;
  prompt_template: string;
  target_table_id?: string | null;
  auto_extract?: boolean;
  enabled: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface CreateMeetingRuleRequest {
  kind: MeetingRuleKind;
  name: string;
  prompt_template: string;
  target_table_id?: string;
  auto_extract?: boolean;
  enabled?: boolean;
}

// --- M6: Open Extensions Registry ---

export interface ExtensionHealth {
  healthy?: boolean;
  status?: string;
  message?: string;
}

export interface ExtensionConfigSchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  default?: unknown;
  enum?: Array<string | number | boolean>;
  format?: string;
  minimum?: number;
  maximum?: number;
  "x-secret"?: boolean;
  [key: string]: unknown;
}

export interface ExtensionConfigSchema {
  type?: string;
  required?: string[];
  properties?: Record<string, ExtensionConfigSchemaProperty>;
  [key: string]: unknown;
}

export interface ExtensionSummary {
  slug: string;
  id?: string;
  name?: string;
  description?: string;
  version: string;
  tier?: string;
  slots: string[];
  manifest?: {
    name?: string | Record<string, string>;
    description?: string | Record<string, string>;
    profile?: string;
    configSchema?: ExtensionConfigSchema;
    [key: string]: unknown;
  };
  health?: ExtensionHealth | string;
  registered_at?: string;
}

export interface ValidateExtensionManifestResponse {
  valid: boolean;
  slug?: string;
  id?: string;
  name?: string;
  version?: string;
  api_version?: string;
  profile?: string;
  slots?: string[];
  permissions?: string[];
  secret_fields?: string[];
  config_schema?: ExtensionConfigSchema;
  manifest?: Record<string, unknown>;
  errors?: string[];
  warnings?: string[];
}

export interface ExtensionCatalogItem {
  slug: string;
  id?: string;
  name: string;
  name_zh?: string;
  description?: string;
  description_zh?: string;
  version?: string;
  category: "channel" | "module" | "pack" | "skill" | "mcp" | "tool" | string;
  tier?: string;
  profile?: string;
  driver?: string;
  transport?: string;
  risk_level?: string;
  slots?: string[];
  permissions?: string[];
  secret_fields?: string[];
  config_schema?: ExtensionConfigSchema;
  installed?: boolean;
  enabled?: boolean;
  connected?: boolean;
  health?: ExtensionHealth | string;
  manifest?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ExtensionsCatalogResponse {
  items: ExtensionCatalogItem[];
  modules?: ExtensionCatalogItem[];
  channels?: ExtensionCatalogItem[];
  packs?: ExtensionCatalogItem[];
  summary?: {
    modules_count?: number;
    channels_count?: number;
    skills_count?: number;
    mcp_servers_count?: number;
    packs_count?: number;
    [key: string]: unknown;
  };
}

// --- M6: Universal Backlinks & Anchor Comments (mod-collab) ---

export interface BacklinkItem {
  id: string;
  space_id?: string;
  from_uri: string;
  to_uri: string;
  relation: string;
  weight?: number;
  created_at?: string;
}

export interface BacklinksResponse {
  uri?: string;
  inbound: BacklinkItem[];
  outbound: BacklinkItem[];
}

export interface CreateBacklinkRequest {
  from_uri: string;
  to_uri: string;
  relation?: string;
  weight?: number;
}

export interface CommentItem {
  id: string;
  org_id?: string;
  space_id?: string;
  target_uri: string;
  anchor_json?: Record<string, unknown> | null;
  author_id?: string | null;
  author_name?: string;
  body: string;
  mentions: string[];
  resolved_at?: string | null;
  created_at?: string;
}

export interface CreateCommentRequest {
  target_uri: string;
  body: string;
  mentions?: string[];
  anchor_json?: Record<string, unknown>;
}

// --- M6: Multi-Backend Cloud Assets & Conflict Center (mod-cloud-assets) ---

export type AssetStoreProvider =
  | "gdrive"
  | "feishu_drive"
  | "onedrive"
  | "sharepoint"
  | "s3"
  | "webdav";

export type AssetStoreRole = "primary" | "mirror" | "cold";

export type AssetStoreStatus =
  | "pending"
  | "syncing"
  | "ready"
  | "error"
  | "paused"
  | "reauth_required"
  | string;

export interface AssetStoreItem {
  id: string;
  org_id?: string;
  space_id?: string;
  slug: string;
  name: string;
  provider: AssetStoreProvider;
  role: AssetStoreRole;
  root_ref: string;
  auth_mode?: string;
  sync_mode?: string;
  quota_bytes?: number;
  used_bytes?: number;
  status: AssetStoreStatus;
  last_synced_at?: string | null;
  last_error?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CreateAssetStoreRequest {
  slug?: string;
  name: string;
  provider: AssetStoreProvider;
  role: AssetStoreRole;
  root_ref: string;
  auth_mode?: string;
  sync_mode?: string;
  credentials?: Record<string, string>;
  quota_bytes?: number;
}

export interface AssetStoreTestResponse {
  ok: boolean;
  connected?: boolean;
  provider?: string;
  latency_ms?: number;
  message?: string;
  error?: string;
  checked_at?: string;
  details?: Record<string, unknown>;
}

export interface AssetSyncRun {
  id?: string;
  store_id?: string;
  trigger?: string;
  status?: string;
  files_synced?: number;
  conflicts_created?: number;
  stats?: {
    files_synced?: number;
    files_added?: number;
    files_updated?: number;
    conflicts_created?: number;
    [key: string]: unknown;
  };
  error?: string;
  started_at?: string;
  finished_at?: string;
}

export interface AssetConflictItem {
  id: string;
  space_id?: string;
  storage_id?: string;
  store_name?: string;
  rel_path: string;
  name?: string;
  external_id?: string;
  external_rev?: string;
  sync_state: string;
  size_bytes?: number;
  conflict_reason?: string;
  updated_at?: string;
  created_at?: string;
}

// --- M6: Dev Studio, Tone Blocks IR, Skills, MCP, Read-Only ERP, Compute & SQPKG (mod-dev-studio) ---

export type DevAppKind = "view_app" | "static_microapp" | "container" | "first_party" | string;

export interface DevAppRelease {
  version: string;
  status?: string;
  notes?: string;
  published_at?: string;
  created_at?: string;
}

export interface DevAppItem {
  id: string;
  org_id?: string;
  space_id?: string | null;
  slug: string;
  name: string;
  kind: DevAppKind;
  isolation_mode?: string;
  pg_role_name?: string;
  current_version?: string;
  version?: string;
  previous_version?: string | null;
  upstream_url?: string;
  manifest_json?: Record<string, unknown>;
  releases?: DevAppRelease[];
  enabled: boolean;
  status?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CreateDevAppRequest {
  slug: string;
  name: string;
  kind: DevAppKind;
  upstream_url?: string;
  version?: string;
  manifest_json?: Record<string, unknown>;
  enabled?: boolean;
}

export interface PublishDevAppRequest {
  version: string;
  notes?: string;
  manifest_json?: Record<string, unknown>;
}

export interface RollbackDevAppRequest {
  target_version?: string;
}

export interface SkillSecurityFinding {
  rule_id: string;
  severity: "critical" | "high" | "medium" | string;
  category: string;
  line?: number;
  match?: string;
  description: string;
}

export interface SkillFrontmatter {
  name?: string;
  description?: string;
  version?: string;
  triggers?: string[];
  allowed_tools?: string[];
  raw?: Record<string, unknown>;
}

export interface SkillScanReport {
  safe: boolean;
  findings?: SkillSecurityFinding[];
}

export interface SkillScanResponse {
  safe: boolean;
  findings?: SkillSecurityFinding[];
  frontmatter?: SkillFrontmatter;
  body_preview?: string;
}

export interface SkillItem {
  id: string;
  org_id?: string;
  space_id?: string | null;
  slug: string;
  name?: string;
  description?: string;
  version: string;
  source_path?: string;
  content_md?: string;
  scan_report?: SkillScanReport;
  frontmatter?: SkillFrontmatter;
  enabled: boolean;
  scan_safe?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface CreateSkillRequest {
  space_id?: string;
  slug: string;
  name?: string;
  description?: string;
  version?: string;
  source_path?: string;
  content_md: string;
  enabled?: boolean;
}

export type MCPTransport = "streamable_http" | "stdio";
export type MCPExposure = "deferred" | "eager";

export interface MCPServerItem {
  id: string;
  org_id?: string;
  space_id?: string | null;
  slug: string;
  name?: string;
  transport: MCPTransport;
  endpoint_url: string;
  exposure: MCPExposure;
  enabled: boolean;
  status?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CreateMCPServerRequest {
  slug: string;
  name?: string;
  transport: MCPTransport;
  endpoint_url: string;
  exposure: MCPExposure;
  auth_token?: string;
  enabled?: boolean;
}

export type ERPDriver = "postgres" | "mysql";

export interface ERPConnectorItem {
  id: string;
  org_id?: string;
  slug: string;
  name?: string;
  driver: ERPDriver;
  allowed_tables: string[];
  row_limit: number;
  timeout_ms: number;
  enabled: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface CreateERPConnectorRequest {
  slug: string;
  name?: string;
  driver: ERPDriver;
  dsn: string;
  allowed_tables: string[];
  row_limit?: number;
  timeout_ms?: number;
  enabled?: boolean;
}

export interface ERPQueryResponse {
  columns: string[];
  rows: Array<Array<unknown>>;
  row_count: number;
  duration_ms?: number;
  truncated?: boolean;
}

export type ComputeNodeKind =
  | "embedded"
  | "server"
  | "desktop_local"
  | "remote_gpu"
  | "k8s"
  | string;
export type ComputeNodeStatus = "online" | "draining" | "offline" | string;

export interface ComputeNodeItem {
  id: string;
  org_id?: string;
  owner_user_id?: string | null;
  scope?: "personal" | "org" | string;
  transport?: string;
  slug: string;
  name: string;
  kind: ComputeNodeKind;
  runtime_driver: string;
  labels?: Record<string, unknown>;
  capabilities?: Record<string, unknown>;
  max_slots: number;
  active_slots: number;
  endpoint_url?: string;
  status: ComputeNodeStatus;
  lease_expires_at?: string | null;
  last_heartbeat_at?: string | null;
}

export interface SqpkgImportResponse {
  imported?: boolean;
  safe?: boolean;
  package_name?: string;
  version?: string;
  files_checked?: number;
  files_imported?: number;
  tables_imported?: number;
  skills_imported?: number;
  apps_imported?: number;
  binary_files_blocked?: number;
  findings?: SkillSecurityFinding[];
  summary?: string;
}

// --- P2: Dev Studio L2 Online Build, L3 Blue/Green Deploy & Live Logs ---

export interface BuildL2AppRequest {
  version?: string;
  entry_html: string;
  script_js?: string;
  styles_css?: string;
  assets?: Record<string, string>;
  notes?: string;
}

export interface L2BuildResult {
  app_id: string;
  slug: string;
  version: string;
  status?: string;
  entry_url: string;
  sha256: string;
  size_bytes: number;
  builder: "esbuild" | "builtin" | string;
  files: string[];
  built_at?: string;
  warnings?: string[];
  error?: string;
}

export interface DeployL3AppRequest {
  version: string;
  image?: string;
  healthcheck_path?: string;
  notes?: string;
}

export type L3Slot = "blue" | "green" | string;

export interface L3DeployResult {
  app_id: string;
  slug?: string;
  version: string;
  active_version?: string;
  previous_active_version?: string | null;
  slot?: L3Slot;
  status: string;
  healthy?: boolean;
  health_status?: string;
  health_message?: string;
  healthcheck_path?: string;
  image?: string;
  deployed_at?: string;
  error?: string;
}

export interface DeployLogEntry {
  seq: number;
  app_id: string;
  level: "info" | "warn" | "error" | "debug" | string;
  stage?: string;
  message: string;
  timestamp: string;
}

// --- P2: Enterprise OIDC SSO ---

export interface OIDCProviderItem {
  slug: string;
  display_name: string;
  issuer_url?: string;
  client_id?: string;
  has_client_secret?: boolean;
  scopes?: string[];
  auto_provision?: boolean;
  default_role?: UserRole | string;
  enabled: boolean;
  login_url: string;
  created_at?: string;
  updated_at?: string;
}

export interface UpsertOIDCProviderRequest {
  slug: string;
  display_name: string;
  issuer_url: string;
  client_id: string;
  client_secret?: string;
  clear_client_secret?: boolean;
  scopes?: string[];
  auto_provision?: boolean;
  default_role?: UserRole | string;
  enabled: boolean;
}

// --- P2: PG17 Backup, Integrity Verification & Dry-Run Restore ---

export interface BackupCreateRequest {
  label?: string;
  keep_last_n?: number;
  require_full_dump?: boolean;
  external_db_backup?: boolean;
}

export interface BackupRecord {
  id: string;
  label?: string;
  filename?: string;
  format?: string;
  mode?: "pg_dump" | "logical_snapshot" | "external_pitr" | string;
  sha256: string;
  size_bytes: number;
  table_count?: number;
  status?: string;
  created_at: string;
}

export interface BackupVerifyResult {
  id: string;
  valid: boolean;
  sha256_match: boolean;
  sha256?: string;
  size_bytes: number;
  table_count?: number;
  checked_at?: string;
  error?: string;
}

export interface BackupDryRunResult {
  id: string;
  valid: boolean;
  compatible: boolean;
  tables: string[];
  table_count: number;
  pg_version?: string;
  warnings: string[];
  summary?: string;
  checked_at?: string;
  error?: string;
}

// --- P2: Lazy NetMesh (Tailscale / Headscale) ---

export interface NetMeshStatus {
  enabled: boolean;
  status: "disabled" | "connecting" | "connected" | "error" | string;
  backend?: string;
  control_url?: string;
  hostname?: string;
  magic_dns?: string;
  tailscale_ip?: string;
  advertise_port?: number;
  has_auth_key: boolean;
  goroutines_active?: number;
  zero_overhead?: boolean;
  last_error?: string;
  updated_at?: string;
}

export interface ConfigureNetMeshRequest {
  enabled: boolean;
  control_url?: string;
  hostname?: string;
  auth_key?: string;
  advertise_port?: number;
}

// --- OS Global Federated Search & Universal fdb:// Resource Resolver ---

export interface GlobalSearchHit {
  id?: string;
  type: string;
  title: string;
  snippet?: string;
  uri: string;
  space_slug?: string;
  space_name?: string;
  score?: number;
  updated_at?: string;
}

export interface GlobalSearchResponse {
  query: string;
  items: GlobalSearchHit[];
  total?: number;
}

export interface ResolvedResource {
  uri: string;
  found?: boolean;
  kind?: string;
  title?: string;
  snippet?: string;
  space_id?: string;
  space_slug?: string;
  space_name?: string;
  route?: string;
  route_hint?: string;
  backlinks_count?: number;
  inbound_backlinks?: number;
  outbound_backlinks?: number;
  comments_count?: number;
  metadata?: Record<string, unknown>;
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

// --- System Update, Release Control Plane & Offline .fdbpkg ---

export interface SystemSecurityAdvisory {
  id: string;
  cve?: string;
  cvss?: number;
  severity: "info" | "low" | "medium" | "high" | "critical" | string;
  urgency: UpdateUrgency | string;
  affected_range?: string;
  summary_zh?: string;
  summary_en?: string;
  url?: string;
}

export interface SystemReleaseNotes {
  url?: string;
  summary_zh?: string;
  summary_en?: string;
  highlights_zh?: string[];
  highlights_en?: string[];
  breaking_zh?: string[];
  breaking_en?: string[];
}

export interface SystemUpgradeHop {
  from: string;
  to: string;
  migration_risk: MigrationRisk | string;
  mandatory: boolean;
  reason_zh?: string;
  reason_en?: string;
}

export interface SystemUpgradeCommand {
  label: string;
  command: string;
  description?: string;
}

export interface ClusterPeerNode {
  node_id: string;
  peer_url?: string;
  version?: string;
  deploy_mode?: string;
  status: string;
  self: boolean;
  last_seen: string;
}

export interface SystemUpdateStatus {
  current_version: string;
  commit?: string;
  build_time?: string;
  image_variant?: "full" | "slim" | "native" | string;
  boot_id?: string;
  deploy_mode: DeployMode | string;
  offline_mode: boolean;
  update_check_enabled: boolean;
  external_db_backup?: boolean;
  channel: UpdateChannel | string;
  update_available: boolean;
  latest_version?: string;
  current_yanked: boolean;
  yank_reason?: string;
  urgency: UpdateUrgency | string;
  migration_risk?: MigrationRisk | string;
  banner_visible?: boolean;
  snoozed_until?: string | null;
  dismissed?: boolean;
  manifest_seq?: number;
  last_checked_at?: string | null;
  last_success_at?: string | null;
  last_error?: string;
  last_source_url?: string;
  cooldown_remaining_sec?: number;
  updater_socket_ready?: boolean;
  updater_available?: boolean;
  advisories?: SystemSecurityAdvisory[];
  release_notes?: SystemReleaseNotes | null;
  hops?: SystemUpgradeHop[];
  commands?: SystemUpgradeCommand[];
  cluster_nodes?: ClusterPeerNode[];
  ha_peers?: ClusterPeerNode[];
}

export interface SystemBackupReadiness {
  ready: boolean;
  mode?: string;
  reason?: string;
  external_db_backup: boolean;
}

export interface SystemUpgradePlan {
  current_version: string;
  channel: UpdateChannel | string;
  target_version: string;
  update_available: boolean;
  current_yanked: boolean;
  yank_reason?: string;
  overall_risk: MigrationRisk | string;
  backup_required: boolean;
  urgency: UpdateUrgency | string;
  deploy_mode: DeployMode | string;
  image_variant?: string;
  rollout_bucket?: number;
  rollout_deferred?: boolean;
  hops: SystemUpgradeHop[];
  advisories?: SystemSecurityAdvisory[];
  commands?: SystemUpgradeCommand[];
  warnings?: string[];
  backup_readiness?: SystemBackupReadiness;
}

export type SystemUpgradePhase =
  | "preflight"
  | "backup"
  | "extract"
  | "migrate"
  | "switch"
  | "restart"
  | "watchdog"
  | "completed"
  | "rolled_back"
  | "failed"
  | string;

export interface SystemUpgradeEvent {
  id: string;
  job_id: string;
  phase: SystemUpgradePhase;
  status: "running" | "ok" | "warn" | "failed" | "completed" | "rolled_back" | string;
  target_version?: string;
  from_version?: string;
  message: string;
  progress_pct: number;
  timestamp: string;
}

export interface SystemUpgradeApplyRequest {
  target_version: string;
  bundle_path?: string;
  skip_backup?: boolean;
}

export interface SystemUpgradeRollbackRequest {
  reason?: string;
}

export interface SystemUpgradeJobResponse {
  accepted: boolean;
  job_id: string;
  phase: string;
  target_version?: string;
  message?: string;
}

export interface OfflineBundleImportResult {
  ok?: boolean;
  version?: string;
  staging_dir?: string;
  staged_version?: string;
  manifest_seq?: number;
  extracted_files?: Record<string, string>;
  total_bytes?: number;
  manifest?: {
    schema_version?: number;
    seq?: number;
    channels?: Record<string, { latest?: string; recommended?: string }>;
  };
  status?: SystemUpdateStatus;
}
