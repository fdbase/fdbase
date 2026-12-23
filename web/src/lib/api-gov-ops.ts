import { ApiError } from "@/lib/http";

async function requestGovOpsJSON<T>(url: string, init?: RequestInit): Promise<T> {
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
      // keep raw text fallback
    }
    throw new ApiError(res.status, message, detail);
  }

  if (res.status === 204) return undefined as T;
  const text = await res.text();
  if (!text.trim()) return undefined as T;
  return JSON.parse(text) as T;
}

// --- Approvals V2 ---

export type ApprovalRiskTier = "low" | "medium" | "high" | "critical";
export type ApprovalStatusValue = "pending" | "approved" | "rejected" | "expired" | "cancelled";

export interface EnrichedApprovalItem {
  id: string;
  org_id?: string;
  space_id?: string;
  space_slug?: string;
  conversation_id?: string | null;
  run_id?: string | null;
  kind: string;
  status: ApprovalStatusValue;
  title?: string;
  risk_level?: ApprovalRiskTier;
  context_summary: Record<string, unknown>;
  payload?: Record<string, unknown>;
  requested_by?: string | null;
  requested_by_name?: string;
  decided_by?: string | null;
  decided_by_name?: string;
  decision_note?: string;
  decided_at?: string | null;
  expires_at?: string | null;
  sla_remaining_sec?: number | null;
  is_expiring_soon?: boolean;
  is_overdue?: boolean;
  can_decide?: boolean;
  can_cancel?: boolean;
  created_at: string;
  updated_at?: string;
}

export interface ApprovalCountsSummary {
  pending: number;
  approved: number;
  rejected: number;
  expired: number;
  cancelled: number;
  total: number;
  expiring_soon: number;
  overdue: number;
}

export interface ListApprovalsV2Response {
  items: EnrichedApprovalItem[];
  total: number;
  counts: ApprovalCountsSummary;
  can_decide: boolean;
}

export interface StagedBatchInboxItem {
  id: string;
  table_id: string;
  table_name: string;
  table_slug: string;
  space_id: string;
  space_slug: string;
  summary_text: string;
  extract_mode: string;
  row_count: number;
  created_at: string;
  expires_at: string;
  uri: string;
}

export interface ApprovalInboxSummaryResponse {
  counts: ApprovalCountsSummary;
  staged_batches: StagedBatchInboxItem[];
  can_decide: boolean;
}

export interface ApprovalTimelineEvent {
  id: number;
  action: string;
  actor_type: string;
  actor_id: string;
  actor_name?: string;
  detail?: Record<string, unknown>;
  created_at: string;
}

// --- Dashboard V2 ---

export interface DailyMetricPoint {
  date: string;
  cost_cents: number;
  cache_saved_cents: number;
  total_tokens: number;
  requests: number;
  documents_processed: number;
  approvals_decided: number;
  security_events: number;
}

export interface MetricDeltas {
  total_cost_pct?: number;
  total_tokens_pct?: number;
  cache_saved_pct?: number;
  documents_pct?: number;
  risks_blocked_pct?: number;
  approvals_pct?: number;
  hours_saved_pct?: number;
  security_events_pct?: number;
}

export interface DashboardSpaceCostItem {
  space_id: string;
  space_slug: string;
  space_name: string;
  local_only?: boolean;
  requests: number;
  total_tokens: number;
  cost_cents: number;
  cache_saved_cents: number;
}

export interface DashboardModelCostItem {
  model: string;
  original_currency?: string;
  is_local?: boolean;
  requests: number;
  total_tokens: number;
  cost_cents: number;
  cache_saved_cents: number;
}

export interface DashboardDualLedgerV2 {
  org_id: string;
  space_id?: string;
  space_slug?: string;
  base_currency: string;
  days: number;
  since: string;
  generated_at: string;
  cost_ledger: {
    total_cost_cents: number;
    total_tokens: number;
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    cache_hit_ratio: number;
    total_requests: number;
    cache_saved_cents: number;
    local_requests: number;
    local_ratio: number;
    has_usage: boolean;
    by_space: DashboardSpaceCostItem[];
    by_model: DashboardModelCostItem[];
    security_events: number;
  };
  impact_ledger: {
    documents_processed: number;
    risks_blocked: number;
    approvals_created: number;
    approvals_decided: number;
    approvals_approved: number;
    approvals_rejected: number;
    pending_approvals: number;
    expiring_soon_approvals: number;
    overdue_approvals: number;
    avg_approval_latency_min: number;
    ai_drafts_accepted: number;
    ai_drafts_edited: number;
    estimated_hours_saved: number;
    total_audit_events: number;
  };
  deltas?: MetricDeltas;
  daily_series?: DailyMetricPoint[];
}

export interface GovernanceHealthSummary {
  status: "healthy" | "attention" | "critical";
  pending_approvals: number;
  expiring_soon_approvals: number;
  overdue_approvals: number;
  security_events_7d: number;
  dead_letter_jobs: number;
  failed_workflow_runs_24h: number;
  latest_backup_at?: string | null;
  backup_age_hours?: number | null;
  backup_status: "fresh" | "stale" | "none" | "unavailable";
}

export interface ExecutiveBriefAlert {
  id: string;
  severity: "info" | "warning" | "critical";
  title_zh: string;
  title_en: string;
  detail_zh: string;
  detail_en: string;
  action_to?: string;
}

export interface ExecutiveBrief {
  generated_at: string;
  days: number;
  headline_zh: string;
  headline_en: string;
  highlights_zh: string[];
  highlights_en: string[];
  alerts: ExecutiveBriefAlert[];
  ask_ai_prompt_zh: string;
  ask_ai_prompt_en: string;
}

export interface DashboardOverviewResponse {
  ledger: DashboardDualLedgerV2;
  governance_health: GovernanceHealthSummary;
  brief: ExecutiveBrief;
}

export interface AuditEventRecord {
  id: number;
  space_id?: string;
  space_slug?: string;
  actor_type: string;
  actor_id: string;
  actor_name?: string;
  action: string;
  category: string;
  target_type?: string;
  target_id?: string;
  impact_metrics?: Record<string, unknown>;
  detail?: Record<string, unknown>;
  created_at: string;
}

// --- Collab V2 ---

export interface CollabMentionUser {
  id: string;
  username: string;
  display_name: string;
}

export interface CollabBacklinkV2 {
  id: string;
  space_id?: string;
  from_uri: string;
  to_uri: string;
  from_title?: string;
  to_title?: string;
  from_kind?: string;
  to_kind?: string;
  relation: string;
  weight?: number;
  created_at?: string;
}

export interface CollabGraphNode {
  uri: string;
  title?: string;
  space?: string;
  provider?: string;
  kind?: string;
  resource_id?: string;
  in_degree: number;
  out_degree: number;
}

export interface CollabGraphEdge {
  id: string;
  from_uri: string;
  to_uri: string;
  relation: string;
  weight?: number;
}

export interface CollabBacklinksGraphResponse {
  uri?: string;
  target_uri?: string;
  inbound: CollabBacklinkV2[];
  outbound: CollabBacklinkV2[];
  nodes: CollabGraphNode[];
  edges: CollabGraphEdge[];
}

export interface CollabCommentV2 {
  id: string;
  org_id?: string;
  space_id?: string;
  space_slug?: string;
  target_uri: string;
  parent_id?: string;
  anchor_json?: Record<string, unknown> | null;
  author_id?: string | null;
  author_name?: string;
  author_username?: string;
  body: string;
  mentions: string[];
  mention_users?: CollabMentionUser[];
  reply_count?: number;
  resolved_at?: string | null;
  created_at?: string;
  updated_at?: string | null;
}

// --- Pair Codes (Login) ---

export interface PairCodePreviewResponse {
  valid?: boolean;
  code?: string;
  label?: string;
  org_name?: string;
  user_display_name?: string;
  username?: string;
  expires_at?: string;
}

export const apiGovOps = {
  // Approvals
  async listApprovalsV2(params: {
    status?: string;
    spaceSlug?: string;
    kind?: string;
    risk?: string;
    q?: string;
    sort?: string;
    limit?: number;
    offset?: number;
    signal?: AbortSignal;
  }): Promise<ListApprovalsV2Response> {
    const sp = new URLSearchParams();
    if (params.status && params.status !== "all") sp.set("status", params.status);
    if (params.spaceSlug && params.spaceSlug !== "all") sp.set("space_slug", params.spaceSlug);
    if (params.kind && params.kind !== "all") sp.set("kind", params.kind);
    if (params.risk && params.risk !== "all") sp.set("risk", params.risk);
    if (params.q?.trim()) sp.set("q", params.q.trim());
    if (params.sort) sp.set("sort", params.sort);
    if (params.limit) sp.set("limit", String(params.limit));
    if (params.offset) sp.set("offset", String(params.offset));
    const qs = sp.toString();
    const res = await requestGovOpsJSON<Partial<ListApprovalsV2Response>>(
      `/api/v1/approvals${qs ? `?${qs}` : ""}`,
      { signal: params.signal },
    );
    return {
      items: Array.isArray(res.items) ? res.items : [],
      total: res.total ?? (Array.isArray(res.items) ? res.items.length : 0),
      counts: res.counts ?? {
        pending: 0,
        approved: 0,
        rejected: 0,
        expired: 0,
        cancelled: 0,
        total: 0,
        expiring_soon: 0,
        overdue: 0,
      },
      can_decide: res.can_decide ?? true,
    };
  },

  async getApprovalInboxSummary(signal?: AbortSignal): Promise<ApprovalInboxSummaryResponse> {
    const res = await requestGovOpsJSON<Partial<ApprovalInboxSummaryResponse>>(
      "/api/v1/approvals/inbox-summary",
      { signal },
    );
    return {
      counts: res.counts ?? {
        pending: 0,
        approved: 0,
        rejected: 0,
        expired: 0,
        cancelled: 0,
        total: 0,
        expiring_soon: 0,
        overdue: 0,
      },
      staged_batches: Array.isArray(res.staged_batches) ? res.staged_batches : [],
      can_decide: res.can_decide ?? true,
    };
  },

  async getApprovalTimeline(id: string, signal?: AbortSignal): Promise<ApprovalTimelineEvent[]> {
    const res = await requestGovOpsJSON<{ items?: ApprovalTimelineEvent[] }>(
      `/api/v1/approvals/${encodeURIComponent(id)}/timeline`,
      { signal },
    );
    return Array.isArray(res.items) ? res.items : [];
  },

  // Dashboard
  getDashboardOverview(
    params: { days?: number; spaceSlug?: string; signal?: AbortSignal } = {},
  ): Promise<DashboardOverviewResponse> {
    const sp = new URLSearchParams();
    if (params.days) sp.set("days", String(params.days));
    if (params.spaceSlug && params.spaceSlug !== "all") sp.set("space_slug", params.spaceSlug);
    const qs = sp.toString();
    return requestGovOpsJSON<DashboardOverviewResponse>(
      `/api/v1/dashboard/overview${qs ? `?${qs}` : ""}`,
      { signal: params.signal },
    );
  },

  async listDashboardAuditEvents(params: {
    days?: number;
    category?: string;
    spaceSlug?: string;
    limit?: number;
    offset?: number;
    signal?: AbortSignal;
  }): Promise<{ items: AuditEventRecord[]; total: number }> {
    const sp = new URLSearchParams();
    if (params.days) sp.set("days", String(params.days));
    if (params.category) sp.set("category", params.category);
    if (params.spaceSlug && params.spaceSlug !== "all") sp.set("space_slug", params.spaceSlug);
    if (params.limit) sp.set("limit", String(params.limit));
    if (params.offset) sp.set("offset", String(params.offset));
    const qs = sp.toString();
    const res = await requestGovOpsJSON<{ items?: AuditEventRecord[]; total?: number }>(
      `/api/v1/dashboard/audit-events${qs ? `?${qs}` : ""}`,
      { signal: params.signal },
    );
    return {
      items: Array.isArray(res.items) ? res.items : [],
      total: res.total ?? 0,
    };
  },

  // Collab V2
  async listBacklinksV2(
    spaceSlug: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<CollabBacklinksGraphResponse> {
    const sp = new URLSearchParams();
    if (uri) sp.set("uri", uri);
    const res = await requestGovOpsJSON<Partial<CollabBacklinksGraphResponse>>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/backlinks?${sp.toString()}`,
      { signal },
    );
    return {
      uri: res.uri,
      target_uri: res.target_uri,
      inbound: Array.isArray(res.inbound) ? res.inbound : [],
      outbound: Array.isArray(res.outbound) ? res.outbound : [],
      nodes: Array.isArray(res.nodes) ? res.nodes : [],
      edges: Array.isArray(res.edges) ? res.edges : [],
    };
  },

  async listCommentsV2(
    spaceSlug: string,
    uri: string,
    signal?: AbortSignal,
  ): Promise<CollabCommentV2[]> {
    const sp = new URLSearchParams();
    if (uri) sp.set("uri", uri);
    const res = await requestGovOpsJSON<{ items?: CollabCommentV2[] }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/comments?${sp.toString()}`,
      { signal },
    );
    return Array.isArray(res.items) ? res.items : [];
  },

  createCommentV2(
    spaceSlug: string,
    input: {
      target_uri: string;
      parent_id?: string;
      body: string;
      mentions?: string[];
      anchor_json?: Record<string, unknown>;
    },
  ): Promise<CollabCommentV2> {
    return requestGovOpsJSON<CollabCommentV2>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/comments`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  toggleCommentResolved(id: string, resolved: boolean): Promise<CollabCommentV2> {
    return requestGovOpsJSON<CollabCommentV2>(`/api/v1/comments/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ resolved }),
    });
  },

  async listMentionableUsers(
    spaceSlug: string,
    q = "",
    signal?: AbortSignal,
  ): Promise<CollabMentionUser[]> {
    const sp = new URLSearchParams();
    if (q.trim()) sp.set("q", q.trim());
    const qs = sp.toString();
    const res = await requestGovOpsJSON<{ items?: CollabMentionUser[] }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/mentionable-users${qs ? `?${qs}` : ""}`,
      { signal },
    );
    return Array.isArray(res.items) ? res.items : [];
  },

  async listMentionsInbox(onlyOpen = false, signal?: AbortSignal): Promise<CollabCommentV2[]> {
    const sp = new URLSearchParams();
    if (onlyOpen) sp.set("only_open", "true");
    const res = await requestGovOpsJSON<{ items?: CollabCommentV2[] }>(
      `/api/v1/collab/mentions?${sp.toString()}`,
      { signal },
    );
    return Array.isArray(res.items) ? res.items : [];
  },

  // Search V2 (supports types & space filters)
  async searchFederated(params: {
    q: string;
    types?: string;
    space?: string;
    limit?: number;
    signal?: AbortSignal;
  }): Promise<{
    items: Array<{
      type: string;
      id: string;
      uri: string;
      title: string;
      snippet?: string;
      space_id?: string;
      space_slug?: string;
      space_name?: string;
      route_hint?: string;
      meta?: Record<string, unknown>;
    }>;
    counts: Record<string, number>;
  }> {
    const sp = new URLSearchParams();
    sp.set("q", params.q);
    if (params.types && params.types !== "all") sp.set("types", params.types);
    if (params.space && params.space !== "all") sp.set("space", params.space);
    sp.set("limit", String(params.limit ?? 16));
    const res = await requestGovOpsJSON<{
      items?: Array<{
        type: string;
        id: string;
        uri: string;
        title: string;
        snippet?: string;
        space_id?: string;
        space_slug?: string;
        space_name?: string;
        route_hint?: string;
        meta?: Record<string, unknown>;
      }>;
      counts?: Record<string, number>;
    }>(`/api/v1/search?${sp.toString()}`, { signal: params.signal });
    return {
      items: Array.isArray(res.items) ? res.items : [],
      counts: res.counts ?? {},
    };
  },

  // Pair code login
  previewPairCode(code: string): Promise<PairCodePreviewResponse> {
    return requestGovOpsJSON<PairCodePreviewResponse>(
      `/api/v1/auth/pair-codes/preview?code=${encodeURIComponent(code.trim())}`,
    );
  },

  redeemPairCode(code: string, deviceName?: string): Promise<{ ok?: boolean }> {
    return requestGovOpsJSON<{ ok?: boolean }>("/api/v1/auth/pair-codes/redeem", {
      method: "POST",
      body: JSON.stringify({
        code: code.trim(),
        device_name: deviceName || "Web Browser",
      }),
    });
  },
};
