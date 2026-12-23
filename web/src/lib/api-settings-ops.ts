import { ApiError } from "@/lib/http";

async function requestControlPlaneJSON<T>(url: string, init?: RequestInit): Promise<T> {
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

// --- Gateway Provider Test, Alias Probe, ASR Test & Usage ---

export interface ProviderTestResult {
  ok: boolean;
  latency_ms: number;
  status_code: number;
  models_sample: string[];
  message: string;
}

export interface AliasProbeHopResult {
  hop_index: number;
  role: "primary" | "fallback" | string;
  provider_id?: string;
  provider_name?: string;
  model: string;
  ok: boolean;
  latency_ms: number;
  status_code?: number;
  error_code?: string;
  message?: string;
}

export interface ProbeAliasResult {
  alias: string;
  ok: boolean;
  reachable_count: number;
  total_hops: number;
  total_latency_ms: number;
  routing_strategy: string;
  hops: AliasProbeHopResult[];
}

export interface MeetingASRTestResult {
  ok: boolean;
  configured: boolean;
  source: string;
  provider_name?: string;
  model?: string;
  latency_ms: number;
  text_preview?: string;
  error?: string;
  hint?: string;
}

export interface DailyUsagePoint {
  date: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  total_tokens: number;
  cost_micros: number;
  cost_cents: number;
  cache_saved_cents: number;
}

export interface AliasTodayUsage {
  alias: string;
  requests: number;
  total_tokens: number;
  cost_micros: number;
  daily_budget_micros?: number | null;
  pricing_currency?: string;
}

export interface UsageSummaryExtended {
  org_id: string;
  base_currency: string;
  days: number;
  total_requests: number;
  total_prompt_tokens: number;
  total_completion_tokens: number;
  total_cached_tokens: number;
  total_reasoning_tokens?: number;
  total_tokens: number;
  total_cost_micros?: number;
  total_cost_cents: number;
  cache_saved_cents: number;
  by_space: Array<{
    space_id: string;
    requests: number;
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    total_tokens: number;
    cost_micros?: number;
    cost_cents: number;
    cache_saved_cents: number;
  }>;
  by_model: Array<{
    model: string;
    original_currency: string;
    requests: number;
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    total_tokens: number;
    cost_micros?: number;
    cost_cents: number;
    cache_saved_cents: number;
  }>;
  by_currency: Array<{
    original_currency: string;
    requests: number;
    total_tokens: number;
    cost_micros?: number;
    cost_cents: number;
  }>;
  daily_series?: DailyUsagePoint[];
  by_alias_today?: AliasTodayUsage[];
}

// --- Team, Roles, Org Sessions, Space Grants & OIDC Discovery ---

export interface OrgSessionItem {
  id: string;
  user_id: string;
  username: string;
  display_name: string;
  email?: string;
  role: string;
  ip_addr: string;
  user_agent: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  current: boolean;
  client_kind?: string;
  client_label?: string;
}

export interface OIDCDiscoveryTestResult {
  ok: boolean;
  latency_ms: number;
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  jwks_uri?: string;
  userinfo_endpoint?: string;
  jwks_key_count: number;
  pkce_s256_supported: boolean;
  error?: string;
}

export interface APITokenScopeItem {
  scope: string;
  label: string;
  label_zh: string;
  description: string;
  description_zh: string;
}

// --- Channel Diagnostics ---

export interface ChannelDiagnosticCheck {
  key: string;
  ok: boolean;
  detail?: string;
}

export interface ChannelDiagnosticSnapshot {
  ok: boolean;
  status: string;
  connected?: boolean;
  latency_ms?: number;
  detail?: string;
  driver?: string;
  transport?: string;
  checked_at?: string;
  checks?: ChannelDiagnosticCheck[];
}

// --- Ops Jobs (normalized from platformjobs.QueueStats) ---

export interface RawOpsQueueStats {
  queue?: string;
  pending: number;
  running: number;
  retryable: number;
  completed: number;
  discarded: number;
  total: number;
}

export interface OpsJobRow {
  id: string;
  queue: string;
  kind: string;
  state: string;
  attempt: number;
  max_attempts: number;
  last_error?: string;
  created_at?: string;
  updated_at?: string;
}

export interface NormalizedOpsJobsSnapshot {
  worker_id: string;
  channel: string;
  connected: boolean;
  queues: Record<string, RawOpsQueueStats>;
  total: RawOpsQueueStats;
  collected_at?: string;
  jobs: OpsJobRow[];
}

// --- Audit Logs ---

export interface AuditLogItem {
  id: number;
  created_at: string;
  org_id: string;
  space_id?: string;
  actor_type: string;
  actor_id: string;
  actor_name?: string;
  actor_username?: string;
  action: string;
  target_type?: string;
  target_id?: string;
  impact_metrics?: Record<string, unknown>;
  detail?: Record<string, unknown>;
  ip_addr?: string;
}

export interface AuditLogListResult {
  items: AuditLogItem[];
  next_cursor?: string;
  has_more: boolean;
  total_estimate: number;
  action_facets: string[];
}

export interface AuditLogQueryParams {
  from?: string;
  to?: string;
  actor_id?: string;
  actor_type?: string;
  action?: string;
  target_type?: string;
  q?: string;
  limit?: number;
  cursor?: string;
}

// --- Health Overview & Diagnostics Snapshot ---

export interface OpsHealthOverview {
  overall_status: "healthy" | "degraded" | "critical" | string;
  collected_at: string;
  database: {
    configured: boolean;
    connected: boolean;
    latency_ms: number;
    pg_version?: string;
    acquired_conns: number;
    idle_conns: number;
    max_conns: number;
    error?: string;
  };
  storage: {
    data_dir?: string;
    total_bytes: number;
    used_bytes: number;
    free_bytes: number;
    used_percent: number;
    status: "ok" | "warning" | "critical" | "unknown" | string;
    backups_bytes: number;
    backups_count: number;
    error?: string;
  };
  runtime: {
    version: string;
    go_version: string;
    goroutines: number;
    heap_alloc_mb: number;
    sys_mb: number;
    num_gc: number;
    memory_budget_mb?: number;
    memory_used_mb?: number;
  };
  security: {
    auth_enabled: boolean;
    master_key_present: boolean;
    master_key_mode?: string;
    master_key_secure: boolean;
    process_uid: number;
    non_root: boolean;
  };
  subsystems: {
    gateway_providers_total: number;
    gateway_providers_healthy: number;
    gateway_providers_enabled: number;
    channels_total: number;
    channels_enabled: number;
    channels_connected: number;
    asr_configured: boolean;
    asr_source: string;
    asr_model?: string;
    jobs_connected: boolean;
    jobs_pending: number;
    jobs_running: number;
    jobs_discarded: number;
    ha_enabled: boolean;
    ha_nodes_online: number;
    netmesh_status: string;
  };
}

function toSafeNum(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function normalizeQueueStats(raw: unknown, fallbackQueue?: string): RawOpsQueueStats {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const n = Math.max(0, raw);
    return {
      queue: fallbackQueue,
      pending: n,
      running: 0,
      retryable: 0,
      completed: 0,
      discarded: 0,
      total: n,
    };
  }
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pending = toSafeNum(obj.pending);
  const running = toSafeNum(obj.running);
  const retryable = toSafeNum(obj.retryable);
  const completed = toSafeNum(obj.completed);
  const discarded = toSafeNum(obj.discarded);
  const total =
    obj.total !== undefined
      ? toSafeNum(obj.total)
      : pending + running + retryable + completed + discarded;
  return {
    queue: typeof obj.queue === "string" ? obj.queue : fallbackQueue,
    pending,
    running,
    retryable,
    completed,
    discarded,
    total,
  };
}

function buildAuditQueryString(params: AuditLogQueryParams): string {
  const qs = new URLSearchParams();
  if (params.from) qs.set("from", params.from);
  if (params.to) qs.set("to", params.to);
  if (params.actor_id) qs.set("actor_id", params.actor_id);
  if (params.actor_type) qs.set("actor_type", params.actor_type);
  if (params.action) qs.set("action", params.action);
  if (params.target_type) qs.set("target_type", params.target_type);
  if (params.q) qs.set("q", params.q);
  if (params.limit) qs.set("limit", String(params.limit));
  if (params.cursor) qs.set("cursor", params.cursor);
  return qs.toString();
}

export const apiSettingsOps = {
  testGatewayProvider(providerId: string): Promise<ProviderTestResult> {
    return requestControlPlaneJSON<ProviderTestResult>(
      `/api/v1/gateway/providers/${encodeURIComponent(providerId)}/test`,
      { method: "POST" },
    );
  },

  probeGatewayAlias(alias: string): Promise<ProbeAliasResult> {
    return requestControlPlaneJSON<ProbeAliasResult>(
      `/api/v1/gateway/aliases/${encodeURIComponent(alias)}/probe`,
      { method: "POST" },
    );
  },

  testMeetingASR(): Promise<MeetingASRTestResult> {
    return requestControlPlaneJSON<MeetingASRTestResult>("/api/v1/meetings/asr/test", {
      method: "POST",
    });
  },

  getUsageSummaryExtended(days: number): Promise<UsageSummaryExtended> {
    return requestControlPlaneJSON<UsageSummaryExtended>(
      `/api/v1/gateway/usage/summary?days=${encodeURIComponent(String(days))}`,
    );
  },

  updateUserRole(
    userId: string,
    role: "owner" | "admin" | "fde" | "member",
  ): Promise<{ ok: boolean; user: { id: string; role: string } }> {
    return requestControlPlaneJSON(`/api/v1/users/${encodeURIComponent(userId)}/role`, {
      method: "PATCH",
      body: JSON.stringify({ role }),
    });
  },

  async listUserSessions(userId: string): Promise<OrgSessionItem[]> {
    const res = await requestControlPlaneJSON<{ items?: OrgSessionItem[] }>(
      `/api/v1/users/${encodeURIComponent(userId)}/sessions`,
    );
    return Array.isArray(res?.items) ? res.items : [];
  },

  async listOrgSessions(limit = 100): Promise<OrgSessionItem[]> {
    const res = await requestControlPlaneJSON<{ items?: OrgSessionItem[] }>(
      `/api/v1/ops/sessions?limit=${encodeURIComponent(String(limit))}`,
    );
    return Array.isArray(res?.items) ? res.items : [];
  },

  revokeAllUserSessions(
    userId: string,
    revokeTokensAndNodes = false,
  ): Promise<{ ok: boolean; revoked_sessions: number }> {
    return requestControlPlaneJSON(
      `/api/v1/users/${encodeURIComponent(userId)}/sessions/revoke-all`,
      {
        method: "POST",
        body: JSON.stringify({ revoke_tokens_and_nodes: revokeTokensAndNodes }),
      },
    );
  },

  deleteSpaceGrant(spaceSlug: string, subjectType: string, subjectId: string): Promise<void> {
    const qs = new URLSearchParams({
      subject_type: subjectType || "user",
      subject_id: subjectId,
    });
    return requestControlPlaneJSON<void>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/grants?${qs.toString()}`,
      { method: "DELETE" },
    );
  },

  testOIDCProvider(issuerUrl: string): Promise<OIDCDiscoveryTestResult> {
    return requestControlPlaneJSON<OIDCDiscoveryTestResult>("/api/v1/auth/oidc/providers/test", {
      method: "POST",
      body: JSON.stringify({ issuer_url: issuerUrl }),
    });
  },

  async listAPITokenScopes(): Promise<APITokenScopeItem[]> {
    const res = await requestControlPlaneJSON<{ items?: APITokenScopeItem[] }>(
      "/api/v1/auth/api-tokens/scopes",
    );
    return Array.isArray(res?.items) ? res.items : [];
  },

  rotateAPIToken(
    tokenId: string,
    expiresInDays?: number,
  ): Promise<{
    token: {
      id: string;
      name: string;
      token_prefix: string;
      scopes?: string[];
      created_at?: string;
      expires_at?: string | null;
      last_used_at?: string | null;
    };
    raw_token: string;
  }> {
    return requestControlPlaneJSON(
      `/api/v1/auth/api-tokens/${encodeURIComponent(tokenId)}/rotate`,
      {
        method: "POST",
        body: JSON.stringify(expiresInDays ? { expires_in_days: expiresInDays } : {}),
      },
    );
  },

  async listOpsJobsNormalized(params?: {
    queue?: string;
    state?: string;
    limit?: number;
  }): Promise<NormalizedOpsJobsSnapshot> {
    const qs = new URLSearchParams();
    if (params?.queue) qs.set("queue", params.queue);
    if (params?.state) qs.set("state", params.state);
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const raw = await requestControlPlaneJSON<Record<string, unknown>>(`/api/v1/ops/jobs${suffix}`);
    const rawQueues =
      raw?.queues && typeof raw.queues === "object" ? (raw.queues as Record<string, unknown>) : {};
    const queues: Record<string, RawOpsQueueStats> = {};
    for (const [k, v] of Object.entries(rawQueues)) {
      queues[k] = normalizeQueueStats(v, k);
    }
    const total = normalizeQueueStats(raw?.total);
    const jobs = Array.isArray(raw?.jobs) ? (raw.jobs as OpsJobRow[]) : [];
    return {
      worker_id: typeof raw?.worker_id === "string" ? raw.worker_id : "",
      channel: typeof raw?.channel === "string" ? raw.channel : "",
      connected: Boolean(raw?.connected),
      queues,
      total,
      collected_at: typeof raw?.collected_at === "string" ? raw.collected_at : undefined,
      jobs,
    };
  },

  deleteBackup(backupId: string): Promise<{ deleted: string }> {
    return requestControlPlaneJSON<{ deleted: string }>(
      `/api/v1/ops/backups/${encodeURIComponent(backupId)}`,
      { method: "DELETE" },
    );
  },

  listAuditLogs(params: AuditLogQueryParams = {}): Promise<AuditLogListResult> {
    const q = buildAuditQueryString(params);
    return requestControlPlaneJSON<AuditLogListResult>(`/api/v1/ops/audit-logs${q ? `?${q}` : ""}`);
  },

  async exportAuditLogs(
    format: "csv" | "json",
    params: AuditLogQueryParams = {},
  ): Promise<{ blob: Blob; filename: string }> {
    const qs = new URLSearchParams(buildAuditQueryString(params));
    qs.set("format", format);
    const res = await fetch(`/api/v1/ops/audit-logs/export?${qs.toString()}`, {
      credentials: "include",
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new ApiError(res.status, text || `HTTP ${res.status}`);
    }
    const cd = res.headers.get("Content-Disposition") || "";
    const match = /filename="?([^";]+)"?/i.exec(cd);
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = match?.[1] || `fdbase-audit-logs-${stamp}.${format}`;
    return { blob: await res.blob(), filename };
  },

  getOpsHealthOverview(): Promise<OpsHealthOverview> {
    return requestControlPlaneJSON<OpsHealthOverview>("/api/v1/ops/health-overview");
  },

  getOpsDiagnosticsSnapshot(): Promise<Record<string, unknown>> {
    return requestControlPlaneJSON<Record<string, unknown>>("/api/v1/ops/diagnostics-snapshot");
  },
};

/** Helper to localize RBAC role labels cleanly without raw English slugs leaking into Chinese UI. */
export function formatRoleLabel(role: string, isZh: boolean): string {
  switch (role.toLowerCase()) {
    case "owner":
      return isZh ? "所有者" : "Owner";
    case "admin":
      return isZh ? "管理员" : "Admin";
    case "fde":
      return isZh ? "应用工程师" : "FDE";
    case "member":
      return isZh ? "成员" : "Member";
    default:
      return role;
  }
}

/** Helper to localize node/cluster status labels cleanly. */
export function formatStatusLabel(status: string, isZh: boolean): string {
  switch (status.toLowerCase()) {
    case "online":
      return isZh ? "在线" : "Online";
    case "offline":
      return isZh ? "离线" : "Offline";
    case "healthy":
      return isZh ? "健康" : "Healthy";
    case "degraded":
      return isZh ? "降级" : "Degraded";
    case "critical":
    case "unhealthy":
      return isZh ? "异常" : "Critical";
    case "pending":
      return isZh ? "等待中" : "Pending";
    case "running":
      return isZh ? "运行中" : "Running";
    case "retryable":
      return isZh ? "待重试" : "Retryable";
    case "completed":
      return isZh ? "已完成" : "Completed";
    case "discarded":
    case "failed":
    case "dead":
      return isZh ? "已丢弃" : "Discarded";
    default:
      return status;
  }
}
