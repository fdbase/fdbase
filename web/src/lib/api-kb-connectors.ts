import { type ApiRequestOptions, requestJSON, signalInit } from "./http.ts";

export type KBConnectorSyncMode = "mirror_index" | "federated_live";
export type KBConnectorACLMirrorMode = "intersection" | "space_only" | "strict_external";
export type KBConnectorStatus =
  | "pending"
  | "ready"
  | "syncing"
  | "error"
  | "paused"
  | "reauth_required";

export interface KBConnectorBinding {
  id: string;
  org_id: string;
  space_id: string;
  space_slug?: string;
  plugin_slug: string;
  name: string;
  root_ref: string;
  sync_mode: KBConnectorSyncMode;
  schedule_cron: string;
  sync_cursor: string;
  acl_mirror_mode: KBConnectorACLMirrorMode;
  egress_domains: string[];
  config: Record<string, unknown>;
  has_credentials: boolean;
  secret_keys?: string[];
  status: KBConnectorStatus;
  last_synced_at?: string;
  last_error?: string;
  created_by?: string;
  created_at: string;
  updated_at: string;
}

export interface AvailableKBConnector {
  plugin_slug: string;
  version?: string;
  name?: Record<string, string>;
  description?: Record<string, string>;
  egress_domains?: string[];
  config_schema?: Record<string, unknown>;
  connected: boolean;
}

export interface ListKBConnectorsResponse {
  items: KBConnectorBinding[];
  available: AvailableKBConnector[];
}

export interface CreateKBConnectorInput {
  plugin_slug: string;
  name: string;
  root_ref: string;
  sync_mode?: KBConnectorSyncMode;
  schedule_cron?: string;
  acl_mirror_mode?: KBConnectorACLMirrorMode;
  egress_domains?: string[];
  config?: Record<string, unknown>;
  secrets?: Record<string, string>;
}

export interface UpdateKBConnectorInput {
  name?: string;
  root_ref?: string;
  sync_mode?: KBConnectorSyncMode;
  schedule_cron?: string;
  acl_mirror_mode?: KBConnectorACLMirrorMode;
  egress_domains?: string[];
  config?: Record<string, unknown>;
  secrets?: Record<string, string>;
  status?: "pending" | "ready" | "paused" | "reauth_required";
}

export interface KBConnectorSyncStats {
  upserted: number;
  deleted: number;
  attachments_stored: number;
  pages_fetched: number;
  total_bytes: number;
}

export interface KBConnectorSyncRun {
  id: string;
  org_id: string;
  binding_id: string;
  trigger: string;
  status: string;
  stats: KBConnectorSyncStats;
  error?: string;
  started_at: string;
  finished_at?: string;
}

export interface KBConnectorProbeResult {
  ok: boolean;
  status: string;
  reauth_required?: boolean;
  rate_limit_remaining?: number;
  rate_limit_reset_at?: string;
  webhook_active?: boolean;
  message?: string;
  checked_at: string;
}

export interface KBConnectorPreset {
  pluginSlug: string;
  labelEn: string;
  labelZh: string;
  rootPlaceholderEn: string;
  rootPlaceholderZh: string;
  secretKey: string;
  secretLabelEn: string;
  secretLabelZh: string;
  defaultEgressDomains: ReadonlyArray<string>;
}

export const KB_CONNECTOR_PRESETS: ReadonlyArray<KBConnectorPreset> = [
  {
    pluginSlug: "ext-conn-feishu-docs",
    labelEn: "Feishu Docs & Wiki",
    labelZh: "飞书云文档 / 知识库",
    rootPlaceholderEn: "Wiki Space ID (e.g. 7289103849102)",
    rootPlaceholderZh: "知识库空间 ID（如 7289103849102）",
    secretKey: "app_secret",
    secretLabelEn: "App Secret",
    secretLabelZh: "应用密钥（App Secret）",
    defaultEgressDomains: ["open.feishu.cn", "open.larksuite.com"],
  },
  {
    pluginSlug: "ext-conn-notion",
    labelEn: "Notion Pages & Databases",
    labelZh: "Notion 页面与数据库",
    rootPlaceholderEn: "Root Page or Workspace ID",
    rootPlaceholderZh: "根页面或工作区标识",
    secretKey: "integration_token",
    secretLabelEn: "Integration Token",
    secretLabelZh: "集成访问令牌",
    defaultEgressDomains: ["api.notion.com", "prod-files-secure.s3.us-west-2.amazonaws.com"],
  },
  {
    pluginSlug: "ext-conn-confluence",
    labelEn: "Confluence Cloud / DC",
    labelZh: "Confluence 知识空间",
    rootPlaceholderEn: "Confluence Space Key (e.g. ENG)",
    rootPlaceholderZh: "Confluence 空间键（如 ENG）",
    secretKey: "api_token",
    secretLabelEn: "API Token / PAT",
    secretLabelZh: "API 令牌 / 个人访问令牌",
    defaultEgressDomains: ["*.atlassian.net", "api.atlassian.com"],
  },
];

export type ConnectorStatusBadgeTone = "success" | "info" | "warning" | "destructive" | "neutral";

export function resolveConnectorStatusTone(status?: string): ConnectorStatusBadgeTone {
  switch (status) {
    case "ready":
      return "success";
    case "syncing":
      return "info";
    case "reauth_required":
    case "paused":
      return "warning";
    case "error":
      return "destructive";
    default:
      return "neutral";
  }
}

export function findConnectorPreset(pluginSlug: string): KBConnectorPreset | undefined {
  return KB_CONNECTOR_PRESETS.find((p) => p.pluginSlug === pluginSlug);
}

export function parseEgressDomainsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const cleaned = part.trim().toLowerCase().replace(/\.+$/, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function buildCreateConnectorPayload(fields: {
  pluginSlug: string;
  name: string;
  rootRef: string;
  syncMode: KBConnectorSyncMode;
  aclMirrorMode: KBConnectorACLMirrorMode;
  scheduleCron?: string;
  egressRaw?: string;
  secretKey: string;
  secretValue: string;
  extraConfig?: Record<string, unknown>;
}): CreateKBConnectorInput | null {
  const pluginSlug = fields.pluginSlug.trim();
  const name = fields.name.trim();
  const rootRef = fields.rootRef.trim();
  if (!pluginSlug || !name || !rootRef) return null;

  const egress = fields.egressRaw ? parseEgressDomainsInput(fields.egressRaw) : [];
  const secrets: Record<string, string> = {};
  if (fields.secretKey.trim() && fields.secretValue.trim()) {
    secrets[fields.secretKey.trim()] = fields.secretValue.trim();
  }

  return {
    plugin_slug: pluginSlug,
    name,
    root_ref: rootRef,
    sync_mode: fields.syncMode,
    acl_mirror_mode: fields.aclMirrorMode,
    ...(fields.scheduleCron?.trim() ? { schedule_cron: fields.scheduleCron.trim() } : {}),
    ...(egress.length > 0 ? { egress_domains: egress } : {}),
    ...(fields.extraConfig && Object.keys(fields.extraConfig).length > 0
      ? { config: fields.extraConfig }
      : {}),
    ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
  };
}

export const apiKbConnectors = {
  async list(spaceSlug: string, options?: ApiRequestOptions): Promise<ListKBConnectorsResponse> {
    const data = await requestJSON<Partial<ListKBConnectorsResponse>>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/kb/connectors`,
      signalInit(options),
      options,
    );
    return {
      items: Array.isArray(data?.items) ? data.items : [],
      available: Array.isArray(data?.available) ? data.available : [],
    };
  },

  create(
    spaceSlug: string,
    payload: CreateKBConnectorInput,
    options?: ApiRequestOptions,
  ): Promise<KBConnectorBinding> {
    return requestJSON<KBConnectorBinding>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/kb/connectors`,
      {
        method: "POST",
        body: JSON.stringify(payload),
        ...signalInit(options),
      },
      options,
    );
  },

  update(
    spaceSlug: string,
    id: string,
    payload: UpdateKBConnectorInput,
    options?: ApiRequestOptions,
  ): Promise<KBConnectorBinding> {
    return requestJSON<KBConnectorBinding>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/kb/connectors/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(payload),
        ...signalInit(options),
      },
      options,
    );
  },

  remove(spaceSlug: string, id: string, options?: ApiRequestOptions): Promise<{ deleted: string }> {
    return requestJSON<{ deleted: string }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/kb/connectors/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
        ...signalInit(options),
      },
      options,
    );
  },

  sync(
    spaceSlug: string,
    id: string,
    trigger: "initial" | "manual" | "schedule" | "webhook" = "manual",
    options?: ApiRequestOptions,
  ): Promise<KBConnectorSyncRun> {
    return requestJSON<KBConnectorSyncRun>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/kb/connectors/${encodeURIComponent(id)}/sync`,
      {
        method: "POST",
        body: JSON.stringify({ trigger }),
        ...signalInit(options),
      },
      options,
    );
  },

  probe(
    spaceSlug: string,
    id: string,
    options?: ApiRequestOptions,
  ): Promise<KBConnectorProbeResult> {
    return requestJSON<KBConnectorProbeResult>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/kb/connectors/${encodeURIComponent(id)}/probe`,
      {
        method: "POST",
        ...signalInit(options),
      },
      options,
    );
  },

  async listRuns(
    spaceSlug: string,
    id: string,
    limit = 20,
    options?: ApiRequestOptions,
  ): Promise<KBConnectorSyncRun[]> {
    const res = await requestJSON<{ items?: KBConnectorSyncRun[] }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/kb/connectors/${encodeURIComponent(id)}/runs?limit=${encodeURIComponent(String(limit))}`,
      signalInit(options),
      options,
    );
    return Array.isArray(res?.items) ? res.items : [];
  },
};
