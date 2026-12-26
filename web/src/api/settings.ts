import {
  isAbortError,
  requestBlob,
  requestFormData,
  requestJSON,
  requestResponse,
  signalInit,
  throwResponseError,
  unwrapItems,
  type ApiRequestOptions,
} from "../lib/http.ts";
import { drainSSEBuffer, isTerminalUpgradeEvent } from "../lib/system-update.ts";
import type {
  AdminResetPasswordRequest,
  AdminResetPasswordResponse,
  ApprovalItem,
  ApprovalStatus,
  AuthMeResponse,
  AuthSessionItem,
  AuthUser,
  BackupCreateRequest,
  BackupDryRunResult,
  BackupRecord,
  BackupVerifyResult,
  CatalogResponse,
  ChangePasswordRequest,
  ChangePasswordResponse,
  CreateProviderRequest,
  DSAREraseResponse,
  DSARExportResponse,
  DiscoverDraftRequest,
  DiscoverModelsResult,
  ImpactSummaryResponse,
  DualLedgerResponse,
  GatewayPreset,
  ModelAlias,
  ModelProvider,
  OIDCProviderItem,
  OfflineBundleImportResult,
  PairCodeResponse,
  PasteParseResult,
  ProbeDraftRequest,
  ProbeModelResult,
  RuntimesResponse,
  SetupBootstrapRequest,
  SetupBootstrapResponse,
  SystemUpdateStatus,
  SystemUpgradeApplyRequest,
  SystemUpgradeEvent,
  SystemUpgradeJobResponse,
  SystemUpgradePlan,
  SystemUpgradeRollbackRequest,
  UpdateChannel,
  UpdateMeRequest,
  UpdateMeResponse,
  UpdateProviderRequest,
  UpsertAliasRequest,
  UpsertOIDCProviderRequest,
  UpdateOrganizationRequest,
  UpdateOrganizationResponse,
  UsageSummaryResponse,
} from "../types.ts";
import { channelsApi } from "./channels.ts";

export { channelsApi };

export const settingsApi = {
  bootstrapSetup(input: SetupBootstrapRequest): Promise<SetupBootstrapResponse> {
    return requestJSON<SetupBootstrapResponse>("/api/v1/setup/bootstrap", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  login(input: {
    username: string;
    password: string;
    issue_desktop_token?: boolean;
    client_type?: string;
    device_name?: string;
  }): Promise<AuthMeResponse & { desktop_token?: string }> {
    return requestJSON<AuthMeResponse & { desktop_token?: string }>("/api/v1/auth/login", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  async updateMe(input: UpdateMeRequest): Promise<UpdateMeResponse> {
    const raw = await requestJSON<{ user?: AuthUser; org?: AuthMeResponse["org"] } & AuthUser>(
      "/api/v1/auth/me",
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
    );
    return raw.user ? { user: raw.user, org: raw.org } : { user: raw };
  },

  changePassword(input: ChangePasswordRequest): Promise<ChangePasswordResponse> {
    return requestJSON<ChangePasswordResponse>("/api/v1/auth/password", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  adminResetUserPassword(
    userId: string,
    input: AdminResetPasswordRequest = {},
  ): Promise<AdminResetPasswordResponse> {
    return requestJSON<AdminResetPasswordResponse>(
      `/api/v1/users/${encodeURIComponent(userId)}/password`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
    );
  },

  enableUser(userId: string): Promise<{ ok?: boolean; enabled?: boolean; user?: AuthUser }> {
    return requestJSON<{ ok?: boolean; enabled?: boolean; user?: AuthUser }>(
      `/api/v1/users/${encodeURIComponent(userId)}/enable`,
      {
        method: "POST",
      },
    );
  },

  async listAuthSessions(options?: ApiRequestOptions): Promise<AuthSessionItem[]> {
    const data = await requestJSON<
      { items?: AuthSessionItem[]; sessions?: AuthSessionItem[] } | AuthSessionItem[]
    >("/api/v1/auth/sessions", signalInit(options));
    if (Array.isArray(data)) return data;
    return Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.sessions)
        ? data.sessions
        : [];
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

  createPairCode(): Promise<PairCodeResponse> {
    return requestJSON<PairCodeResponse>("/api/v1/auth/pair-codes", {
      method: "POST",
    });
  },

  updateOrganization(input: UpdateOrganizationRequest): Promise<UpdateOrganizationResponse> {
    return requestJSON<UpdateOrganizationResponse>("/api/v1/auth/organization", {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  },

  async listGatewayPresets(): Promise<GatewayPreset[]> {
    const data = await requestJSON<{ items?: GatewayPreset[] } | GatewayPreset[]>(
      "/api/v1/gateway/presets",
    );
    return unwrapItems(data);
  },

  async searchGatewayCatalog(params?: {
    q?: string;
    region?: string;
    protocol?: string;
    limit?: number;
  }): Promise<CatalogResponse> {
    const qs = new URLSearchParams();
    if (params?.q?.trim()) qs.set("q", params.q.trim());
    if (params?.region?.trim()) qs.set("region", params.region.trim());
    if (params?.protocol?.trim()) qs.set("protocol", params.protocol.trim());
    if (params?.limit && params.limit > 0) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<Partial<CatalogResponse> | null>(
      `/api/v1/gateway/catalog${suffix}`,
    );
    const items = Array.isArray(data?.items) ? data.items : [];
    return {
      items,
      total: typeof data?.total === "number" ? data.total : items.length,
      curated_count:
        typeof data?.curated_count === "number"
          ? data.curated_count
          : items.filter((item) => item.tier === "curated").length,
    };
  },

  parseGatewayPaste(raw: string): Promise<PasteParseResult> {
    return requestJSON<PasteParseResult>("/api/v1/gateway/providers/parse-paste", {
      method: "POST",
      body: JSON.stringify({ raw }),
    });
  },

  probeGatewayDraft(input: ProbeDraftRequest): Promise<ProbeModelResult> {
    return requestJSON<ProbeModelResult>("/api/v1/gateway/providers/probe", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  probeGatewayProvider(id: string, model?: string): Promise<ProbeModelResult> {
    return requestJSON<ProbeModelResult>(
      `/api/v1/gateway/providers/${encodeURIComponent(id)}/probe`,
      {
        method: "POST",
        body: JSON.stringify(model?.trim() ? { model: model.trim() } : {}),
      },
    );
  },

  async discoverGatewayDraft(input: DiscoverDraftRequest): Promise<DiscoverModelsResult> {
    const data = await requestJSON<DiscoverModelsResult>("/api/v1/gateway/providers/discover", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return {
      ...data,
      models: Array.isArray(data?.models) ? data.models : [],
    };
  },

  async discoverGatewayProvider(
    id: string,
    opts?: { persist?: boolean },
  ): Promise<DiscoverModelsResult> {
    const suffix = opts?.persist === false ? "?persist=0" : "";
    const data = await requestJSON<DiscoverModelsResult>(
      `/api/v1/gateway/providers/${encodeURIComponent(id)}/discover${suffix}`,
      {
        method: "POST",
      },
    );
    return {
      ...data,
      models: Array.isArray(data?.models) ? data.models : [],
    };
  },

  async listGatewayProviders(options?: ApiRequestOptions): Promise<ModelProvider[]> {
    const data = await requestJSON<{ items?: ModelProvider[] } | ModelProvider[]>(
      "/api/v1/gateway/providers",
      signalInit(options),
    );
    return unwrapItems(data);
  },

  createGatewayProvider(input: CreateProviderRequest): Promise<ModelProvider> {
    return requestJSON<ModelProvider>("/api/v1/gateway/providers", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  updateGatewayProvider(id: string, input: UpdateProviderRequest): Promise<ModelProvider> {
    return requestJSON<ModelProvider>(`/api/v1/gateway/providers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    });
  },

  deleteGatewayProvider(id: string): Promise<void> {
    return requestJSON<void>(`/api/v1/gateway/providers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  },

  async listGatewayAliases(options?: ApiRequestOptions): Promise<ModelAlias[]> {
    const data = await requestJSON<{ items?: ModelAlias[] } | ModelAlias[]>(
      "/api/v1/gateway/aliases",
      signalInit(options),
    );
    return unwrapItems(data);
  },

  upsertGatewayAlias(input: UpsertAliasRequest): Promise<ModelAlias> {
    return requestJSON<ModelAlias>("/api/v1/gateway/aliases", {
      method: "PUT",
      body: JSON.stringify(input),
    });
  },

  deleteGatewayAlias(alias: string): Promise<{ deleted: string }> {
    return requestJSON<{ deleted: string }>(
      `/api/v1/gateway/aliases/${encodeURIComponent(alias)}`,
      {
        method: "DELETE",
      },
    );
  },

  getGatewayUsageSummary(days = 30, options?: ApiRequestOptions): Promise<UsageSummaryResponse> {
    return requestJSON<UsageSummaryResponse>(
      `/api/v1/gateway/usage/summary?days=${encodeURIComponent(String(days))}`,
      signalInit(options),
    );
  },

  async listRuntimes(params?: {
    spaceId?: string;
    spaceSlug?: string;
    signal?: AbortSignal;
  }): Promise<RuntimesResponse> {
    const qs = new URLSearchParams();
    if (params?.spaceId?.trim()) qs.set("space_id", params.spaceId.trim());
    if (params?.spaceSlug?.trim()) qs.set("space_slug", params.spaceSlug.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<Partial<RuntimesResponse> | null>(
      `/api/v1/runtimes${suffix}`,
      params?.signal ? { signal: params.signal } : undefined,
    );
    return {
      space_id: data?.space_id,
      model_policy: data?.model_policy || "any",
      items: Array.isArray(data?.items) ? data.items : [],
      local_models: Array.isArray(data?.local_models) ? data.local_models : [],
    };
  },

  async listApprovals(params?: {
    status?: ApprovalStatus | "";
    spaceSlug?: string;
    signal?: AbortSignal;
  }): Promise<ApprovalItem[]> {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.spaceSlug) qs.set("space_slug", params.spaceSlug);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestJSON<{ items?: ApprovalItem[] } | ApprovalItem[]>(
      `/api/v1/approvals${suffix}`,
      params?.signal ? { signal: params.signal } : undefined,
    );
    return unwrapItems(data);
  },

  async decideApproval(
    id: string,
    input: { decision: "approved" | "rejected"; note?: string },
  ): Promise<ApprovalItem> {
    const data = await requestJSON<{ approval?: ApprovalItem } & Partial<ApprovalItem>>(
      `/api/v1/approvals/${encodeURIComponent(id)}/decide`,
      {
        method: "POST",
        body: JSON.stringify({
          decision: input.decision,
          note: input.note ?? "",
        }),
      },
    );
    return (data.approval ?? data) as ApprovalItem;
  },

  async getImpactSummary(days = 7, options?: ApiRequestOptions): Promise<ImpactSummaryResponse> {
    const raw = await requestJSON<
      Partial<ImpactSummaryResponse> & {
        documents_processed?: number;
        risks_blocked?: number;
        approvals_approved?: number;
        approvals_rejected?: number;
        pending_approvals?: number;
      }
    >(`/api/v1/audit/impact-summary?days=${encodeURIComponent(String(days))}`, signalInit(options));
    const decidedFallback = (raw.approvals_approved ?? 0) + (raw.approvals_rejected ?? 0);
    return {
      docs_processed: raw.docs_processed ?? raw.documents_processed ?? 0,
      exceptions_blocked: raw.exceptions_blocked ?? raw.risks_blocked ?? 0,
      approvals_decided: raw.approvals_decided ?? decidedFallback,
      pending_approvals: raw.pending_approvals ?? 0,
      estimated_hours_saved: raw.estimated_hours_saved ?? 0,
      days: raw.days ?? days,
    };
  },

  async getDualLedger(days = 7, options?: ApiRequestOptions): Promise<DualLedgerResponse> {
    const raw = await requestJSON<Partial<DualLedgerResponse>>(
      `/api/v1/dashboard/dual-ledger?days=${encodeURIComponent(String(days))}`,
      signalInit(options),
    );
    return {
      base_currency: raw.base_currency || "USD",
      days: raw.days ?? days,
      cost_ledger: {
        total_cost_cents: raw.cost_ledger?.total_cost_cents ?? 0,
        total_tokens: raw.cost_ledger?.total_tokens ?? 0,
        cache_saved_cents: raw.cost_ledger?.cache_saved_cents ?? 0,
        local_ratio: raw.cost_ledger?.local_ratio ?? 0,
        by_space: raw.cost_ledger?.by_space ?? [],
        by_model: raw.cost_ledger?.by_model ?? [],
        security_events: raw.cost_ledger?.security_events ?? 0,
      },
      impact_ledger: {
        documents_processed: raw.impact_ledger?.documents_processed ?? 0,
        risks_blocked: raw.impact_ledger?.risks_blocked ?? 0,
        approvals_decided: raw.impact_ledger?.approvals_decided ?? 0,
        pending_approvals: raw.impact_ledger?.pending_approvals ?? 0,
        estimated_hours_saved: raw.impact_ledger?.estimated_hours_saved ?? 0,
      },
    };
  },

  async downloadSupportBundle(
    options?: ApiRequestOptions,
  ): Promise<{ blob: Blob; filename: string }> {
    const { blob, filename } = await requestBlob(
      "/api/v1/ops/support-bundle",
      { method: "GET" },
      options,
    );
    const stamp = new Date().toISOString().slice(0, 10);
    return {
      blob,
      filename: filename || `fdbase-support-bundle-${stamp}.zip`,
    };
  },

  getDiagnosticsPreferences(): Promise<{
    install_id: string;
    offline_mode: boolean;
    crash_reporting_enabled: boolean;
    telemetry_enabled: boolean;
    crash_reporting_locked_by_env: boolean;
    telemetry_locked_by_env: boolean;
    ingest_url?: string;
    last_telemetry_sent_at?: string;
    recent_crash_count: number;
  }> {
    return requestJSON("/api/v1/ops/diagnostics/preferences");
  },

  updateDiagnosticsPreferences(patch: {
    crash_reporting_enabled?: boolean;
    telemetry_enabled?: boolean;
  }): Promise<{
    install_id: string;
    offline_mode: boolean;
    crash_reporting_enabled: boolean;
    telemetry_enabled: boolean;
    crash_reporting_locked_by_env: boolean;
    telemetry_locked_by_env: boolean;
    ingest_url?: string;
    last_telemetry_sent_at?: string;
    recent_crash_count: number;
  }> {
    return requestJSON("/api/v1/ops/diagnostics/preferences", {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  },

  resetDiagnosticsInstallId(): Promise<{
    install_id: string;
    offline_mode: boolean;
    crash_reporting_enabled: boolean;
    telemetry_enabled: boolean;
    crash_reporting_locked_by_env: boolean;
    telemetry_locked_by_env: boolean;
    recent_crash_count: number;
  }> {
    return requestJSON("/api/v1/ops/diagnostics/reset-id", { method: "POST" });
  },

  previewDiagnosticsTelemetry(): Promise<Record<string, unknown>> {
    return requestJSON("/api/v1/ops/diagnostics/telemetry-preview");
  },

  submitFeedback(payload: {
    client?: "web" | "desktop";
    category: "bug" | "help" | "feature" | "ux";
    severity?: "blocker" | "annoying" | "minor";
    title?: string;
    description: string;
    contact?: string;
    route?: string;
    related_crash_id?: string;
    locale?: string;
    os?: string;
    include_diagnostics?: boolean;
    screenshots?: Array<{ filename?: string; mime_type?: string; data_base64: string }>;
  }): Promise<{
    ok: boolean;
    feedback_id: string;
    ticket_code: string;
    forwarded: boolean;
    offline?: boolean;
    export_needed?: boolean;
  }> {
    return requestJSON("/api/v1/ops/feedback", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  },

  async downloadOfflineFeedbackBundle(payload: {
    client?: "web" | "desktop";
    category: "bug" | "help" | "feature" | "ux";
    description: string;
    contact?: string;
    route?: string;
    related_crash_id?: string;
    locale?: string;
    os?: string;
    include_diagnostics?: boolean;
    screenshots?: Array<{ filename?: string; mime_type?: string; data_base64: string }>;
  }): Promise<{ blob: Blob; filename: string }> {
    const { blob, filename } = await requestBlob("/api/v1/ops/feedback/offline-bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const stamp = new Date().toISOString().slice(0, 10);
    return {
      blob,
      filename: filename || `fdbase-feedback-${stamp}.zip`,
    };
  },

  exportGdprDsar(userId: string): Promise<DSARExportResponse> {
    return requestJSON<DSARExportResponse>("/api/v1/gdpr/dsar/export", {
      method: "POST",
      body: JSON.stringify({ user_id: userId }),
    });
  },

  eraseGdprDsar(userId: string): Promise<DSAREraseResponse> {
    return requestJSON<DSAREraseResponse>("/api/v1/gdpr/dsar/erase", {
      method: "POST",
      body: JSON.stringify({ user_id: userId }),
    });
  },

  ...channelsApi,

  async listPublicOIDCProviders(all = false): Promise<OIDCProviderItem[]> {
    const suffix = all ? "?all=1" : "";
    type RawOIDCProvider = Omit<Partial<OIDCProviderItem>, "scopes"> & {
      name?: string;
      scopes?: string[] | string;
    };
    const data = await requestJSON<
      { items?: RawOIDCProvider[]; providers?: RawOIDCProvider[] } | RawOIDCProvider[] | null
    >(`/api/v1/auth/oidc/providers${suffix}`);
    if (!data) return [];
    const rawList = Array.isArray(data) ? data : (data.items ?? data.providers ?? []);
    if (!Array.isArray(rawList)) return [];
    return rawList
      .filter((item): item is RawOIDCProvider & { slug: string } => Boolean(item && item.slug))
      .map((item) => {
        const scopes = Array.isArray(item.scopes)
          ? item.scopes
          : typeof item.scopes === "string"
            ? item.scopes
                .split(/[\s,]+/)
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        return {
          slug: item.slug,
          display_name: item.display_name || item.name || item.slug,
          issuer_url: item.issuer_url,
          client_id: item.client_id,
          has_client_secret: Boolean(item.has_client_secret),
          scopes,
          auto_provision: Boolean(item.auto_provision),
          default_role: item.default_role || "member",
          enabled: item.enabled ?? true,
          login_url: item.login_url || `/api/v1/auth/oidc/${encodeURIComponent(item.slug)}/login`,
          created_at: item.created_at,
          updated_at: item.updated_at,
        };
      });
  },

  getOIDCLoginUrl(slug: string): string {
    return `/api/v1/auth/oidc/${encodeURIComponent(slug)}/login`;
  },

  async upsertOIDCProvider(payload: UpsertOIDCProviderRequest): Promise<OIDCProviderItem> {
    const raw = await requestJSON<
      { provider?: Partial<OIDCProviderItem> } & Partial<OIDCProviderItem>
    >("/api/v1/auth/oidc/providers", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const item = raw?.provider ?? raw ?? {};
    const slug = item.slug || payload.slug;
    return {
      slug,
      display_name: item.display_name || payload.display_name || slug,
      issuer_url: item.issuer_url ?? payload.issuer_url,
      client_id: item.client_id ?? payload.client_id,
      has_client_secret: item.has_client_secret ?? Boolean(payload.client_secret),
      scopes: Array.isArray(item.scopes) ? item.scopes : (payload.scopes ?? []),
      auto_provision: item.auto_provision ?? Boolean(payload.auto_provision),
      default_role: item.default_role || payload.default_role || "member",
      enabled: item.enabled ?? payload.enabled,
      login_url: item.login_url || `/api/v1/auth/oidc/${encodeURIComponent(slug)}/login`,
      created_at: item.created_at,
      updated_at: item.updated_at,
    };
  },

  deleteOIDCProvider(slug: string): Promise<void> {
    return requestJSON<void>(`/api/v1/auth/oidc/providers/${encodeURIComponent(slug)}`, {
      method: "DELETE",
    });
  },

  async listBackups(): Promise<BackupRecord[]> {
    const data = await requestJSON<
      { items?: BackupRecord[]; backups?: BackupRecord[] } | BackupRecord[] | null
    >("/api/v1/ops/backups");
    if (!data) return [];
    const list = Array.isArray(data) ? data : (data.items ?? data.backups ?? []);
    if (!Array.isArray(list)) return [];
    return list.map((b) => ({
      ...b,
      sha256: b.sha256 ?? "",
      size_bytes: typeof b.size_bytes === "number" ? b.size_bytes : 0,
      created_at: b.created_at ?? "",
    }));
  },

  async createBackup(
    labelOrOptions: string | BackupCreateRequest = "",
    keepLastN?: number,
  ): Promise<BackupRecord> {
    const req: BackupCreateRequest =
      typeof labelOrOptions === "string"
        ? {
            label: labelOrOptions,
            ...(typeof keepLastN === "number" && keepLastN > 0 ? { keep_last_n: keepLastN } : {}),
          }
        : labelOrOptions;
    const body: Record<string, unknown> = {
      label: req.label ?? "",
    };
    if (typeof req.keep_last_n === "number" && req.keep_last_n > 0) {
      body.keep_last_n = req.keep_last_n;
    }
    if (req.require_full_dump !== undefined) {
      body.require_full_dump = Boolean(req.require_full_dump);
    }
    if (req.external_db_backup !== undefined) {
      body.external_db_backup = Boolean(req.external_db_backup);
    }
    const raw = await requestJSON<{ backup?: Partial<BackupRecord> } & Partial<BackupRecord>>(
      "/api/v1/ops/backups",
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
    const b = raw?.backup ?? raw ?? {};
    return {
      id: b.id ?? "",
      label: b.label ?? req.label ?? "",
      filename: b.filename,
      format: b.format,
      mode: b.mode,
      sha256: b.sha256 ?? "",
      size_bytes: typeof b.size_bytes === "number" ? b.size_bytes : 0,
      table_count: b.table_count,
      status: b.status,
      created_at: b.created_at ?? "",
    };
  },

  async verifyBackup(id: string): Promise<BackupVerifyResult> {
    const raw = await requestJSON<
      { result?: Partial<BackupVerifyResult> } & Partial<BackupVerifyResult>
    >(`/api/v1/ops/backups/${encodeURIComponent(id)}/verify`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const res = raw?.result ?? raw ?? {};
    return {
      id: res.id ?? id,
      valid: Boolean(res.valid),
      sha256_match: Boolean(res.sha256_match ?? res.valid),
      sha256: res.sha256,
      size_bytes: typeof res.size_bytes === "number" ? res.size_bytes : 0,
      table_count: res.table_count,
      checked_at: res.checked_at,
      error: res.error,
    };
  },

  async dryRunRestoreBackup(id: string): Promise<BackupDryRunResult> {
    type RawDryRun = Partial<BackupDryRunResult> & {
      tables_to_restore?: string[];
      backup_pg_major?: number;
      master_key_notice?: string;
    };
    const raw = await requestJSON<{ result?: RawDryRun; report?: RawDryRun } & RawDryRun>(
      `/api/v1/ops/backups/${encodeURIComponent(id)}/dry-run-restore`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const res = raw?.result ?? raw?.report ?? raw ?? {};
    const tables = Array.isArray(res.tables)
      ? res.tables
      : Array.isArray(res.tables_to_restore)
        ? res.tables_to_restore
        : [];
    const compatible = Boolean(res.compatible ?? res.valid ?? true);
    return {
      id: res.id ?? id,
      valid: Boolean(res.valid ?? compatible),
      compatible,
      tables,
      table_count: typeof res.table_count === "number" ? res.table_count : tables.length,
      pg_version:
        res.pg_version ||
        (typeof res.backup_pg_major === "number" && res.backup_pg_major > 0
          ? `PG${res.backup_pg_major}`
          : undefined),
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
      summary: res.summary ?? res.master_key_notice,
      checked_at: res.checked_at,
      error: res.error,
    };
  },

  checkSystemUpdates(options?: ApiRequestOptions): Promise<SystemUpdateStatus> {
    return requestJSON<SystemUpdateStatus>("/api/v1/system/update/check", {
      method: "POST",
      body: JSON.stringify({}),
      ...signalInit(options),
    });
  },

  getSystemUpgradePlan(target?: string, options?: ApiRequestOptions): Promise<SystemUpgradePlan> {
    const qs = target?.trim() ? `?target=${encodeURIComponent(target.trim())}` : "";
    return requestJSON<SystemUpgradePlan>(`/api/v1/system/update/plan${qs}`, signalInit(options));
  },

  setSystemUpdateChannel(channel: UpdateChannel): Promise<SystemUpdateStatus> {
    return requestJSON<SystemUpdateStatus>("/api/v1/system/update/channel", {
      method: "PUT",
      body: JSON.stringify({ channel }),
    });
  },

  dismissSystemUpdate(version: string): Promise<void> {
    return requestJSON<void>("/api/v1/system/update/dismiss", {
      method: "POST",
      body: JSON.stringify({ version }),
    });
  },

  async importOfflineUpdateBundle(
    file: File,
    options?: ApiRequestOptions,
  ): Promise<OfflineBundleImportResult> {
    const formData = new FormData();
    formData.append("bundle", file, file.name);
    const parsed = await requestFormData<OfflineBundleImportResult | undefined>(
      "/api/v1/system/update/import",
      formData,
      undefined,
      options,
    );
    return parsed ?? {};
  },

  applySystemUpdate(input: SystemUpgradeApplyRequest): Promise<SystemUpgradeJobResponse> {
    return requestJSON<SystemUpgradeJobResponse>("/api/v1/system/update/apply", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  rollbackSystemUpdate(
    input: SystemUpgradeRollbackRequest = {},
  ): Promise<SystemUpgradeJobResponse> {
    return requestJSON<SystemUpgradeJobResponse>("/api/v1/system/update/rollback", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  async probeServerBootId(
    options?: ApiRequestOptions,
  ): Promise<{ ok: boolean; bootId: string | null; version: string | null }> {
    try {
      const res = await requestResponse(
        "/api/v1/health",
        {
          method: "GET",
          cache: "no-store",
        },
        {
          signal: options?.signal,
          broadcastUnauthorized: false,
          throwOnError: false,
        },
      );
      const bootId = res.headers.get("X-FDBase-Boot-Id") || res.headers.get("x-fdbase-boot-id");
      if (!res.ok) {
        return { ok: false, bootId, version: null };
      }
      const data = (await res.json().catch(() => null)) as {
        status?: string;
        version?: string;
      } | null;
      return {
        ok: data?.status === "ok" || res.ok,
        bootId,
        version: data?.version ?? null,
      };
    } catch {
      return { ok: false, bootId: null, version: null };
    }
  },

  /**
   * Streams live OEM / systemd upgrade progress over SSE (`/api/v1/system/update/events`),
   * automatically reconnecting with `Last-Event-ID` across `fdbased` restarts and detecting
   * server boot transitions via `X-FDBase-Boot-Id`.
   */

  streamSystemUpdateEvents(params: {
    jobId?: string;
    lastEventId?: string;
    initialBootId?: string;
    reconnectDelayMs?: number;
    maxReconnectAttempts?: number;
    signal?: AbortSignal;
    onEvent: (ev: SystemUpgradeEvent) => void;
    onBootIdChanged?: (nextBootId: string, version?: string | null) => void;
    onReconnecting?: (attempt: number) => void;
    onError?: (err: Error) => void;
    onComplete?: () => void;
  }): () => void {
    const controller = new AbortController();
    const externalSignal = params.signal;
    const abortInternal = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", abortInternal, { once: true });
      }
    }

    const baseDelay = Math.max(100, params.reconnectDelayMs ?? 1200);
    const maxAttempts = params.maxReconnectAttempts ?? 45;
    let lastEventId = params.lastEventId ?? "";
    let baselineBootId = (params.initialBootId ?? "").trim();
    let bootNotified = false;

    const notifyBootIfChanged = (candidateBootId: string | null, version?: string | null) => {
      const next = (candidateBootId ?? "").trim();
      if (!next) return;
      if (!baselineBootId) {
        baselineBootId = next;
        return;
      }
      if (!bootNotified && next !== baselineBootId) {
        bootNotified = true;
        params.onBootIdChanged?.(next, version);
      }
    };

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        if (controller.signal.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          controller.signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });

    void (async () => {
      let attempt = 0;
      while (!controller.signal.aborted) {
        try {
          const qs = new URLSearchParams();
          if (params.jobId?.trim()) qs.set("job_id", params.jobId.trim());
          const url = qs.toString()
            ? `/api/v1/system/update/events?${qs.toString()}`
            : "/api/v1/system/update/events";

          const headers: Record<string, string> = {
            Accept: "text/event-stream",
          };
          if (lastEventId) {
            headers["Last-Event-ID"] = lastEventId;
          }

          const res = await requestResponse(
            url,
            {
              method: "GET",
              cache: "no-store",
              headers,
            },
            {
              signal: controller.signal,
              throwOnError: false,
            },
          );

          const headerBootId =
            res.headers.get("X-FDBase-Boot-Id") || res.headers.get("x-fdbase-boot-id");
          notifyBootIfChanged(headerBootId);

          if (!res.ok) {
            await throwResponseError(url, res);
          }

          attempt = 0;
          const reader = res.body?.getReader();
          if (!reader) {
            break;
          }

          const decoder = new TextDecoder();
          let buffer = "";
          let terminalReached = false;

          while (!controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const { frames, remainder } = drainSSEBuffer(buffer);
            buffer = remainder;
            for (const frame of frames) {
              if (frame.id) {
                lastEventId = frame.id;
              }
              try {
                const ev = JSON.parse(frame.data) as SystemUpgradeEvent;
                if (ev.id && !frame.id) {
                  lastEventId = ev.id;
                }
                params.onEvent(ev);
                if (isTerminalUpgradeEvent(ev)) {
                  terminalReached = true;
                }
              } catch {
                // Ignore non-JSON heartbeat/comment frames.
              }
            }
            if (terminalReached) {
              break;
            }
          }

          if (terminalReached) {
            // Confirm new boot_id if server already restarted cleanly.
            const probe = await settingsApi.probeServerBootId({ signal: controller.signal });
            if (probe.ok) {
              notifyBootIfChanged(probe.bootId, probe.version);
            }
            params.onComplete?.();
            break;
          }
        } catch (err) {
          if (controller.signal.aborted || isAbortError(err)) {
            break;
          }
          // Probe /api/v1/health to detect server boot transition during restart.
          const probe = await settingsApi.probeServerBootId({ signal: controller.signal });
          if (probe.ok) {
            notifyBootIfChanged(probe.bootId, probe.version);
          }
        }

        if (controller.signal.aborted) break;
        attempt += 1;
        if (attempt > maxAttempts) {
          params.onError?.(new Error("Upgrade event stream timed out while reconnecting"));
          break;
        }
        params.onReconnecting?.(attempt);
        await sleep(Math.min(baseDelay * Math.min(attempt, 3), 3000));
      }
      externalSignal?.removeEventListener("abort", abortInternal);
    })();

    return () => {
      controller.abort();
      externalSignal?.removeEventListener("abort", abortInternal);
    };
  },
};
