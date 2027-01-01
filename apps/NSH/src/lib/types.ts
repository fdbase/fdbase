/**
 * Shared domain types for FDBase NSH Desktop.
 * Mirrors backend OpenAPI 3.1 contracts and `fdbase-native` Rust `nshm` bridge.
 */

export type WorkbenchRoute =
  | "home"
  | "workspace"
  | "pages"
  | "tables"
  | "files"
  | "memory"
  | "agent"
  | "bots"
  | "meetings"
  | "approvals"
  | "plugins"
  | "settings";

export type WorkspaceFilterKind = "all" | "page" | "table" | "file";

export interface RouteParams {
  workspaceKind?: WorkspaceFilterKind;
  nodeId?: string;
  pageId?: string;
  tableId?: string;
  fileId?: string;
  conversationId?: string;
  botId?: string;
  threadId?: string;
  openCreateBot?: boolean;
  initialPrompt?: string;
  settingsSection?: SettingsSection;
  anchor?: string;
  highlightId?: string;
  searchQuery?: string;
}

export type ConnectionState = "connected" | "reconnecting" | "offline";

export interface ConnectionStatus {
  state: ConnectionState;
  attempt: number;
  sinceMs: number | null;
  lastError?: string | null;
}

export interface PendingDeepLink {
  rawUri: string;
  enqueuedAt: number;
  generation: number;
}

export type SettingsSection =
  | "ai"
  | "servers"
  | "compute"
  | "trust"
  | "audio"
  | "plugins"
  | "appearance"
  | "diagnostics";

export type BootState = "booting" | "ready" | "onboarding" | "local_failed";

export type AppearanceMode = "system" | "light" | "dark";
export type SidebarMode = "expanded" | "rail" | "hidden";

export type NotificationDot = "none" | "unread" | "failed" | "needs-you";

export type UserAvatarTone =
  | "auto"
  | "ink"
  | "slate"
  | "cobalt"
  | "sage"
  | "amber"
  | "plum";

export interface LocalUserProfileOverride {
  displayName?: string;
  avatarDataUrl?: string | null;
  avatarTone?: UserAvatarTone;
  statusNote?: string;
  updatedAt?: string;
}

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  avatar_url?: string | null;
  avatar_tone?: UserAvatarTone | null;
  status_note?: string | null;
  role?: string;
}

export interface SpaceItem {
  id: string;
  name: string;
  slug?: string;
  icon?: string | null;
  role?: string;
  enabled_plugins?: string[];
}

export interface BootstrapPayload {
  user: UserProfile;
  org?: { id: string; name: string } | null;
  spaces: SpaceItem[];
  default_space_id?: string | null;
  enabled_plugins?: string[];
  server_version?: string;
}

/* ── Server & Local Portable PG17 ─────────────────────────────────────── */

export type LocalServerPhase = "stopped" | "starting" | "running" | "error";

export interface LocalServerStatus {
  phase: LocalServerPhase;
  ready?: boolean;
  url?: string | null;
  baseUrl?: string | null;
  dataDir: string;
  pgBinDir?: string | null;
  bundledAvailable: boolean;
  error?: string | null;
  token?: string | null;
  user?: Record<string, unknown> | null;
  org?: Record<string, unknown> | null;
}

export interface GitFileStatusEntry {
  path: string;
  status: string;
}

export interface GitStatusInfo {
  isGitRepo: boolean;
  repoRoot: string;
  branch?: string | null;
  headSha?: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  staged: (string | GitFileStatusEntry)[];
  unstaged: (string | GitFileStatusEntry)[];
  untracked: string[];
}

export interface GitDiffResult {
  repoRoot: string;
  patch: string;
  stats?: { filesChanged: number; added: number; deleted: number };
  truncated?: boolean;
}

export interface GitCommitInfo {
  sha: string;
  shortSha: string;
  author: string;
  date: string;
  subject: string;
}

export interface DesktopPrefs {
  activeServerId?: string | null;
  activeSpaceId?: string | null;
  appearanceMode?: AppearanceMode | null;
  sidebarCollapsed?: boolean | null;
  activeRoute?: WorkbenchRoute | null;
  lastRepoRoot?: string | null;
  locale?: string | null;
  recentItems?: { id: string; title: string; route: WorkbenchRoute }[];
  typography?: Record<string, unknown> | null;
  extra?: Record<string, unknown>;
}

export interface ServerProfile {
  id: string;
  name: string;
  origin: string;
  isLocal?: boolean;
  pinnedSpkiSha256?: string | null;
  lastConnectedAt?: string | null;
  hasToken?: boolean;
  allowLocalCli?: boolean;
  allowLocalLlm?: boolean;
  allowComputeNode?: boolean;
}

export interface ServerProbeResult {
  reachable: boolean;
  healthy?: boolean;
  origin: string;
  version?: string | null;
  skew?: "compatible" | "soft_update_recommended" | "hard_blocked" | null;
  brandName?: string | null;
  minDesktopVersion?: string | null;
  hardBlockBelow?: string | null;
  oidcProviders?: { slug: string; name: string }[];
  latencyMs?: number | null;
  errorCode?: string | null;
  error?: string | null;
}

export interface ServerCertInspection {
  origin?: string;
  hostname?: string;
  port?: number;
  subject: string;
  issuer: string;
  subjectAltName?: string | null;
  validFrom: string;
  validTo: string;
  notBefore?: string;
  notAfter?: string;
  fingerprint256?: string;
  spkiSha256: string;
  selfSigned: boolean;
  hostnameMatch?: boolean;
}

export type CertInfo = ServerCertInspection;

export interface DiscoveredLanService {
  fullname: string;
  hostname: string;
  port: number;
  addresses: string[];
  url: string;
  properties?: Record<string, string>;
  name?: string;
  host?: string;
  origin?: string;
}

export type LanService = DiscoveredLanService;

export interface ParsedPairDeepLink {
  raw: string;
  origin: string;
  code?: string | null;
  fingerprint?: string | null;
}

export interface ParsedAuthCallbackDeepLink {
  raw: string;
  origin: string;
  code: string;
}

export interface ParsedResourceDeepLink {
  raw: string;
  canonicalUri: string;
  space: string;
  provider: string;
  kind: string;
  id: string;
  anchor?: string | null;
  routePath: string;
}

export type ClassifiedDeepLink =
  | { kind: "pair"; pair: ParsedPairDeepLink }
  | { kind: "auth-callback"; authCallback: ParsedAuthCallbackDeepLink }
  | { kind: "resource"; resource: ParsedResourceDeepLink };

export interface DeepLinkValidationResult {
  valid: boolean;
  kind?: "pair" | "auth-callback" | "resource";
  route?: string;
  parsed?: ClassifiedDeepLink;
  errorCode?: string;
  error?: string;
}

export interface OidcStartResult {
  serverId: string;
  origin: string;
  loginUrl: string;
  loopbackPort: number;
  codeChallenge: string;
}

export interface OidcLoginResult {
  ok: boolean;
  serverId: string;
  errorCode?: string | null;
  rawDetail?: string | null;
}

/* ── Knowledge Base, Pages, Files, Tables, Memory ─────────────────────── */

export type KbNodeKind = "folder" | "page" | "file" | "table";

export type WorkspaceNodeKind =
  | "folder"
  | "page"
  | "table"
  | "file"
  | "meeting"
  | "calendar"
  | (string & {});

export interface WorkspaceNode {
  id: string;
  org_id?: string;
  space_id: string;
  parent_id?: string | null;
  position: number;
  provider_plugin: string;
  node_kind: WorkspaceNodeKind;
  target_uri: string;
  title_cache: string;
  icon?: string | null;
  cover_url?: string | null;
  cover_position?: number;
  is_pinned: boolean;
  archived_at?: string | null;
  created_by?: string | null;
  created_at?: string;
  updated_at: string;
}

export interface CreateWorkspaceNodeRequest {
  parent_id?: string | null;
  position?: number;
  provider_plugin: string;
  node_kind: WorkspaceNodeKind;
  target_uri: string;
  title_cache?: string;
  icon?: string | null;
  cover_url?: string | null;
  cover_position?: number;
}

export interface UpdateWorkspaceNodeRequest {
  parent_id?: string | null;
  position?: number;
  title_cache?: string;
  icon?: string | null;
  cover_url?: string | null;
  cover_position?: number;
  is_pinned?: boolean;
}

export type UpdateWorkspaceNodePayload = UpdateWorkspaceNodeRequest;

export interface ReorderWorkspaceNodeItem {
  id: string;
  parent_id?: string | null;
  position: number;
}

export interface KbNode {
  id: string;
  space_id: string;
  parent_id?: string | null;
  folder_id?: string | null;
  title: string;
  kind: KbNodeKind;
  slug?: string;
  content_markdown?: string;
  excerpt?: string;
  mime_type?: string | null;
  size_bytes?: number | null;
  version?: number;
  pinned?: boolean;
  updated_at: string;
  created_at?: string;
  children?: KbNode[];
}

export type TableViewMode = "grid" | "kanban" | "gallery" | "calendar";

export type TableFieldType =
  | "text"
  | "number"
  | "boolean"
  | "date"
  | "select"
  | "multi_select"
  | "url"
  | "email"
  | "relation";

export interface TableField {
  id?: string;
  key: string;
  name: string;
  type: TableFieldType;
  width?: number;
  options?: string[];
  required?: boolean;
  relation_target?: string | null;
}

export interface TableSavedView {
  id: string;
  name: string;
  viewMode: TableViewMode;
  filterField: string;
  filterValue: string;
  searchQuery?: string;
  sortKey?: string | null;
  sortDirection?: "ascending" | "descending" | null;
}

export interface TableSchema {
  id: string;
  space_id: string;
  name: string;
  slug?: string;
  description?: string | null;
  fields: TableField[];
  default_view?: TableViewMode;
  views?: TableSavedView[];
  record_count?: number;
  field_count?: number;
  updated_at: string;
}

export interface TableRecord {
  id: string;
  table_id: string;
  title?: string;
  cells: Record<string, string | number | boolean | string[] | null>;
  body_markdown?: string;
  updated_at: string;
  created_at?: string;
}

export interface RecordMarkdownProjection {
  record_id: string;
  filename: string;
  source_uri: string;
  markdown: string;
}

export interface TableObsidianExportResponse {
  table_id: string;
  table_slug: string;
  table_name: string;
  files: RecordMarkdownProjection[];
}

export type MemoryKind = "fact" | "preference" | "decision" | "procedure" | "episode";

export type MemoryTier = "hot_index" | "cold_note";

export type MemoryAuthorKind = "user" | "agent_hitl" | "dream" | "import" | "system";

export interface MemoryEntry {
  id: string;
  space_id: string;
  category: MemoryKind;
  kind?: MemoryKind;
  tier?: MemoryTier;
  topic_path?: string;
  summary_line?: string;
  version_rev?: number;
  token_estimate?: number;
  redaction_count?: number;
  provider_id?: string;
  strategy_skill_slug?: string;
  content_fingerprint?: string;
  author_kind?: MemoryAuthorKind;
  content: string;
  pinned?: boolean;
  source?: string | null;
  source_uri?: string | null;
  source_label?: string | null;
  tags?: string[];
  stale?: boolean;
  stale_reason?: string | null;
  updated_at: string;
  created_at?: string;
}

export type MemoryDriverKind = "builtin.space" | "mcp" | "pg17_builtin" | "external_mcp";

export interface MemoryRecallHit {
  entry: MemoryEntry;
  score: number;
  matched_via: string;
}

export interface MemoryRecallResult {
  entries: MemoryEntry[];
  hits: MemoryRecallHit[];
  active_driver?: MemoryDriverKind;
  external_fallback_notice?: string | null;
}

export interface MemoryProviderConfig {
  space_id: string;
  active_driver: MemoryDriverKind;
  mcp_server_id?: string | null;
  strategy_skill_slug: string;
  memory_rev: number;
  hot_token_cap: number;
  index_token_cap: number;
  updated_at?: string | null;
}

export interface UpdateMemoryProviderConfigRequest {
  active_driver: MemoryDriverKind;
  mcp_server_id?: string | null;
  strategy_skill_slug?: string;
  hot_token_cap?: number;
  index_token_cap?: number;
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
  actor_user_id?: string | null;
  change_reason: string;
  created_at: string;
}

export interface MemoryConflictBody {
  error: string;
  expected_rev: number;
  current_rev: number;
  latest: MemoryEntry;
}

export type MemoryDriverConnectionMode = "online" | "offline_degraded";

export interface MemoryDriverStatus {
  driver: MemoryDriverKind;
  healthy: boolean;
  mode?: MemoryDriverConnectionMode;
  degraded?: boolean;
  provider?: "space_memory_hub" | "noop";
  label: string;
  latency_ms?: number | null;
  endpoint?: string | null;
  detail?: string | null;
}

export interface MemoryDriverProbeRequest {
  serverId?: string;
  serverUrl?: string;
  authToken?: string;
  spaceId?: string;
  endpoint?: string;
  pinnedSpkiSha256?: string;
  timeoutMs?: number;
}

export interface MemoryDriverSwitchRequest extends MemoryDriverProbeRequest {
  driver: MemoryDriverKind;
}

export type MemoryWriteMode = "add_only_auto" | "hitl_batch" | "strict_hitl";
export type MemoryRedactMode = "strict" | "balanced";

export interface MemoryPolicyConfig {
  hot_token_cap: number;
  auto_dream: boolean;
  write_mode: MemoryWriteMode;
  retention_days: number;
  redact_mode: MemoryRedactMode;
  allowed_kinds: MemoryKind[];
}

export interface MemoryStrategyPreset {
  slug: string;
  name: string;
  label: string;
  description?: string;
  builtin?: boolean;
  policy: MemoryPolicyConfig;
  skill_markdown: string;
}

export interface MemoryDreamProposal {
  id: string;
  action: "add" | "update" | "move_cold" | "retire";
  target_entry_id?: string | null;
  tier: MemoryTier;
  topic_path: string;
  content: string;
  verbatim_quote: string;
  source_uri?: string | null;
  status: "pending" | "approved" | "rejected";
}

export interface MemoryDreamRun {
  id: string;
  space_id: string;
  status: "completed" | "tripped" | "pending_hitl" | "undone" | "failed";
  trigger_reason: string;
  added_count: number;
  updated_count: number;
  retired_count: number;
  circuit_breaker_reason?: string | null;
  undo_applied_at?: string | null;
  created_at: string;
}

export interface MemoryMetricsSummary {
  recall_hit_rate_pct: number;
  write_false_reject_rate_pct: number;
  hot_tokens_used: number;
  hot_token_cap: number;
  hot_utilization_pct: number;
  prompt_cache_hit_rate_pct: number;
  dream_adoption_rate_pct: number;
  stale_count: number;
}

export interface MemoryGovernanceState {
  driver: MemoryDriverStatus;
  strategy_slug: string;
  strategies: MemoryStrategyPreset[];
  personal_preference_opt_in: boolean;
}

export interface MemoryAttributionItem {
  entry_id: string;
  summary: string;
  tier?: MemoryTier;
  topic_path?: string;
  source_uri?: string | null;
  source_label?: string | null;
}

export interface DreamBatchApprovalPayload {
  approval_id: string;
  run_id: string;
  title: string;
  status: "pending" | "approved" | "rejected";
  proposals: MemoryDreamProposal[];
}

export interface ExternalMemoryRiskLine {
  line_number: number;
  kind: "redacted" | "blocked";
  reason: string;
  preview: string;
}

export interface ExternalMemoryScanItem {
  id: string;
  source_kind: "claude_memory" | "claude_md" | "agents_md";
  source_path: string;
  source_uri?: string;
  source_label?: string;
  topic_path: string;
  title: string;
  summary_line?: string;
  tier: MemoryTier;
  category: MemoryKind;
  raw_content: string;
  sanitized_content: string;
  content_fingerprint?: string;
  size_bytes: number;
  truncated: boolean;
  truncation_notice?: string | null;
  redacted_matches?: string[];
  blocked_reasons?: string[];
  risk_lines: ExternalMemoryRiskLine[];
  blocked: boolean;
  selected?: boolean;
}

export interface ExternalMemoryScanResult {
  scanned_roots: string[];
  items: ExternalMemoryScanItem[];
  bridge_mode: "native" | "fallback";
  warning?: string | null;
  scanned_files?: number;
  total_candidates?: number;
  redacted_count?: number;
  blocked_count?: number;
  truncated_file_count?: number;
  warnings?: string[];
}

export interface ExternalMemoryExecuteRequest {
  spaceId: string;
  serverId?: string;
  serverUrl?: string;
  authToken?: string;
  pinnedSpkiSha256?: string;
  timeoutMs?: number;
  items: ExternalMemoryScanItem[];
}

export interface MemoryImportReport {
  imported_count: number;
  dedup_skipped_count: number;
  tombstone_skipped_count: number;
  blocked_count: number;
  redacted_line_count: number;
  errors?: string[];
}

/* ── Chat, Agent Harness, Approvals, Bots, PTY, Worktree ──────────────── */

export interface BotItem {
  id: string;
  slug: string;
  name: string;
  role?: string;
  model?: string | null;
  online?: boolean;
}

export interface BotSummary {
  id: string;
  org_id: string;
  space_id: string;
  slug: string;
  name: string;
  description: string;
  system_prompt: string;
  harness_engine: string;
  model?: string | null;
  avatar_emoji?: string | null;
  enabled: boolean;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface CreateBotRequest {
  slug: string;
  name: string;
  description?: string | null;
  system_prompt?: string | null;
  harness_engine?: string | null;
  model?: string | null;
  avatar_emoji?: string | null;
  enabled?: boolean | null;
}

export interface UpdateBotRequest {
  name?: string | null;
  description?: string | null;
  system_prompt?: string | null;
  harness_engine?: string | null;
  model?: string | null;
  avatar_emoji?: string | null;
  enabled?: boolean | null;
}

export interface BotPluginBinding {
  id: string;
  org_id: string;
  bot_id: string;
  plugin_id: string;
  plugin_driver: string;
  allowed_capabilities: string[];
  required_role: string;
  hitl_required: boolean;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface BotPluginBindingInput {
  plugin_id: string;
  plugin_driver: string;
  allowed_capabilities?: string[];
  required_role?: string | null;
  hitl_required?: boolean | null;
  enabled?: boolean | null;
}

export interface BotThreadSummary {
  id: string;
  org_id: string;
  space_id: string;
  title: string;
  participant_bot_ids: string[];
  summarizer_bot_id?: string | null;
  rev: number;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface CreateBotThreadRequest {
  title: string;
  participant_bot_ids?: string[];
  summarizer_bot_id?: string | null;
}

export interface BotThreadMessage {
  id: string;
  org_id: string;
  thread_id: string;
  sender_type: "user" | "bot" | "system" | string;
  sender_user_id?: string | null;
  sender_bot_id?: string | null;
  content: string;
  mentioned_bot_slugs: string[];
  is_summary: boolean;
  rev: number;
  created_at: string;
}

export interface PostBotThreadMessageResponse {
  user_message: BotThreadMessage;
  dispatched_bot_replies: BotThreadMessage[];
  summary_message?: BotThreadMessage | null;
  rev: number;
}

export interface BotTeamTask {
  id: string;
  org_id: string;
  space_id: string;
  thread_id?: string | null;
  from_bot_id?: string | null;
  to_bot_id: string;
  title: string;
  payload: unknown;
  status: string;
  result_text?: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface CreateBotTeamTaskRequest {
  to_bot_id: string;
  title: string;
  from_bot_id?: string | null;
  thread_id?: string | null;
  payload?: unknown;
}

export type BotTriggerKind = "cron" | "event" | "manual";

export type BotTriggerEventType =
  | "file.ingested"
  | "table.row_created"
  | "webhook.received"
  | "page.updated";

export type BotTriggerStatus = "idle" | "running" | "succeeded" | "failed";

export interface BotTriggerDto {
  id: string;
  org_id: string;
  space_id: string;
  bot_id: string;
  thread_id?: string | null;
  name: string;
  kind: BotTriggerKind;
  cron_expr?: string | null;
  event_type?: BotTriggerEventType | null;
  prompt_template: string;
  enabled: boolean;
  require_hitl: boolean;
  last_run_at?: string | null;
  next_run_at?: string | null;
  last_status: BotTriggerStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface CreateBotTriggerRequest {
  name: string;
  kind: BotTriggerKind;
  cron_expr?: string | null;
  event_type?: BotTriggerEventType | null;
  prompt_template: string;
  thread_id?: string | null;
  enabled?: boolean | null;
  require_hitl?: boolean | null;
}

export interface UpdateBotTriggerRequest {
  name?: string | null;
  cron_expr?: string | null;
  event_type?: BotTriggerEventType | null;
  prompt_template?: string | null;
  thread_id?: string | null;
  enabled?: boolean | null;
  require_hitl?: boolean | null;
}

export interface BotTriggerRunDto {
  id: string;
  org_id: string;
  space_id: string;
  trigger_id: string;
  bot_id: string;
  thread_id?: string | null;
  status: BotTriggerStatus;
  trigger_source: string;
  summary: string;
  error_message?: string | null;
  output_message_id?: string | null;
  started_at: string;
  finished_at?: string | null;
}

export interface RunBotTriggerRequest {
  input_context?: string | null;
  source?: string | null;
}

export interface RunBotTriggerResponse {
  trigger: BotTriggerDto;
  run: BotTriggerRunDto;
  posted_messages: BotThreadMessage[];
}

export interface ConversationItem {
  id: string;
  space_id: string;
  title: string;
  bot_id?: string | null;
  unread?: boolean;
  needs_approval?: boolean;
  failed?: boolean;
  updated_at: string;
}

export interface ChatToolCall {
  id: string;
  name: string;
  status: "running" | "completed" | "failed";
  summary?: string;
  args?: string | Record<string, unknown>;
  output?: string;
  error?: string;
  duration_ms?: number;
  started_at?: number;
}

export interface ChatMessageAttachment {
  id: string;
  name: string;
  size_bytes?: number;
  uri?: string;
}

export interface ChatMessage {
  id: string;
  conversation_id: string;
  role: "user" | "assistant" | "system";
  content: string;
  thinking?: string;
  thinking_elapsed_ms?: number;
  thinking_done?: boolean;
  bot_name?: string;
  streaming?: boolean;
  tool_calls?: ChatToolCall[];
  approval?: ApprovalItem | null;
  memory_attributions?: MemoryAttributionItem[];
  dream_batch_approval?: DreamBatchApprovalPayload | null;
  metadata?: Record<string, unknown>;
  attachments?: ChatMessageAttachment[];
  workspace_refs?: string[];
  created_at: string;
}

export interface ApprovalItem {
  id: string;
  conversation_id?: string;
  run_id?: string;
  title: string;
  tool_name: string;
  payload_preview: string;
  risk_level?: "low" | "medium" | "high";
  status: "pending" | "approved" | "rejected";
  created_at: string;
}

export type ChatStreamEvent =
  | { type: "message_started"; message_id: string }
  | { type: "delta"; text: string; thinking?: string }
  | { type: "thinking_delta"; delta?: string; text?: string; elapsed_ms?: number }
  | { type: "tool_started"; tool: ChatToolCall }
  | { type: "tool_completed"; tool: ChatToolCall }
  | { type: "approval_required"; approval: ApprovalItem }
  | { type: "compaction"; summary?: string; compacted_count: number; created_at?: string }
  | { type: "completed"; message?: ChatMessage; usage?: Record<string, number> }
  | { type: "cancelled" }
  | { type: "error"; message: string };

export type BotAttentionDot = "none" | "unread" | "pending_approval" | "failed";

export interface BotReplyDeltaEvent {
  space_id: string;
  thread_id: string;
  bot_id: string;
  bot_slug: string;
  bot_name: string;
  delta: string;
  done: boolean;
}

export interface BotToolStepEvent {
  space_id: string;
  thread_id: string;
  bot_id: string;
  bot_slug: string;
  tool_name: string;
  summary: string;
  status: "running" | "completed" | "failed" | "pending_approval" | string;
  approval_id?: string | null;
}

export interface BotActivityEvent {
  space_id: string;
  thread_id?: string | null;
  bot_id?: string | null;
  action: string;
  summary: string;
  attention_dot?: BotAttentionDot | string | null;
}

export interface BotThinkingDeltaEvent {
  space_id: string;
  room_id: string;
  thread_id: string;
  bot_id: string;
  message_id?: string;
  bot_slug?: string;
  bot_name?: string;
  delta: string;
  done: boolean;
  elapsed_ms?: number;
}

export type BotStreamEvent =
  | { type: "bot_reply_delta"; rev?: number; payload: BotReplyDeltaEvent }
  | { type: "bot_thinking_delta"; rev?: number; payload: BotThinkingDeltaEvent }
  | { type: "bot_tool_step"; rev?: number; payload: BotToolStepEvent }
  | { type: "bot_activity"; rev?: number; payload: BotActivityEvent };

export interface SystemEvent {
  rev: number;
  type:
    | "approval_created"
    | "approval_decided"
    | "conversation_updated"
    | "collab_activity"
    | "bot_reply_delta"
    | "bot_thinking_delta"
    | "bot_tool_step"
    | "bot_activity"
    | "removed"
    | "resync_required"
    | "update_available"
    | "heartbeat";
  space_id?: string;
  payload?: Record<string, unknown>;
}

/* ── Edge Native Subsystems (Zero-IPC fdbase-native) ──────────────────── */

export interface EdgeEventEnvelope {
  seq: number;
  event_type: string;
  ts_ms: number;
  payload: Record<string, unknown>;
}

export type FolderTrustLevel = "read_only" | "standard" | "full_agent";

export interface TrustedFolder {
  path: string;
  level: FolderTrustLevel;
  label?: string | null;
  addedAt?: string;
}

export interface WorktreeInfo {
  threadId: string;
  repoRoot: string;
  worktreePath: string;
  branch: string;
  headCommit?: string | null;
  baseRef?: string | null;
  createdAt?: string | null;
  locked?: boolean;
  prunable?: boolean;
  isMain?: boolean;
  dirty?: boolean;
  ahead?: number;
  behind?: number;
}

export interface WorktreeDiffFile {
  path: string;
  status: string;
  insertions: number;
  deletions: number;
  diff?: string;
  truncated?: boolean;
}

export interface WorktreeDiffResult {
  patch: string;
  stats?: { filesChanged?: number; added: number; deleted: number };
  files?: WorktreeDiffFile[];
  truncated?: boolean;
  branch?: string | null;
  baseRef?: string | null;
}

export interface RunStartRequest {
  agentId?: string;
  engine?: string;
  prompt: string;
  cwd: string;
  threadId?: string;
  conversationId?: string;
  serverId?: string;
  model?: string;
  profileId?: string;
  enableFallback?: boolean;
  requireFolderTrust?: boolean;
  args?: string[];
}

export interface HarnessAgentInfo {
  id: string;
  name: string;
  tier: "L1" | "L2" | "L3";
  command: string;
  available: boolean;
  version?: string | null;
}

export interface HarnessAgentUpsertInput {
  id: string;
  name: string;
  command: string;
  args?: string[];
  tier?: "L1" | "L2" | "L3";
  env?: Record<string, string>;
}

export interface FallbackProfile {
  id: string;
  name?: string;
  label?: string;
  provider?: string;
  engine?: string;
  model?: string | null;
  billingMode?: string | null;
  priority: number;
  enabled?: boolean;
  healthy?: boolean;
  isAvailable?: boolean;
  healthState?: "healthy" | "quota_cooldown" | "auth_blocked";
  cooldownUntil?: string | null;
  cooldownRemainingSecs?: number | null;
  healthReason?: string | null;
}

export interface UsageWindowInfo {
  windowName: string;
  windowSeconds: number;
  usedTokens: number;
  limitTokens?: number | null;
  usedRequests: number;
  limitRequests?: number | null;
  utilizationPct?: number | null;
  resetAt?: string | null;
}

export interface UsageLimitSnapshot {
  provider: string;
  profileId?: string | null;
  available?: boolean;
  source?: string;
  usedTokens: number;
  limitTokens?: number | null;
  windowLabel?: string;
  utilizationPct?: number | null;
  resetAt?: string | null;
  totalInputTokens?: number;
  totalOutputTokens?: number;
  totalCacheReadTokens?: number;
  totalCostUsd?: number | null;
  collectedAt?: string;
  stale?: boolean;
  windows?: UsageWindowInfo[];
}

export type UsageLimitInfo = UsageLimitSnapshot;

export interface LocalCapabilities {
  localFiles: boolean;
  browserAutomation: boolean;
  localCliAgents: boolean;
  localModelBridge: boolean;
}

export interface ComputeNodeStatus {
  bound: boolean;
  enabled: boolean;
  connected: boolean;
  wsState?: string;
  nodeSlug?: string | null;
  serverId?: string | null;
  capabilities: string[];
  localCapabilities?: LocalCapabilities;
  activeJobs: number;
}

export interface SshNodeInfo {
  id: string;
  label: string;
  name: string;
  host: string;
  port: number;
  user?: string | null;
  identityFile?: string | null;
  remoteSocketPath?: string;
  strictHostKey?: string;
  tags?: string[];
  reachable?: boolean;
  remoteOs?: string | null;
  remoteArch?: string | null;
  nodeInstalled?: boolean;
  nodeVersion?: string | null;
  latencyMs?: number | null;
  error?: string | null;
}

export interface SshNodeUpsertInput {
  id?: string;
  label?: string;
  name?: string;
  host: string;
  port?: number;
  user?: string | null;
  identityFile?: string | null;
  remoteSocketPath?: string;
  strictHostKey?: string;
  tags?: string[];
}

export interface AudioDevice {
  id: string;
  name: string;
  kind: "mic" | "system_loopback" | "system" | "dual";
  isDefault?: boolean;
  sampleRate?: number;
  channels?: number;
}

export interface AudioStatus {
  recording: boolean;
  mode?: "mic" | "system_and_mic" | null;
  consentMode?: "explicit_banner" | "announced" | null;
  enableCrossMeetingVoiceprint: false;
  durationSec: number;
  levelDb?: number;
  spoolPendingCount: number;
}

export interface AudioSpoolItem {
  id: string;
  serverId: string;
  title?: string;
  createdAt: string;
  sizeBytes: number;
  status: "pending" | "uploading" | "failed";
  error?: string | null;
}

export type WatchFolderSyncMode = "all_files" | "audio_import";

export interface WatchFolderAddInput {
  localDir?: string;
  localPath?: string;
  path?: string;
  syncMode?: WatchFolderSyncMode;
  mode?: WatchFolderSyncMode;
  serverId?: string;
  spaceSlug?: string;
  remotePrefix?: string;
  enabled?: boolean;
  preset?: string;
}

export interface WatchFolderInfo {
  id: string;
  serverId?: string;
  localDir: string;
  path?: string;
  spaceSlug?: string;
  remotePrefix?: string;
  syncMode: WatchFolderSyncMode;
  mode?: WatchFolderSyncMode;
  enabled: boolean;
  createdAt?: string;
  lastSyncedAt?: string | null;
  syncedCount?: number;
  conflictCount?: number;
  lastError?: string | null;
  watching?: boolean;
  preset?: string | null;
}

export interface WatchFolderPreset {
  id: string;
  label: string;
  localDir: string;
  exists: boolean;
  defaultRemotePrefix: string;
  syncMode: WatchFolderSyncMode;
  stabilityWindowMs: number;
}

export interface WatchFolderSyncResult {
  folderId: string;
  serverId?: string | null;
  ok: boolean;
  uploaded: number;
  deleted?: number;
  skipped: number;
  failed: number;
  deferredUnstable?: number;
}

export interface DesktopSnapshot {
  ok: boolean;
  generatedAt: string;
  appVersion: string;
  sidecarVersion: string;
  latencyMs: number;
  compute: {
    enabled: boolean;
    bound: boolean;
    state: string;
    wsState: string;
    activeSlots: number;
    maxSlots: number;
  };
  localModels: {
    engines: number;
    healthyEngines: number;
    modelsCount: number;
    discoveredAt?: string | null;
  };
  watchFolders: {
    total: number;
    enabled: number;
    syncedCount: number;
    conflictCount: number;
    lastSyncedAt?: string | null;
  };
  audioCapture: {
    spooledCount: number;
    spooledBytes: number;
  };
  assetCache: {
    entryCount: number;
    totalBytes: number;
    maxBytes: number;
  };
  dropIngest: {
    activeJobs: number;
    queuedFiles: number;
    completedFiles: number;
    failedFiles: number;
  };
}

export interface DiagnosticsPreferences {
  installId: string;
  crashReportingEnabled: boolean;
  telemetryEnabled: boolean;
  offlineMode: boolean;
  ingestUrl: string;
  lastTelemetrySentAt?: string | null;
}

export interface ShimSessionInfo {
  session_id: string;
  pid: number;
  socket_path: string;
  spool_path?: string | null;
  state: string;
  exit_code?: number | null;
  latest_seq: number;
  last_acked_seq: number;
  pending_hitl_count: number;
}

export interface VoiceDictationStatus {
  available: boolean;
  engineId: string;
  models: string[];
  readyForDispatch: boolean;
}

export interface VoiceDictationDispatchRequest {
  transcript: string;
  cwd: string;
  engine?: string;
  threadId?: string;
  model?: string;
}

export interface VoiceDictationDispatchResult {
  accepted: boolean;
  engine: string;
  cwd: string;
  prompt: string;
  threadId?: string | null;
  model?: string | null;
}

export interface PluginItem {
  id: string;
  module_id?: string;
  name: string;
  description: string;
  category?: string;
  driver?: "builtin" | "sidecar" | "mcp" | "skill" | "harness" | "wasm";
  tier?: "G0" | "G1" | "G2" | "G3";
  default_enabled?: boolean;
  org_enabled?: boolean;
  space_override?: boolean | null;
  enabled: boolean;
  version?: string;
}

export interface UnifiedExtensionEntry {
  id: string;
  name: string;
  description: string;
  grade: "G0" | "G1" | "G2" | "G3" | string;
  driver: "skill" | "mcp" | "harness" | "sidecar" | "wasm" | "builtin" | string;
  capabilities: string[];
  ui_slots: string[];
  enabled: boolean;
  status: "active" | "connected" | "available" | "disabled" | string;
  source: "core" | "wire" | "mcp" | "skill" | "harness" | string;
  network_policy: "none" | "allowlist" | "unrestricted" | string;
  version?: string;
}

export interface UnifiedExtensionCatalogResponse {
  entries: UnifiedExtensionEntry[];
  admin_visible_g3_included?: boolean;
}

export type McpTransport = "http" | "stdio";

export interface McpDiscoveredTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  read_only?: boolean;
}

export interface McpServerSummary {
  id: string;
  org_id?: string;
  space_id?: string | null;
  name: string;
  transport: McpTransport;
  endpoint_url?: string | null;
  command?: string | null;
  args: string[];
  has_headers_secret: boolean;
  enabled: boolean;
  allow_private: boolean;
  consecutive_failures: number;
  circuit_open_until?: string | null;
  last_error?: string | null;
  last_healthy_at?: string | null;
  discovered_tools: McpDiscoveredTool[];
  created_at: string;
  updated_at: string;
}

export interface CreateMcpServerRequest {
  space_id?: string | null;
  name: string;
  transport: McpTransport;
  endpoint_url?: string | null;
  command?: string | null;
  args?: string[];
  headers_json?: Record<string, unknown> | null;
  enabled?: boolean;
  allow_private?: boolean;
}

export interface UpdateMcpServerRequest {
  name?: string;
  endpoint_url?: string | null;
  command?: string | null;
  args?: string[];
  headers_json?: Record<string, unknown> | null;
  enabled?: boolean;
  allow_private?: boolean;
  reset_circuit?: boolean;
}

export interface McpSyncResponse {
  server: McpServerSummary;
  tools_synced: number;
  ok?: boolean;
  error?: string | null;
}

export interface InvokeMcpToolRequest {
  tool_name: string;
  arguments: Record<string, unknown>;
  space_id?: string | null;
}

export interface McpToolCallResponse {
  ok: boolean;
  is_error: boolean;
  content: unknown;
  circuit_open: boolean;
  error?: string | null;
}

export type SkillFindingSeverity = "critical" | "high" | "medium";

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
  findings: SkillSecurityFinding[];
}

export interface SkillSummary {
  id: string;
  org_id?: string;
  space_id: string;
  slug: string;
  name: string;
  description: string;
  content_md: string;
  triggers: string[];
  enabled: boolean;
  scan_status: string;
  created_by?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateSkillRequest {
  space_id: string;
  slug: string;
  name: string;
  description?: string | null;
  content_md: string;
  triggers?: string[];
  enabled?: boolean;
}

export interface UpdateSkillRequest {
  name?: string;
  description?: string | null;
  content_md?: string;
  triggers?: string[];
  enabled?: boolean;
}

export type FitoutAssetKind = "template" | "theme" | "fitout";

export interface FitoutManifestSpec {
  pack_id: string;
  name: string;
  version: string;
  asset_kind: FitoutAssetKind;
  requires_plugins?: string[];
  theme_tokens?: Record<string, string>;
  config_json?: Record<string, unknown>;
}

export interface FitoutInstallSummary {
  id: string;
  org_id?: string;
  space_id: string;
  pack_id: string;
  pack_name: string;
  version: string;
  asset_kind: FitoutAssetKind;
  status: string;
  effective_json?: Record<string, unknown>;
  l5_custom_keys?: string[];
  created_at: string;
  updated_at: string;
}

export interface ImportFitoutRequest {
  space_id: string;
  manifest: FitoutManifestSpec;
}

export interface SearchHit {
  id: string;
  title: string;
  subtitle?: string;
  kind: "page" | "table" | "file" | "conversation" | "memory" | "action";
  route: WorkbenchRoute;
  params?: RouteParams;
  uri?: string;
}

export interface NotificationItem {
  id: string;
  title: string;
  body?: string;
  severity: "needs-you" | "failed" | "unread";
  category: "approvals" | "agent" | "meetings" | "watch_folder";
  approvalId?: string;
  read: boolean;
  createdAt: string;
  route?: WorkbenchRoute;
  params?: RouteParams;
}

export type QuickCaptureMode = "note" | "agent" | "task";

export type ToastSeverity = "neutral" | "success" | "warning" | "danger";

export interface ToastRecord {
  id: string;
  title: string;
  description?: string;
  severity?: ToastSeverity;
  actionLabel?: string;
  onAction?: () => void;
  timeout?: number;
}

export interface WorkspaceDirEntry {
  name: string;
  path: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedAt?: string | null;
}

export interface LocalFileUploadRequest {
  baseUrl?: string;
  serverId?: string;
  token?: string;
  spaceId: string;
  folderId?: string | null;
  filePath: string;
  filename?: string;
  mimeType?: string;
}

export interface LocalFileBase64Result {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  base64: string;
}

/* ── Composable Bento Home Canvas & Standard Widget Primitives (ADR-0004) ── */

export type WidgetSize = "1x1" | "2x1" | "1x2" | "2x2" | "4x1" | "4x2";

export type WidgetSurface = "default" | "inverted";

export type WidgetAccent = "neutral" | "cobalt" | "added" | "warning" | "destructive";

export type WidgetDensity = "comfortable" | "compact";

export interface WidgetAppearance {
  surface?: WidgetSurface;
  accent?: WidgetAccent;
  density?: WidgetDensity;
}

export interface WidgetAction {
  label: string;
  icon?: string;
  uri?: string;
  command?: string;
}

export interface WidgetBadge {
  label: string;
  tone?: "neutral" | "accent" | "success" | "warning" | "danger";
}

export interface WidgetChartPoint {
  x: string;
  y: number;
}

export interface WidgetChartSeries {
  name: string;
  color?: string;
  data: WidgetChartPoint[];
}

export interface WidgetListItem {
  id?: string;
  title: string;
  subtitle?: string;
  meta?: string;
  uri?: string;
  icon?: string;
  badge?: WidgetBadge;
  checked?: boolean;
}

export interface WidgetChecklistItem {
  id: string;
  label: string;
  checked: boolean;
  meta?: string;
  uri?: string;
}

export interface WidgetCalendarEvent {
  date: string;
  title: string;
  time?: string;
  uri?: string;
}

export interface WidgetStatItem {
  label: string;
  value: string;
  delta?: string;
  delta_tone?: "up" | "down" | "flat";
  hint?: string;
  uri?: string;
}

export type WidgetPrimitiveSpec =
  | {
      kind: "stat";
      value: string;
      unit?: string;
      label?: string;
      delta?: string;
      delta_tone?: "up" | "down" | "flat";
      sparkline?: number[];
      hint?: string;
      uri?: string;
    }
  | {
      kind: "stat_grid";
      items: WidgetStatItem[];
    }
  | {
      kind: "countdown";
      label: string;
      target_at: string;
      sublabel?: string;
      unit?: "days" | "hours" | "auto";
      uri?: string;
    }
  | {
      kind: "progress";
      label: string;
      current: number;
      total: number;
      unit?: string;
      variant?: "bar" | "ring";
      caption?: string;
      uri?: string;
    }
  | {
      kind: "chart";
      chart_type: "bar" | "line" | "area" | "donut";
      series: WidgetChartSeries[];
      x_label?: string;
      y_label?: string;
      empty_text?: string;
    }
  | {
      kind: "calendar";
      selected_date?: string;
      month?: string;
      events?: WidgetCalendarEvent[];
    }
  | {
      kind: "list";
      items: WidgetListItem[];
      empty_text?: string;
      max_items?: number;
    }
  | {
      kind: "checklist";
      items: WidgetChecklistItem[];
      allow_add?: boolean;
      empty_text?: string;
    }
  | {
      kind: "quick_input";
      placeholder?: string;
      submit_label?: string;
      submit_command?: string;
      hint?: string;
    }
  | {
      kind: "mini_table";
      columns: string[];
      rows: Record<string, string>[];
      empty_text?: string;
    }
  | {
      kind: "timeline";
      nodes: {
        id?: string;
        time: string;
        title: string;
        subtitle?: string;
        status?: "done" | "active" | "pending" | "warning";
        uri?: string;
      }[];
      empty_text?: string;
    }
  | {
      kind: "actions";
      items: WidgetAction[];
      columns?: number;
    }
  | {
      kind: "markdown";
      content: string;
    }
  | {
      kind: "split";
      ratio?: number;
      left: WidgetPrimitiveSpec;
      right: WidgetPrimitiveSpec;
    }
  | {
      kind: "tabs";
      default_tab?: string;
      tabs: { id: string; label: string; content: WidgetPrimitiveSpec }[];
    };

export interface CanvasWidgetItem {
  id: string;
  source_id: string;
  title?: string;
  icon?: string;
  size: WidgetSize;
  supported_sizes?: WidgetSize[];
  x: number;
  y: number;
  appearance?: WidgetAppearance;
  config?: Record<string, unknown>;
  uri?: string;
}

export interface CanvasLayout {
  version: number;
  columns?: number;
  widgets: CanvasWidgetItem[];
}

export interface CanvasRecord {
  id: string;
  space_id: string;
  scope_type: "home" | "space" | "custom" | string;
  title: string;
  layout: CanvasLayout;
  revision: number;
  is_default?: boolean;
  updated_at: string;
}

export interface CanvasWidgetSourceItem {
  source_id: string;
  category: "builtin" | "table" | "plugin";
  title: string;
  description?: string;
  icon?: string;
  default_size: WidgetSize;
  supported_sizes: WidgetSize[];
  default_appearance?: WidgetAppearance;
  default_config?: Record<string, unknown>;
  table_id?: string;
  plugin_id?: string;
  widget_type?: string;
  enabled?: boolean;
  uri?: string;
  create_command?: string;
  open_route?: string;
  fields?: TableField[];
}

export interface CanvasSourcesResponse {
  builtins: CanvasWidgetSourceItem[];
  plugins: CanvasWidgetSourceItem[];
  tables: CanvasWidgetSourceItem[];
}

export type ResolvedWidgetStatus = "ok" | "locked" | "unavailable" | "error";

export interface ResolvedWidgetData {
  widget_id: string;
  status: ResolvedWidgetStatus;
  title: string;
  icon?: string;
  spec?: WidgetPrimitiveSpec | null;
  reason?: string;
  error?: string;
  uri?: string;
}

export interface CanvasResolveResponse {
  canvas_id: string;
  revision: number;
  widgets: ResolvedWidgetData[];
}

export interface TableAggregateRequest {
  group_by?: string | null;
  metrics: {
    op: "count" | "sum" | "avg" | "min" | "max";
    field?: string | null;
    alias?: string;
  }[];
  filter_field?: string;
  filter_value?: string;
  limit?: number;
}

export interface TableAggregateResponse {
  table_id: string;
  rows: { group: string; metrics: Record<string, number> }[];
  total_groups: number;
}

/* ── ZCode Gateway Models & Reasoning Effort ─────────────────────────── */

export type ReasoningEffortLevel = "off" | "low" | "medium" | "high" | "auto";

export interface GatewayModelCapabilities {
  thinking: boolean;
  vision: boolean;
  tool_use: boolean;
}

export interface GatewayModelItem {
  id: string;
  display_name: string;
  provider_id: string;
  provider_name: string;
  provider_kind: string;
  capabilities: GatewayModelCapabilities;
  context_window: number;
  supported_effort_levels: string[];
  default_effort?: string | null;
  is_default: boolean;
}

export interface GatewayModelsResponse {
  models: GatewayModelItem[];
}

/* ── P2-1 Local AI Tool Probing & Controlled Vault Import ────────────── */

export type LocalAiToolKind =
  | "ollama"
  | "claude_code"
  | "codex"
  | "z_code"
  | "open_ai_compatible";

export interface RedactedProviderCandidate {
  id: string;
  sourceTool: LocalAiToolKind;
  name: string;
  kind: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  hasApiKey: boolean;
  sourceHint: string;
}

export interface LocalAiProbeOptions {
  homeDir?: string;
  ollamaBaseUrl?: string;
  timeoutMs?: number;
  skipOllamaHttp?: boolean;
}

export interface ImportLocalProviderRequest {
  candidateId: string;
  serverId?: string;
  serverUrl?: string;
  bearerToken?: string;
  nameOverride?: string;
  defaultModelOverride?: string;
  isDefault?: boolean;
  probe?: LocalAiProbeOptions;
}

export interface ImportLocalProviderResult {
  candidateId: string;
  imported: boolean;
  providerId?: string | null;
  name: string;
  kind: string;
  baseUrl: string;
  defaultModel: string;
  models: string[];
  hasApiKey: boolean;
}

/* ── P2-2 In-App Incremental Updater ─────────────────────────────────── */

export type DesktopUpdaterPhase =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "verified"
  | "ready_to_restart"
  | "error";

export interface DesktopUpdaterStatus {
  phase: DesktopUpdaterPhase;
  currentVersion: string;
  latestVersion?: string | null;
  updateAvailable: boolean;
  channel?: string | null;
  notesMd: string;
  publishedAt?: string | null;
  artifactUrl?: string | null;
  expectedSha256?: string | null;
  downloadedPath?: string | null;
  verifiedSha256?: string | null;
  lastCheckedAt?: string | null;
  error?: string | null;
}

export interface UpdaterCheckRequest {
  serverId?: string;
  serverUrl?: string;
  bearerToken?: string;
}

export interface UpdaterDownloadRequest {
  serverId?: string;
  version?: string;
  artifactUrl?: string;
  expectedSha256?: string;
  bearerToken?: string;
}

export interface UpdaterRestartRequest {
  dryRun?: boolean;
}

export interface UpdaterRestartResult {
  scheduled: boolean;
  dryRun: boolean;
  targetVersion: string;
  artifactPath: string;
  verifiedSha256: string;
  handoffMarkerPath: string;
}

/* ── P2-2 Portable PG17 + Blobs Encrypted Backup & Remote Sync ───────── */

export interface BackupCreateRequest {
  outputPath: string;
  passphrase: string;
  dataDir?: string;
  pgDumpPath?: string;
  pgDatabaseUrl?: string;
}

export interface BackupSummary {
  backupId: string;
  archivePath: string;
  archiveSizeBytes: number;
  archiveSha256: string;
  createdAt: string;
  pgDumpIncluded: boolean;
  blobCount: number;
  blobTotalBytes: number;
}

export interface BackupVerifyRequest {
  archivePath: string;
  passphrase: string;
}

export interface BackupVerifyResult {
  valid: boolean;
  backupId: string;
  createdAt: string;
  engine: string;
  pgDumpIncluded: boolean;
  blobCount: number;
  blobTotalBytes: number;
  verifiedFiles: number;
  archiveSha256: string;
}

export interface BackupRestoreRequest {
  archivePath: string;
  passphrase: string;
  targetDataDir?: string;
  pgDatabaseUrl?: string;
}

export interface RestoreSummary {
  backupId: string;
  targetDataDir: string;
  restoredBlobs: number;
  restoredBytes: number;
  pgDumpRestoredPath?: string | null;
  pgRestoreExecuted: boolean;
}

export interface BackupSyncRemoteRequest {
  archivePath: string;
  serverId?: string;
  serverUrl?: string;
  bearerToken?: string;
}

export interface RemoteBackupSyncResult {
  synced: boolean;
  serverUrl: string;
  backupId: string;
  archiveSha256: string;
  bytesUploaded: number;
  remoteStatus: number;
  remoteRef?: string | null;
}

/* ── LLM Gateway Providers & Usage ────────────────────────────────────── */

export type ProviderKind = "openai_compatible" | "anthropic" | "gemini" | "ollama";

export interface ProviderSummary {
  id: string;
  org_id: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  default_model: string;
  models: string[];
  has_api_key: boolean;
  is_default: boolean;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateProviderRequest {
  name: string;
  kind: ProviderKind;
  base_url: string;
  default_model: string;
  models?: string[];
  api_key?: string;
  is_default?: boolean;
  enabled?: boolean;
}

export interface UpdateProviderRequest {
  name?: string;
  base_url?: string;
  default_model?: string;
  models?: string[];
  api_key?: string;
  is_default?: boolean;
  enabled?: boolean;
}

export interface ProviderTestResponse {
  ok: boolean;
  latency_ms: number;
  message: string;
}

export interface ModelUsageBreakdown {
  model: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export interface UsageSummary {
  total_requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  by_model: ModelUsageBreakdown[];
}

/* ── Local Intelligence Discovery (`edge-core/src/discovery.rs`) ──────── */

export interface DiscoveredCliAgent {
  id: string;
  display_name: string;
  binary: string;
  resolved_path?: string | null;
  available: boolean;
  version?: string | null;
  protocol: string;
  auth_ready: boolean;
  capabilities: string[];
}

export interface DiscoveredLocalModelDetail {
  name: string;
  size_bytes?: number | null;
  parameter_size?: string | null;
  quantization?: string | null;
  family?: string | null;
  modified_at?: string | null;
}

export interface DiscoveredLocalModelServer {
  engine: string;
  base_url: string;
  probe_url: string;
  protocol: string;
  status: string;
  latency_ms?: number | null;
  models: string[];
  model_details?: DiscoveredLocalModelDetail[] | null;
}

export interface DiscoveredLocalAsr {
  engine: string;
  available: boolean;
  http_online: boolean;
  base_url: string;
  probe_url: string;
  latency_ms?: number | null;
  cli_available: boolean;
  cli_path?: string | null;
  cli_version?: string | null;
  models: string[];
  capabilities: string[];
}

export interface LocalIntelligenceDiscoveryResult {
  discovered_at: string;
  installed_agents: DiscoveredCliAgent[];
  cli_agents: DiscoveredCliAgent[];
  local_models: DiscoveredLocalModelServer[];
  local_asr?: DiscoveredLocalAsr | null;
}

