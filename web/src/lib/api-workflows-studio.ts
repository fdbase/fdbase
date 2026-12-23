import { ApiError } from "@/lib/http";
import type { WorkflowNodeRunDetail, WorkflowRunDetail } from "@/lib/api-ops";
import type { WorkflowStep, WorkflowTriggerType } from "@/types";

async function requestWSJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });

  if (!res.ok) {
    const rawText = await res.text().catch(() => "");
    let message = rawText.trim() || `HTTP ${res.status}`;
    let detail: string | undefined;
    try {
      const parsed = JSON.parse(rawText) as {
        detail?: string;
        title?: string;
        message?: string;
        error?: string;
        errors?: Array<{ message?: string }>;
      };
      detail = parsed.detail || parsed.errors?.[0]?.message || parsed.message || parsed.error;
      message = detail || parsed.title || `HTTP ${res.status}`;
    } catch {
      // Keep raw text fallback
    }
    throw new ApiError(res.status, message, detail);
  }

  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text.trim()) return undefined as T;
  return JSON.parse(text) as T;
}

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
}

export interface DryRunDraftRequest {
  name?: string;
  trigger_type?: WorkflowTriggerType;
  trigger_config?: Record<string, unknown>;
  steps: WorkflowStepPayload[];
  trigger_event?: Record<string, unknown>;
}

export interface RetryWorkflowRunRequest {
  from_step_index?: number;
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
    requestWSJSON<{ items: WorkflowTemplate[] }>("/api/v1/workflows/templates"),

  listWorkflowEventCatalog: () =>
    requestWSJSON<{ items: WorkflowEventCatalogItem[] }>("/api/v1/workflows/events/catalog"),

  dryRunWorkflow: (workflowId: string, body: DryRunWorkflowRequest) =>
    requestWSJSON<WorkflowRunDetailV2>(
      `/api/v1/workflows/${encodeURIComponent(workflowId)}/dry-run`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  dryRunWorkflowDraft: (spaceSlug: string, body: DryRunDraftRequest) =>
    requestWSJSON<WorkflowRunDetailV2>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/workflows/dry-run`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  retryWorkflowRun: (runId: string, body: RetryWorkflowRunRequest = {}) =>
    requestWSJSON<WorkflowRunDetailV2>(`/api/v1/workflow-runs/${encodeURIComponent(runId)}/retry`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  rotateWorkflowWebhook: (workflowId: string) =>
    requestWSJSON<RotateWorkflowWebhookResult>(
      `/api/v1/workflows/${encodeURIComponent(workflowId)}/webhook/rotate`,
      { method: "POST" },
    ),

  // --- PAT / API Tokens ---
  listApiTokens: () => requestWSJSON<{ items: ApiTokenItem[] }>("/api/v1/auth/api-tokens"),

  listApiTokenScopes: async (): Promise<ApiTokenScopeItem[]> => {
    try {
      const res = await requestWSJSON<{
        items?: ApiTokenScopeItem[];
        scopes?: ApiTokenScopeItem[];
      }>("/api/v1/auth/api-tokens/scopes");
      const list = res.items || res.scopes;
      if (Array.isArray(list) && list.length > 0) return list;
      return FALLBACK_API_TOKEN_SCOPES;
    } catch {
      return FALLBACK_API_TOKEN_SCOPES;
    }
  },

  createApiToken: (body: { name: string; scopes: string[]; expires_in_days?: number }) =>
    requestWSJSON<CreatedApiTokenResponse>("/api/v1/auth/api-tokens", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  rotateApiToken: (tokenId: string) =>
    requestWSJSON<CreatedApiTokenResponse>(
      `/api/v1/auth/api-tokens/${encodeURIComponent(tokenId)}/rotate`,
      { method: "POST" },
    ),

  revokeApiToken: (tokenId: string) =>
    requestWSJSON<{ revoked?: string; id?: string }>(
      `/api/v1/auth/api-tokens/${encodeURIComponent(tokenId)}`,
      { method: "DELETE" },
    ),

  // --- Built-in & External MCP Playground ---
  getMCPCatalog: () => requestWSJSON<MCPCatalogResponse>("/api/v1/mcp/catalog"),

  callBuiltinMCP: async (method: string, params: Record<string, unknown> = {}) => {
    const started = performance.now();
    const res = await requestWSJSON<Record<string, unknown>>("/api/v1/mcp", {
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
    requestWSJSON<MCPToolCallResult>(
      `/api/v1/mcp-servers/${encodeURIComponent(serverId)}/tools/call`,
      {
        method: "POST",
        body: JSON.stringify({ tool_name: toolName, arguments: args }),
      },
    ),

  // --- REST API Explorer (OpenAPI) ---
  getOpenAPISpec: () => requestWSJSON<Record<string, unknown>>("/openapi.json"),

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
    requestWSJSON<{ items: WebhookEndpointItem[] }>("/api/v1/devstudio/webhooks"),

  createWebhookEndpoint: (body: {
    name: string;
    url: string;
    events: string[];
    description?: string;
    space_id?: string;
    enabled?: boolean;
  }) =>
    requestWSJSON<CreatedWebhookEndpoint>("/api/v1/devstudio/webhooks", {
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
    requestWSJSON<WebhookEndpointItem>(`/api/v1/devstudio/webhooks/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  deleteWebhookEndpoint: (id: string) =>
    requestWSJSON<{ deleted: string }>(`/api/v1/devstudio/webhooks/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  rotateWebhookEndpointSecret: (id: string) =>
    requestWSJSON<CreatedWebhookEndpoint>(
      `/api/v1/devstudio/webhooks/${encodeURIComponent(id)}/rotate-secret`,
      { method: "POST" },
    ),

  testWebhookEndpoint: (id: string, payload?: Record<string, unknown>) =>
    requestWSJSON<WebhookDeliveryItem>(
      `/api/v1/devstudio/webhooks/${encodeURIComponent(id)}/test`,
      {
        method: "POST",
        body: JSON.stringify(payload ? { payload } : {}),
      },
    ),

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
    return requestWSJSON<{ items: WebhookDeliveryItem[] }>(
      `/api/v1/devstudio/webhook-deliveries${q ? `?${q}` : ""}`,
    );
  },

  replayWebhookDelivery: (deliveryId: string) =>
    requestWSJSON<WebhookDeliveryItem>(
      `/api/v1/devstudio/webhook-deliveries/${encodeURIComponent(deliveryId)}/replay`,
      { method: "POST" },
    ),

  // --- Apps Lifecycle ---
  deleteApp: (appId: string) =>
    requestWSJSON<{ deleted: string }>(`/api/v1/apps/${encodeURIComponent(appId)}`, {
      method: "DELETE",
    }),

  listAppReleases: (appId: string) =>
    requestWSJSON<{ items: AppReleaseItem[] }>(
      `/api/v1/apps/${encodeURIComponent(appId)}/releases`,
    ),

  probeL3Health: (appId: string) =>
    requestWSJSON<ProbeL3HealthResult>(`/api/v1/apps/${encodeURIComponent(appId)}/probe-l3`, {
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
    requestWSJSON<Record<string, unknown>>(`/api/v1/erp-connectors/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  deleteERPConnector: (id: string) =>
    requestWSJSON<{ deleted: string }>(`/api/v1/erp-connectors/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  testERPConnector: (id: string) =>
    requestWSJSON<TestERPConnectorResult>(`/api/v1/erp-connectors/${encodeURIComponent(id)}/test`, {
      method: "POST",
    }),

  inspectERPSchema: (id: string) =>
    requestWSJSON<ERPSchemaResponse>(`/api/v1/erp-connectors/${encodeURIComponent(id)}/schema`),

  // --- SQPKG Dry-Run Inspect ---
  inspectSQPKG: (spaceSlug: string, archiveBase64: string) =>
    requestWSJSON<SQPKGInspectResult>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/sqpkg/inspect`,
      {
        method: "POST",
        body: JSON.stringify({ archive_base64: archiveBase64 }),
      },
    ),

  // --- Extension Scaffold ---
  generateExtensionScaffold: (body: ExtensionScaffoldRequest) =>
    requestWSJSON<ExtensionScaffoldResponse>("/api/v1/extensions/scaffold", {
      method: "POST",
      body: JSON.stringify(body),
    }),
};
