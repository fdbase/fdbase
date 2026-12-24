import { useCallback } from "react";

import { api } from "@/api";
import { useI18n } from "@/lib/i18n";
import { type ExtraOpsKey, formatOpsText } from "@/lib/locales/extra-ops";
import type {
  AdminResetPasswordRequest,
  AdminResetPasswordResponse,
  ApprovalItem,
  AuthSessionItem,
  CreateWorkflowRequest,
  MCPExposure,
  MCPServerItem,
  MCPTransport,
  SkillItem,
  WorkflowItem,
  WorkflowNodeRun,
  WorkflowRunItem,
} from "@/types";
import { ApiError, requestJSON } from "./http.ts";

export interface BatchDecideApprovalsRequest {
  ids: string[];
  decision: "approved" | "rejected";
  note?: string;
  allow_high_risk?: boolean;
}

export interface BatchDecideItemResult {
  id: string;
  status?: string;
  ok: boolean;
  error?: string;
  risk?: string;
  approval?: ApprovalItem;
}

export interface BatchDecideApprovalsResponse {
  succeeded: string[];
  failed: Array<{ id: string; error: string }>;
  results: BatchDecideItemResult[];
}

export interface WorkflowNodeRunDetail extends WorkflowNodeRun {
  step_name?: string;
  input?: Record<string, unknown>;
  input_json?: Record<string, unknown>;
  output?: Record<string, unknown>;
  output_json?: Record<string, unknown>;
  approval_id?: string;
  started_at?: string;
  finished_at?: string | null;
}

export interface WorkflowRunDetail extends WorkflowRunItem {
  waiting_approval_id?: string;
  nodes?: WorkflowNodeRunDetail[];
  node_runs?: WorkflowNodeRunDetail[];
}

export interface UpdateWorkflowRequest extends Partial<CreateWorkflowRequest> {
  description?: string;
}

export interface ImportHolidaysRequest {
  country_code: string;
  ics?: string;
  entries?: Array<{
    date: string;
    name: string;
    is_off_day: boolean;
    source?: string;
  }>;
}

export interface ImportHolidaysResponse {
  country_code: string;
  imported: number;
}

export interface UpdateSkillRequest {
  name?: string;
  version?: string;
  description?: string;
  content?: string;
  content_md?: string;
  enabled?: boolean;
}

export interface UpdateMCPServerRequest {
  name?: string;
  transport?: MCPTransport;
  endpoint_url?: string;
  exposure?: MCPExposure;
  auth_token?: string;
  auth_config?: Record<string, unknown>;
  enabled?: boolean;
}

export interface MCPProbeTool {
  name: string;
  description?: string;
}

export interface MCPProbeResult {
  ok: boolean;
  reachable: boolean;
  latency_ms?: number;
  server_name?: string;
  server_version?: string;
  protocol_version?: string;
  tools?: MCPProbeTool[];
  message?: string;
  error?: string;
}

export interface DashboardWidgetItem {
  id: string;
  org_id?: string;
  user_id?: string;
  kind: string;
  layout_json?: Record<string, unknown>;
  config_json?: Record<string, unknown>;
  position?: number;
  created_at?: string;
  updated_at?: string;
}

export interface UpsertDashboardWidgetRequest {
  id?: string;
  kind: string;
  layout_json?: Record<string, unknown>;
  config_json?: Record<string, unknown>;
  position?: number;
}

export interface OrgUserItem {
  id: string;
  username: string;
  display_name?: string;
  email?: string;
  role: string;
  status: string;
  locale?: string;
  timezone?: string;
  created_at?: string;
}

export interface CreateOrgUserRequest {
  username: string;
  password: string;
  role: string;
  display_name?: string;
  email?: string;
}

export interface SpaceGrantItem {
  id: string;
  space_id: string;
  subject_type: "user" | "department" | "org" | string;
  subject_id: string;
  permission: "read" | "write" | "admin" | string;
  created_at?: string;
  updated_at?: string;
}

export interface UpsertSpaceGrantRequest {
  subject_type: "user" | "department" | "org";
  subject_id: string;
  permission: "read" | "write" | "admin";
}

export interface PersonalAccessTokenItem {
  id: string;
  name: string;
  token_prefix: string;
  scopes?: string[];
  expires_at?: string | null;
  last_used_at?: string | null;
  revoked_at?: string | null;
  created_at?: string;
}

export interface CreatedPersonalAccessToken {
  raw_token: string;
  token: PersonalAccessTokenItem;
}

export interface OpsJobItem {
  id: string;
  queue: string;
  kind: string;
  state: string;
  attempt: number;
  max_attempts: number;
  last_error?: string;
  leased_by?: string;
  run_at?: string;
  created_at?: string;
  updated_at?: string;
}

export interface OpsJobsSnapshot {
  connected: boolean;
  worker_id?: string;
  channel?: string;
  total: number;
  queues: Record<string, number>;
  jobs: OpsJobItem[];
}

export interface ClusterPeerItem {
  node_id: string;
  peer_url?: string;
  status?: string;
  self?: boolean;
  last_seen?: string;
}

export interface ClusterStatusSnapshot {
  ha_enabled: boolean;
  node_id: string;
  peer_url?: string;
  bus_connected: boolean;
  channel?: string;
  nodes: ClusterPeerItem[];
}

export const apiOps = {
  // --- Approvals ---
  async cancelApproval(id: string): Promise<ApprovalItem> {
    const raw = await requestJSON<{
      id?: string;
      status?: string;
      approval?: ApprovalItem;
    }>(`/api/v1/approvals/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
    });
    if (raw.approval) return raw.approval;
    return raw as unknown as ApprovalItem;
  },

  async batchDecideApprovals(
    input: BatchDecideApprovalsRequest,
  ): Promise<BatchDecideApprovalsResponse> {
    try {
      const res = await requestJSON<{
        decision?: string;
        succeeded?: number | string[];
        failed?: number | Array<{ id: string; error: string }>;
        results?: BatchDecideItemResult[];
      }>("/api/v1/approvals/batch-decide", {
        method: "POST",
        body: JSON.stringify(input),
      });

      if (Array.isArray(res.results)) {
        const succeeded = res.results.filter((r) => r.ok).map((r) => r.id);
        const failed = res.results
          .filter((r) => !r.ok)
          .map((r) => ({ id: r.id, error: r.error || "failed" }));
        return { succeeded, failed, results: res.results };
      }

      const succeeded = Array.isArray(res.succeeded) ? res.succeeded : input.ids;
      const failed = Array.isArray(res.failed) ? res.failed : [];
      return { succeeded, failed, results: [] };
    } catch (err) {
      if (!(err instanceof ApiError) || (err.status !== 404 && err.status !== 405)) {
        throw err;
      }
      const succeeded: string[] = [];
      const failed: Array<{ id: string; error: string }> = [];
      const results: BatchDecideItemResult[] = [];
      for (const id of input.ids) {
        try {
          const approval = await api.decideApproval(id, {
            decision: input.decision,
            note: input.note,
          });
          succeeded.push(id);
          results.push({ id, ok: true, status: approval.status, approval });
        } catch (itemErr) {
          const error = itemErr instanceof Error ? itemErr.message : String(itemErr);
          failed.push({ id, error });
          results.push({ id, ok: false, error });
        }
      }
      return { succeeded, failed, results };
    }
  },

  // --- Workflows & Holidays ---
  async updateWorkflow(id: string, input: UpdateWorkflowRequest): Promise<WorkflowItem> {
    try {
      return await requestJSON<WorkflowItem>(`/api/v1/workflows/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: JSON.stringify(input),
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 405) {
        return requestJSON<WorkflowItem>(`/api/v1/workflows/${encodeURIComponent(id)}`, {
          method: "PUT",
          body: JSON.stringify(input),
        });
      }
      throw err;
    }
  },

  deleteWorkflow(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/workflows/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async getWorkflowRunDetail(runId: string): Promise<WorkflowRunDetail> {
    const raw = await requestJSON<
      WorkflowRunDetail & { run?: WorkflowRunDetail; node_runs?: WorkflowNodeRunDetail[] }
    >(`/api/v1/workflow-runs/${encodeURIComponent(runId)}`);
    const base = raw.run ?? raw;
    const rawNodes = base.nodes ?? raw.node_runs ?? base.node_runs ?? [];
    const nodes: WorkflowNodeRunDetail[] = rawNodes.map((n) => ({
      ...n,
      input: n.input ?? n.input_json,
      output: n.output ?? n.output_json,
    }));
    return {
      ...base,
      waiting_approval_id: base.waiting_approval_id ?? raw.waiting_approval_id,
      nodes,
    };
  },

  importHolidays(input: ImportHolidaysRequest): Promise<ImportHolidaysResponse> {
    return requestJSON<ImportHolidaysResponse>("/api/v1/holidays/import", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  // --- DevStudio Skills & MCP ---
  updateSkill(id: string, input: UpdateSkillRequest): Promise<SkillItem> {
    const content = input.content ?? input.content_md;
    const body: Record<string, unknown> = {};
    if (input.name !== undefined) body.name = input.name;
    if (input.version !== undefined) body.version = input.version;
    if (input.description !== undefined) body.description = input.description;
    if (content !== undefined) body.content = content;
    if (input.enabled !== undefined) body.enabled = input.enabled;
    return requestJSON<SkillItem>(`/api/v1/skills/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteSkill(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/skills/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  updateMCPServer(id: string, input: UpdateMCPServerRequest): Promise<MCPServerItem> {
    const body: Record<string, unknown> = {};
    if (input.name !== undefined) body.name = input.name;
    if (input.transport !== undefined) body.transport = input.transport;
    if (input.endpoint_url !== undefined) body.endpoint_url = input.endpoint_url;
    if (input.exposure !== undefined) body.exposure = input.exposure;
    if (input.enabled !== undefined) body.enabled = input.enabled;
    if (input.auth_config !== undefined) {
      body.auth_config = input.auth_config;
    } else if (input.auth_token?.trim()) {
      body.auth_config = { token: input.auth_token.trim() };
    }
    return requestJSON<MCPServerItem>(`/api/v1/mcp-servers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  deleteMCPServer(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/mcp-servers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async probeMCPServer(id: string): Promise<MCPProbeResult> {
    const raw = await requestJSON<{
      ok?: boolean;
      reachable?: boolean;
      latency_ms?: number;
      server_name?: string;
      server_version?: string;
      protocol_version?: string;
      tools?: MCPProbeTool[];
      message?: string;
      error?: string;
    }>(`/api/v1/mcp-servers/${encodeURIComponent(id)}/probe`, {
      method: "POST",
    });
    const ok = Boolean(raw.ok ?? raw.reachable);
    return {
      ok,
      reachable: ok,
      latency_ms: raw.latency_ms,
      server_name: raw.server_name,
      server_version: raw.server_version,
      protocol_version: raw.protocol_version,
      tools: Array.isArray(raw.tools) ? raw.tools : [],
      message: raw.message,
      error: ok ? undefined : raw.message || raw.error || "Unreachable",
    };
  },

  // --- Collab Dashboard Widgets ---
  async listDashboardWidgets(): Promise<DashboardWidgetItem[]> {
    const res = await requestJSON<{ items?: DashboardWidgetItem[] }>("/api/v1/dashboard/widgets");
    return Array.isArray(res?.items) ? res.items : [];
  },

  upsertDashboardWidget(input: UpsertDashboardWidgetRequest): Promise<DashboardWidgetItem> {
    return requestJSON<DashboardWidgetItem>("/api/v1/dashboard/widgets", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  deleteDashboardWidget(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/dashboard/widgets/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  // --- Team Users, Space Grants, PATs ---
  async listUsers(): Promise<OrgUserItem[]> {
    const res = await requestJSON<{ items?: OrgUserItem[] }>("/api/v1/users");
    return Array.isArray(res?.items) ? res.items : [];
  },

  createUser(input: CreateOrgUserRequest): Promise<OrgUserItem> {
    const body: Record<string, unknown> = {
      username: input.username.trim(),
      password: input.password,
      role: input.role,
    };
    if (input.display_name?.trim()) body.display_name = input.display_name.trim();
    if (input.email?.trim()) body.email = input.email.trim();
    return requestJSON<OrgUserItem>("/api/v1/users", {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  async disableUser(id: string): Promise<OrgUserItem> {
    const res = await requestJSON<{ disabled?: boolean; user?: OrgUserItem }>(
      `/api/v1/users/${encodeURIComponent(id)}/disable`,
      { method: "POST" },
    );
    return res.user ?? ({ id, status: "disabled" } as OrgUserItem);
  },

  async enableUser(id: string): Promise<OrgUserItem> {
    const res = await requestJSON<{ ok?: boolean; enabled?: boolean; user?: OrgUserItem }>(
      `/api/v1/users/${encodeURIComponent(id)}/enable`,
      { method: "POST" },
    );
    return res.user ?? ({ id, status: "active" } as OrgUserItem);
  },

  adminResetUserPassword(
    id: string,
    input: AdminResetPasswordRequest = {},
  ): Promise<AdminResetPasswordResponse> {
    return requestJSON<AdminResetPasswordResponse>(
      `/api/v1/users/${encodeURIComponent(id)}/password`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  async listSessions(): Promise<AuthSessionItem[]> {
    const res = await requestJSON<
      { items?: AuthSessionItem[]; sessions?: AuthSessionItem[] } | AuthSessionItem[]
    >("/api/v1/auth/sessions");
    if (Array.isArray(res)) return res;
    return Array.isArray(res?.items) ? res.items : Array.isArray(res?.sessions) ? res.sessions : [];
  },

  revokeSession(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/auth/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  revokeOtherSessions(): Promise<{ ok?: boolean; revoked_sessions?: number; revoked?: number }> {
    return requestJSON<{ ok?: boolean; revoked_sessions?: number; revoked?: number }>(
      "/api/v1/auth/sessions/revoke-others",
      {
        method: "POST",
      },
    );
  },

  async listSpaceGrants(spaceSlug: string): Promise<SpaceGrantItem[]> {
    const res = await requestJSON<{ items?: SpaceGrantItem[] }>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/grants`,
    );
    return Array.isArray(res?.items) ? res.items : [];
  },

  upsertSpaceGrant(spaceSlug: string, input: UpsertSpaceGrantRequest): Promise<SpaceGrantItem> {
    return requestJSON<SpaceGrantItem>(`/api/v1/spaces/${encodeURIComponent(spaceSlug)}/grants`, {
      method: "PUT",
      body: JSON.stringify(input),
    });
  },

  async listAuthTokens(): Promise<PersonalAccessTokenItem[]> {
    const res = await requestJSON<{ items?: PersonalAccessTokenItem[] }>("/api/v1/auth/tokens");
    return Array.isArray(res?.items) ? res.items : [];
  },

  createAuthToken(input: {
    name: string;
    expires_in_days?: number;
    scopes?: string[];
  }): Promise<CreatedPersonalAccessToken> {
    return requestJSON<CreatedPersonalAccessToken>("/api/v1/auth/tokens", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  deleteAuthToken(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/auth/tokens/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  // --- Ops Jobs Queue & HA Cluster ---
  async listOpsJobs(): Promise<OpsJobsSnapshot> {
    const res = await requestJSON<Partial<OpsJobsSnapshot>>("/api/v1/ops/jobs");
    return {
      connected: Boolean(res.connected),
      worker_id: res.worker_id,
      channel: res.channel,
      total: res.total ?? 0,
      queues: res.queues ?? {},
      jobs: Array.isArray(res.jobs) ? res.jobs : [],
    };
  },

  retryOpsJob(id: string): Promise<OpsJobItem> {
    return requestJSON<{ job: OpsJobItem }>(`/api/v1/ops/jobs/${encodeURIComponent(id)}/retry`, {
      method: "POST",
    }).then((res) => res.job);
  },

  async getClusterStatus(): Promise<ClusterStatusSnapshot> {
    const res = await requestJSON<Partial<ClusterStatusSnapshot>>("/api/v1/system/cluster");
    return {
      ha_enabled: Boolean(res.ha_enabled),
      node_id: res.node_id || "local",
      peer_url: res.peer_url,
      bus_connected: Boolean(res.bus_connected),
      channel: res.channel,
      nodes: Array.isArray(res.nodes) ? res.nodes : [],
    };
  },
};

export function useOpsT() {
  const { locale } = useI18n();
  return useCallback(
    (key: ExtraOpsKey, vars?: Record<string, string | number>): string =>
      formatOpsText(locale, key, vars),
    [locale],
  );
}
