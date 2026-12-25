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

export interface RegistryArtifactFile {
  url: string;
  sha256?: string;
  size_bytes?: number;
  max_size_bytes?: number;
}

export interface RegistryOCIArtifact {
  image: string;
  digest?: string;
}

export interface RegistryArtifacts {
  fdbpkg?: RegistryArtifactFile;
  fdbpkg_by_arch?: Record<string, RegistryArtifactFile>;
  oci?: RegistryOCIArtifact;
  theme_json?: RegistryArtifactFile;
  manifest_url?: string;
}

export interface ExtensionCatalogItem {
  slug: string;
  id?: string;
  name: string;
  name_zh?: string;
  description?: string;
  description_zh?: string;
  version?: string;
  category:
    | "channel"
    | "connector"
    | "sidecar"
    | "module"
    | "pack"
    | "theme"
    | "skill"
    | "mcp"
    | "tool"
    | string;
  species?: string;
  tier?: string;
  profile?: string;
  driver?: string;
  transport?: string;
  risk_level?: string;
  provider?: string;
  card_tier?: string;
  badge?: string;
  install_kit_slug?: string;
  highlights?: string[];
  certification?: string;
  min_host_version?: string;
  repository?: string;
  license?: string;
  platforms?: string[];
  egress_domains?: string[];
  requires_plugins?: string[];
  artifacts?: RegistryArtifacts;
  status?: string;
  scope?: string;
  slots?: string[];
  permissions?: string[];
  secret_fields?: string[];
  config_schema?: ExtensionConfigSchema;
  installed?: boolean;
  enabled?: boolean;
  connected?: boolean;
  configured_count?: number;
  connected_count?: number;
  health?: ExtensionHealth | string;
  manifest?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ExtensionsCatalogResponse {
  items: ExtensionCatalogItem[];
  modules?: ExtensionCatalogItem[];
  channels?: ExtensionCatalogItem[];
  packs?: ExtensionCatalogItem[];
  themes?: ExtensionCatalogItem[];
  summary?: {
    modules_count?: number;
    channels_count?: number;
    connectors_count?: number;
    skills_count?: number;
    mcp_servers_count?: number;
    packs_count?: number;
    themes_count?: number;
    [key: string]: unknown;
  };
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
