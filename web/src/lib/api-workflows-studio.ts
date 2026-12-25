import type { WorkflowNodeRunDetail, WorkflowRunDetail } from "@/lib/api-ops";
import type {
  CreateWorkflowCredentialRequest,
  PartialRunRequest,
  WorkflowCredentialSummary,
  WorkflowGraph,
  WorkflowNodeCatalogItem,
  WorkflowStep,
  WorkflowTriggerType,
} from "@/types";
import { notifyUnauthorizedResponse, requestJSON } from "./http.ts";

// =============================================================================
// Workflows v2 Types
// =============================================================================

export interface WorkflowScheduleDraft {
  cron_expr: string;
  timezone: string;
  workdays_only: boolean;
  holiday_country?: string;
  misfire_policy?: "skip" | "fire_once";
  enabled?: boolean;
}

export interface WorkflowTemplate {
  id: string;
  category: "meetings" | "tables" | "knowledge" | "ops" | "webhook" | string;
  name_zh: string;
  name_en: string;
  description_zh: string;
  description_en: string;
  trigger_type: WorkflowTriggerType;
  trigger_config: Record<string, unknown>;
  schedule?: WorkflowScheduleDraft | null;
  steps: WorkflowStep[];
  schema_version?: number;
  graph?: WorkflowGraph | null;
  sample_trigger_event: Record<string, unknown>;
  tags: string[];
}

export interface WorkflowEventField {
  path: string;
  type: string;
  description_zh: string;
  description_en: string;
}

export interface WorkflowEventCatalogItem {
  event_type: string;
  category: string;
  label_zh: string;
  label_en: string;
  description_zh: string;
  description_en: string;
  filter_keys: string[];
  fields: WorkflowEventField[];
  sample_payload: Record<string, unknown>;
}

export interface RotateWorkflowWebhookResult {
  workflow_id: string;
  webhook_token: string;
  webhook_secret: string;
  webhook_path: string;
  signature_header: string;
  timestamp_header: string;
  delivery_id_header: string;
}

export interface WorkflowRunDetailV2 extends WorkflowRunDetail {
  is_dry_run?: boolean;
  parent_run_id?: string;
  trigger_event?: Record<string, unknown>;
  context_json?: Record<string, unknown>;
  nodes?: WorkflowNodeRunDetail[];
}

export interface WorkflowStepPayload {
  id?: string;
  name?: string;
  type: WorkflowStep["type"];
  config?: Record<string, unknown>;
  max_retries?: number;
  retry_backoff_ms?: number;
}

export interface DryRunWorkflowRequest {
  trigger_event?: Record<string, unknown>;
  steps?: WorkflowStepPayload[];
  schema_version?: number;
  graph?: WorkflowGraph;
  pin_data?: Record<string, unknown>;
}

export interface DryRunDraftRequest {
  name?: string;
  trigger_type?: WorkflowTriggerType;
  trigger_config?: Record<string, unknown>;
  steps: WorkflowStepPayload[];
  schema_version?: number;
  graph?: WorkflowGraph;
  pin_data?: Record<string, unknown>;
  trigger_event?: Record<string, unknown>;
}

export interface RetryWorkflowRunRequest {
  from_step_index?: number;
}

export interface DifyMissingCredential {
  node_id?: string;
  node_name?: string;
  provider: string;
  credential_id?: string;
  kind: string;
  reason: string;
}

export interface DifyMissingKnowledgeBase {
  node_id: string;
  node_name: string;
  dataset_ids?: string[];
  reason: string;
}

export interface DifyUnsupportedNode {
  node_id: string;
  node_name: string;
  dify_type: string;
  reason: string;
}

export interface DifyImportResult {
  dsl_version: string;
  app_mode?: string;
  workflow_name: string;
  description: string;
  trigger_type: WorkflowTriggerType;
  trigger_config: Record<string, unknown>;
  graph: WorkflowGraph;
  mapped_nodes: number;
  total_nodes: number;
  coverage_percent: number;
  missing_credentials: DifyMissingCredential[];
  missing_knowledge_bases: DifyMissingKnowledgeBase[];
  unsupported_nodes: DifyUnsupportedNode[];
  warnings: string[];
}

export interface DifyImportRequest {
  yaml: string;
  name?: string;
  description?: string;
  dry_run?: boolean;
  enabled?: boolean;
}

export interface DifyImportResponse {
  dry_run: boolean;
  result: DifyImportResult;
  workflow?: {
    id: string;
    name: string;
    description?: string;
    trigger_type: WorkflowTriggerType;
    trigger_config?: Record<string, unknown>;
    schema_version?: number;
    graph?: WorkflowGraph | null;
    steps?: WorkflowStep[];
    published_as_tool?: boolean;
    tool_schema?: Record<string, unknown>;
    enabled: boolean;
    webhook_token?: string;
  } | null;
}

export interface N8nMissingCredential {
  node_id?: string;
  node_name?: string;
  provider?: string;
  credential_type?: string;
  credential_name?: string;
  kind?: string;
  reason?: string;
}

export interface N8nUnsupportedNode {
  node_id?: string;
  node_name?: string;
  n8n_type?: string;
  node_type?: string;
  type?: string;
  suggestion?: string;
  reason?: string;
  is_langchain?: boolean;
}

export interface N8nImportResult {
  workflow_name: string;
  description: string;
  trigger_type: WorkflowTriggerType;
  trigger_config: Record<string, unknown>;
  graph: WorkflowGraph;
  mapped_nodes: number;
  total_nodes: number;
  coverage_percent?: number;
  missing_credentials: Array<N8nMissingCredential | string>;
  unsupported_nodes: Array<N8nUnsupportedNode | string>;
  warnings: string[];
}

export interface N8nImportRequest {
  json: string;
  name?: string;
  description?: string;
  dry_run?: boolean;
  enabled?: boolean;
}

export interface N8nImportResponse {
  dry_run: boolean;
  result: N8nImportResult;
  workflow?: DifyImportResponse["workflow"];
}

export interface OpenAPISecurityScheme {
  name: string;
  type: string;
  scheme?: string;
  in?: string;
  header_name?: string;
  bearer_format?: string;
}

export interface OpenAPIToolSpec {
  operation_id: string;
  tool_name: string;
  method: string;
  path_template: string;
  base_url: string;
  summary?: string;
  description?: string;
  input_schema?: Record<string, unknown>;
  security_schemes?: OpenAPISecurityScheme[];
  path_params?: string[];
  query_params?: string[];
  header_params?: string[];
  has_request_body?: boolean;
}

export interface OpenAPIConnectorPreview {
  openapi_version?: string;
  title?: string;
  version?: string;
  description?: string;
  base_url?: string;
  slug_prefix?: string;
  security_schemes?: OpenAPISecurityScheme[];
  operations: OpenAPIToolSpec[];
  warnings?: string[];
}

export interface OpenAPIPreviewRequest {
  spec: string;
  slug_prefix?: string;
}

// =============================================================================
// Developer Portal — PAT / API Keys Types
// =============================================================================

export interface ApiTokenItem {
  id: string;
  org_id?: string;
  user_id?: string;
  name: string;
  token_prefix: string;
  scopes: string[];
  expires_at?: string | null;
  last_used_at?: string | null;
  revoked_at?: string | null;
  created_at: string;
}

export interface CreatedApiTokenResponse {
  token: ApiTokenItem;
  plaintext_token: string;
}

export interface ApiTokenScopeItem {
  scope: string;
  group?: string;
  label_zh?: string;
  label_en?: string;
  description?: string;
  description_zh?: string;
  description_en?: string;
  risk?: string;
}

export const FALLBACK_API_TOKEN_SCOPES: ApiTokenScopeItem[] = [
  {
    scope: "read",
    group: "core",
    label_zh: "全量只读",
    label_en: "Read All",
    description_zh: "读取空间、文档、表格与流程状态",
    description_en: "Read spaces, docs, tables and workflow status",
    risk: "low",
  },
  {
    scope: "write",
    group: "core",
    label_zh: "全量读写",
    label_en: "Read & Write",
    description_zh: "创建与修改数据、触发流程与管理资源",
    description_en: "Create/update records, trigger workflows and manage resources",
    risk: "medium",
  },
  {
    scope: "spaces:read",
    group: "spaces",
    label_zh: "空间与文件读取",
    label_en: "Spaces Read",
    description_zh: "列出空间与读取文档内容",
    description_en: "List spaces and read files",
    risk: "low",
  },
  {
    scope: "spaces:write",
    group: "spaces",
    label_zh: "空间与文件写入",
    label_en: "Spaces Write",
    description_zh: "写入与管理空间 VFS 文档",
    description_en: "Write and manage space VFS files",
    risk: "medium",
  },
  {
    scope: "tables:read",
    group: "tables",
    label_zh: "业务表读取",
    label_en: "Tables Read",
    description_zh: "查询业务表结构与记录",
    description_en: "Query table schemas and records",
    risk: "low",
  },
  {
    scope: "tables:write",
    group: "tables",
    label_zh: "业务表写入",
    label_en: "Tables Write",
    description_zh: "新增、更新与删除业务表记录",
    description_en: "Upsert and delete business table records",
    risk: "medium",
  },
  {
    scope: "kb:read",
    group: "knowledge",
    label_zh: "知识库检索",
    label_en: "Knowledge Search",
    description_zh: "语义与混合检索知识库片段",
    description_en: "Hybrid search across indexed knowledge chunks",
    risk: "low",
  },
  {
    scope: "workflows:run",
    group: "automation",
    label_zh: "自动流程触发",
    label_en: "Workflows Trigger",
    description_zh: "手动触发、试跑与调用入站 Webhook",
    description_en: "Trigger workflows, dry-run and invoke inbound webhooks",
    risk: "medium",
  },
  {
    scope: "mcp:invoke",
    group: "ecosystem",
    label_zh: "MCP 工具调用",
    label_en: "MCP Invoke",
    description_zh: "通过 /api/v1/mcp 连接外部 AI 客户端",
    description_en: "Connect external AI clients via /api/v1/mcp",
    risk: "medium",
  },
  {
    scope: "admin",
    group: "admin",
    label_zh: "组织管理权限",
    label_en: "Org Admin",
    description_zh: "高危：管理用户、安全策略与开发者平台",
    description_en: "High risk: manage org users, security and developer portal",
    risk: "high",
  },
];

// =============================================================================
// Developer Portal — MCP Catalog & Tool Playground Types
// =============================================================================

export interface MCPCatalogTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface MCPCatalogResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface MCPCatalogResponse {
  server_name: string;
  server_version: string;
  protocol_version: string;
  transport: string;
  endpoint_path: string;
  auth_schemes: string[];
  tools: MCPCatalogTool[];
  resources: MCPCatalogResource[];
}

export interface MCPToolCallResult {
  server_id?: string;
  tool_name: string;
  latency_ms: number;
  is_error?: boolean;
  result?: unknown;
  raw?: unknown;
  error?: string;
}

// =============================================================================
// Developer Portal — Webhooks & Delivery Audit Types
// =============================================================================

export interface WebhookEndpointItem {
  id: string;
  org_id: string;
  space_id?: string;
  name: string;
  url: string;
  events: string[];
  has_signing_secret: boolean;
  description?: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreatedWebhookEndpoint extends WebhookEndpointItem {
  signing_secret?: string;
}

export interface WebhookDeliveryItem {
  id: string;
  org_id: string;
  endpoint_id?: string;
  direction: "outbound" | "inbound" | string;
  source_kind: string;
  source_id?: string;
  event_type: string;
  target_url: string;
  request_headers: Record<string, string>;
  request_body_preview: string;
  response_status: number;
  response_body_preview: string;
  duration_ms: number;
  attempt: number;
  status: "succeeded" | "failed" | string;
  error?: string;
  replayed_from_id?: string;
  created_at: string;
}

// =============================================================================
// Developer Portal — Apps Releases, L3 Probe, ERP, SQPKG Inspect, Extension Scaffold
// =============================================================================

export interface AppReleaseItem {
  id: string;
  app_id: string;
  version: string;
  status: string;
  artifact_sha256?: string;
  artifact_path?: string;
  artifact_payload?: Record<string, unknown>;
  notes?: string;
  created_by?: string;
  created_at: string;
}

export interface ProbeL3HealthResult {
  app_id: string;
  slug: string;
  healthy: boolean;
  status_code: number;
  latency_ms: number;
  upstream_url: string;
  healthcheck_path: string;
  checked_at: string;
  error?: string;
}

export interface TestERPConnectorResult {
  ok: boolean;
  latency_ms: number;
  server_version?: string;
  error?: string;
}

export interface ERPSchemaTable {
  table: string;
  columns: Array<{ name: string; data_type: string; nullable: boolean }>;
}

export interface ERPSchemaResponse {
  connector_id: string;
  slug: string;
  tables: ERPSchemaTable[];
}

export interface SQPKGInspectResult {
  valid: boolean;
  manifest: {
    name: string;
    slug: string;
    version: string;
    description?: string;
    author?: string;
  };
  audit: {
    file_count: number;
    total_bytes: number;
    rejected_files?: string[];
  };
  tables: string[];
  existing_tables: string[];
  skills: string[];
  existing_skills: string[];
  apps: string[];
  existing_apps: string[];
  workflows: string[];
  extra_files: string[];
}

export interface ExtensionScaffoldRequest {
  template: "channel_sidecar" | "declarative_pack" | "mcp_bridge";
  slug?: string;
  name?: string;
  name_zh?: string;
  description?: string;
  endpoint_url?: string;
}

export interface ExtensionScaffoldResponse {
  template: string;
  manifest_json: string;
  validation: {
    valid: boolean;
    errors?: string[];
    warnings?: string[];
  };
  checklist: string[];
}

// =============================================================================
// API Client Object
// =============================================================================

export const apiWorkflowsStudio = {
  // --- Workflows v2 ---
  listWorkflowTemplates: () =>
    requestJSON<{ items: WorkflowTemplate[] }>("/api/v1/workflows/templates"),

  listWorkflowEventCatalog: () =>
    requestJSON<{ items: WorkflowEventCatalogItem[] }>("/api/v1/workflows/events/catalog"),

  dryRunWorkflow: (workflowId: string, body: DryRunWorkflowRequest) =>
    requestJSON<WorkflowRunDetailV2>(
      `/api/v1/workflows/${encodeURIComponent(workflowId)}/dry-run`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  dryRunWorkflowDraft: (spaceSlug: string, body: DryRunDraftRequest) =>
    requestJSON<WorkflowRunDetailV2>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/workflows/dry-run`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  retryWorkflowRun: (runId: string, body: RetryWorkflowRunRequest = {}) =>
    requestJSON<WorkflowRunDetailV2>(`/api/v1/workflow-runs/${encodeURIComponent(runId)}/retry`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  rotateWorkflowWebhook: (workflowId: string) =>
    requestJSON<RotateWorkflowWebhookResult>(
      `/api/v1/workflows/${encodeURIComponent(workflowId)}/webhook/rotate`,
      { method: "POST" },
    ),

  listWorkflowNodeCatalog: async (spaceSlug: string): Promise<WorkflowNodeCatalogItem[]> => {
    const res = await requestJSON<
      { items?: WorkflowNodeCatalogItem[] } | WorkflowNodeCatalogItem[]
    >(`/api/v1/spaces/${encodeURIComponent(spaceSlug)}/workflows/node-catalog`);
    if (Array.isArray(res)) return res;
    return Array.isArray(res?.items) ? res.items : [];
  },

  partialRunWorkflow: (workflowId: string, body: PartialRunRequest) =>
    requestJSON<WorkflowRunDetailV2>(
      `/api/v1/workflows/${encodeURIComponent(workflowId)}/partial-run`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  listWorkflowCredentials: async (spaceSlug: string): Promise<WorkflowCredentialSummary[]> => {
    const res = await requestJSON<
      { items?: WorkflowCredentialSummary[] } | WorkflowCredentialSummary[]
    >(`/api/v1/spaces/${encodeURIComponent(spaceSlug)}/workflow-credentials`);
    if (Array.isArray(res)) return res;
    return Array.isArray(res?.items) ? res.items : [];
  },

  createWorkflowCredential: async (
    spaceSlug: string,
    body: CreateWorkflowCredentialRequest,
  ): Promise<WorkflowCredentialSummary> => {
    const res = await requestJSON<
      { credential?: WorkflowCredentialSummary } & Partial<WorkflowCredentialSummary>
    >(`/api/v1/spaces/${encodeURIComponent(spaceSlug)}/workflow-credentials`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    return (res.credential ?? res) as WorkflowCredentialSummary;
  },

  deleteWorkflowCredential: (credentialId: string) =>
    requestJSON<{ deleted?: string }>(
      `/api/v1/workflow-credentials/${encodeURIComponent(credentialId)}`,
      { method: "DELETE" },
    ),

  // --- PAT / API Tokens ---
  listApiTokens: () => requestJSON<{ items: ApiTokenItem[] }>("/api/v1/auth/api-tokens"),

  fetchApiTokenScopesRaw: () =>
    requestJSON<{
      items?: ApiTokenScopeItem[];
      scopes?: ApiTokenScopeItem[];
    }>("/api/v1/auth/api-tokens/scopes"),

  listApiTokenScopes: async (): Promise<ApiTokenScopeItem[]> => {
    try {
      const res = await apiWorkflowsStudio.fetchApiTokenScopesRaw();
      const list = res.items || res.scopes;
      if (Array.isArray(list) && list.length > 0) return list;
      return FALLBACK_API_TOKEN_SCOPES;
    } catch {
      return FALLBACK_API_TOKEN_SCOPES;
    }
  },

  createApiToken: (body: { name: string; scopes: string[]; expires_in_days?: number }) =>
    requestJSON<CreatedApiTokenResponse>("/api/v1/auth/api-tokens", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  rotateApiToken: <T = CreatedApiTokenResponse>(tokenId: string, expiresInDays?: number) =>
    requestJSON<T>(`/api/v1/auth/api-tokens/${encodeURIComponent(tokenId)}/rotate`, {
      method: "POST",
      ...(expiresInDays !== undefined
        ? { body: JSON.stringify({ expires_in_days: expiresInDays }) }
        : {}),
    }),

  revokeApiToken: (tokenId: string) =>
    requestJSON<{ revoked?: string; id?: string }>(
      `/api/v1/auth/api-tokens/${encodeURIComponent(tokenId)}`,
      { method: "DELETE" },
    ),

  // --- Built-in & External MCP Playground ---
  getMCPCatalog: () => requestJSON<MCPCatalogResponse>("/api/v1/mcp/catalog"),

  callBuiltinMCP: async (method: string, params: Record<string, unknown> = {}) => {
    const started = performance.now();
    const res = await requestJSON<Record<string, unknown>>("/api/v1/mcp", {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method,
        params,
      }),
    });
    return {
      latency_ms: Math.round(performance.now() - started),
      raw: res,
    };
  },

  callExternalMCPTool: (serverId: string, toolName: string, args: Record<string, unknown>) =>
    requestJSON<MCPToolCallResult>(
      `/api/v1/mcp-servers/${encodeURIComponent(serverId)}/tools/call`,
      {
        method: "POST",
        body: JSON.stringify({ tool_name: toolName, arguments: args }),
      },
    ),

  // --- REST API Explorer (OpenAPI) ---
  getOpenAPISpec: () => requestJSON<Record<string, unknown>>("/openapi.json"),

  executeRawAPI: async (
    method: string,
    path: string,
    body?: string,
    extraHeaders?: Record<string, string>,
  ): Promise<{
    status: number;
    statusText: string;
    latency_ms: number;
    headers: Record<string, string>;
    bodyText: string;
  }> => {
    const started = performance.now();
    const headers: Record<string, string> = { ...extraHeaders };
    if (body && body.trim() && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(path, {
      method,
      credentials: "include",
      headers,
      body: method !== "GET" && method !== "HEAD" && body && body.trim() ? body : undefined,
    });
    const hasExplicitAuth = Object.entries(headers).some(
      ([k, v]) => k.toLowerCase() === "authorization" && v.trim().length > 0,
    );
    if (!hasExplicitAuth) {
      notifyUnauthorizedResponse(path, res.status);
    }
    const bodyText = await res.text();
    const respHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      respHeaders[k] = v;
    });
    return {
      status: res.status,
      statusText: res.statusText,
      latency_ms: Math.round(performance.now() - started),
      headers: respHeaders,
      bodyText,
    };
  },

  // --- Outbound Webhooks & Delivery Audit ---
  listWebhookEndpoints: () =>
    requestJSON<{ items: WebhookEndpointItem[] }>("/api/v1/devstudio/webhooks"),

  createWebhookEndpoint: (body: {
    name: string;
    url: string;
    events: string[];
    description?: string;
    space_id?: string;
    enabled?: boolean;
  }) =>
    requestJSON<CreatedWebhookEndpoint>("/api/v1/devstudio/webhooks", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  updateWebhookEndpoint: (
    id: string,
    body: {
      name?: string;
      url?: string;
      events?: string[];
      description?: string;
      enabled?: boolean;
    },
  ) =>
    requestJSON<WebhookEndpointItem>(`/api/v1/devstudio/webhooks/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  deleteWebhookEndpoint: (id: string) =>
    requestJSON<{ deleted: string }>(`/api/v1/devstudio/webhooks/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  rotateWebhookEndpointSecret: (id: string) =>
    requestJSON<CreatedWebhookEndpoint>(
      `/api/v1/devstudio/webhooks/${encodeURIComponent(id)}/rotate-secret`,
      { method: "POST" },
    ),

  testWebhookEndpoint: (id: string, payload?: Record<string, unknown>) =>
    requestJSON<WebhookDeliveryItem>(`/api/v1/devstudio/webhooks/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify(payload ? { payload } : {}),
    }),

  listWebhookDeliveries: (params?: {
    endpoint_id?: string;
    direction?: string;
    status?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.endpoint_id) qs.set("endpoint_id", params.endpoint_id);
    if (params?.direction) qs.set("direction", params.direction);
    if (params?.status) qs.set("status", params.status);
    if (params?.limit) qs.set("limit", String(params.limit));
    const q = qs.toString();
    return requestJSON<{ items: WebhookDeliveryItem[] }>(
      `/api/v1/devstudio/webhook-deliveries${q ? `?${q}` : ""}`,
    );
  },

  replayWebhookDelivery: (deliveryId: string) =>
    requestJSON<WebhookDeliveryItem>(
      `/api/v1/devstudio/webhook-deliveries/${encodeURIComponent(deliveryId)}/replay`,
      { method: "POST" },
    ),

  // --- Apps Lifecycle ---
  deleteApp: (appId: string) =>
    requestJSON<{ deleted: string }>(`/api/v1/apps/${encodeURIComponent(appId)}`, {
      method: "DELETE",
    }),

  listAppReleases: (appId: string) =>
    requestJSON<{ items: AppReleaseItem[] }>(`/api/v1/apps/${encodeURIComponent(appId)}/releases`),

  probeL3Health: (appId: string) =>
    requestJSON<ProbeL3HealthResult>(`/api/v1/apps/${encodeURIComponent(appId)}/probe-l3`, {
      method: "POST",
    }),

  // --- ERP Connector Lifecycle ---
  updateERPConnector: (
    id: string,
    body: {
      name?: string;
      dsn?: string;
      allowed_tables?: string[];
      row_limit?: number;
      timeout_ms?: number;
      enabled?: boolean;
    },
  ) =>
    requestJSON<Record<string, unknown>>(`/api/v1/erp-connectors/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  deleteERPConnector: (id: string) =>
    requestJSON<{ deleted: string }>(`/api/v1/erp-connectors/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  testERPConnector: (id: string) =>
    requestJSON<TestERPConnectorResult>(`/api/v1/erp-connectors/${encodeURIComponent(id)}/test`, {
      method: "POST",
    }),

  inspectERPSchema: (id: string) =>
    requestJSON<ERPSchemaResponse>(`/api/v1/erp-connectors/${encodeURIComponent(id)}/schema`),

  // --- SQPKG Dry-Run Inspect ---
  inspectSQPKG: (spaceSlug: string, archiveBase64: string) =>
    requestJSON<SQPKGInspectResult>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/sqpkg/inspect`,
      {
        method: "POST",
        body: JSON.stringify({ archive_base64: archiveBase64 }),
      },
    ),

  // --- Extension Scaffold ---
  generateExtensionScaffold: (body: ExtensionScaffoldRequest) =>
    requestJSON<ExtensionScaffoldResponse>("/api/v1/extensions/scaffold", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // --- Dify DSL YAML Import ---
  importDifyWorkflow: (spaceSlug: string, body: DifyImportRequest) =>
    requestJSON<DifyImportResponse>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/workflows/import/dify`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  // --- n8n Workflow JSON Import ---
  importN8nWorkflow: (spaceSlug: string, body: N8nImportRequest) =>
    requestJSON<N8nImportResponse>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/workflows/import/n8n`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  // --- Declarative OpenAPI 3.x Tool Preview ---
  previewOpenAPISpec: (spaceSlug: string, body: OpenAPIPreviewRequest) =>
    requestJSON<OpenAPIConnectorPreview>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/workflows/openapi/preview`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),
};
