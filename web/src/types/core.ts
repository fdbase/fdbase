import type { BrandConfig } from "../lib/brand.ts";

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
  crash_reporting_enabled?: boolean;
  telemetry_enabled?: boolean;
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
