/**
 * settingsApiCompat — Thin defensive typed wrappers over `apiClient` and `nativeBridge`
 * for ZC-10/12/13/20/22/23/28/30 endpoints without editing `lib/api.ts` or `lib/types.ts`.
 */
import { apiClient } from "../../lib/api";
import { nativeBridge } from "../../lib/native";
import type {
  CreateProviderRequest,
  DiagnosticsPreferences,
  FallbackProfile,
  McpServerSummary,
  ProviderKind,
  ProviderSummary,
  UpdateMcpServerRequest,
  UpdateProviderRequest,
  UsageSummary,
} from "../../lib/types";

/* ── Provider Extended Types (ZC-10 / ZC-20 / ZC-22) ───────────────────── */

export interface ModelCapabilityOverride {
  display_name?: string;
  context_window?: number;
  thinking?: boolean;
  vision?: boolean;
  tool_use?: boolean;
  disabled?: boolean;
  default_effort?: string;
  extra_body?: Record<string, unknown>;
}

export interface ProviderSummaryExtended extends ProviderSummary {
  extra_headers_json?: Record<string, string> | null;
  model_configs_json?: Record<string, ModelCapabilityOverride> | null;
  sort_order?: number;
}

export interface UpdateProviderExtendedRequest extends UpdateProviderRequest {
  extra_headers_json?: Record<string, string> | null;
  model_configs_json?: Record<string, ModelCapabilityOverride> | null;
  sort_order?: number;
}

export interface CreateProviderExtendedRequest extends CreateProviderRequest {
  extra_headers_json?: Record<string, string> | null;
  model_configs_json?: Record<string, ModelCapabilityOverride> | null;
}

export interface FetchProviderModelsRequest {
  kind: ProviderKind;
  base_url: string;
  api_key?: string;
  provider_id?: string;
}

export interface FetchProviderModelsResponse {
  models: string[];
}

export interface ModelRolesConfig {
  default_chat: string;
  fast_auxiliary: string;
  compaction: string;
  subagent: string;
}

export interface UsageDayBreakdown {
  date: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export interface UsageProviderBreakdown {
  provider: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export interface ExtendedUsageSummary extends UsageSummary {
  by_day?: UsageDayBreakdown[];
  by_provider?: UsageProviderBreakdown[];
}

/* ── MCP Extended Types (ZC-13) ────────────────────────────────────────── */

export interface McpToolStat {
  call_count: number;
  error_count: number;
  avg_latency_ms?: number | null;
  last_latency_ms?: number | null;
  last_error?: string | null;
}

export interface McpServerExtended extends McpServerSummary {
  disabled_tools?: string[];
  disabled_tools_json?: string[];
  tool_stats?: Record<string, McpToolStat>;
  tool_stats_json?: Record<string, McpToolStat>;
}

/* ── Native Edge Extended Types (ZC-12 / ZC-22 / ZC-23) ────────────────── */

export interface PermissionWhitelistRule {
  id: string;
  kind: "bash_prefix" | "mcp_tool";
  pattern: string;
  workspace_path?: string | null;
  created_at?: string;
}

export type HarnessOwnMemoryMode = "FdbaseManaged" | "HarnessOwn" | "BothWarned";

export interface HarnessOwnMemoryDescriptor {
  mode: HarnessOwnMemoryMode;
  shared_risk: boolean;
  detected_paths?: string[];
  summary?: string;
}

export interface NetworkProxyConfig {
  http_proxy: string;
  https_proxy: string;
  no_proxy: string;
  custom_ca_pem_path: string;
}

export interface PendingCrashReport {
  id: string;
  created_at: string;
  summary: string;
  size_bytes?: number;
}

/* ── Safe Native Bridge Dynamic Invoker ────────────────────────────────── */

function getOptionalNativeMethod<T extends (...args: never[]) => unknown>(
  name: string,
): T | null {
  try {
    const fn = Reflect.get(nativeBridge as unknown as Record<string, unknown>, name);
    return typeof fn === "function" ? (fn as T) : null;
  } catch {
    return null;
  }
}

/* ── API Wrappers ──────────────────────────────────────────────────────── */

export const settingsApiCompat = {
  async cloneProvider(id: string): Promise<ProviderSummary> {
    return apiClient.post<ProviderSummary>(
      `/api/v1/providers/${encodeURIComponent(id)}/clone`,
      {},
    );
  },

  async fetchProviderModels(
    req: FetchProviderModelsRequest,
  ): Promise<FetchProviderModelsResponse> {
    const raw = await apiClient.post<FetchProviderModelsResponse | string[]>(
      "/api/v1/providers/fetch-models",
      req,
    );
    if (Array.isArray(raw)) {
      return { models: raw.filter((m): m is string => typeof m === "string") };
    }
    return {
      models: Array.isArray(raw?.models) ? raw.models : [],
    };
  },

  async createProviderExtended(
    req: CreateProviderExtendedRequest,
  ): Promise<ProviderSummary> {
    return apiClient.post<ProviderSummary>("/api/v1/providers", req);
  },

  async updateProviderExtended(
    id: string,
    req: UpdateProviderExtendedRequest,
  ): Promise<ProviderSummary> {
    return apiClient.patch<ProviderSummary>(
      `/api/v1/providers/${encodeURIComponent(id)}`,
      req,
    );
  },

  async getModelRoles(): Promise<ModelRolesConfig> {
    const fallback: ModelRolesConfig = {
      default_chat: "",
      fast_auxiliary: "",
      compaction: "",
      subagent: "",
    };
    try {
      const raw = await apiClient.get<{ model_roles?: Partial<ModelRolesConfig> }>(
        "/api/v1/system/settings",
      );
      if (raw?.model_roles) {
        return {
          default_chat: raw.model_roles.default_chat ?? "",
          fast_auxiliary: raw.model_roles.fast_auxiliary ?? "",
          compaction: raw.model_roles.compaction ?? "",
          subagent: raw.model_roles.subagent ?? "",
        };
      }
    } catch {
      // Fallback to local desktop prefs if server endpoint is unavailable
      try {
        const state = await nativeBridge.appStateGet();
        const stored = state.extra?.model_roles as Partial<ModelRolesConfig> | undefined;
        if (stored) {
          return {
            default_chat: stored.default_chat ?? "",
            fast_auxiliary: stored.fast_auxiliary ?? "",
            compaction: stored.compaction ?? "",
            subagent: stored.subagent ?? "",
          };
        }
      } catch {
        // ignore
      }
    }
    return fallback;
  },

  async patchModelRoles(roles: ModelRolesConfig): Promise<ModelRolesConfig> {
    try {
      const res = await apiClient.patch<{ model_roles?: Partial<ModelRolesConfig> }>(
        "/api/v1/system/settings",
        { model_roles: roles },
      );
      if (res?.model_roles) {
        return {
          default_chat: res.model_roles.default_chat ?? roles.default_chat,
          fast_auxiliary: res.model_roles.fast_auxiliary ?? roles.fast_auxiliary,
          compaction: res.model_roles.compaction ?? roles.compaction,
          subagent: res.model_roles.subagent ?? roles.subagent,
        };
      }
      return roles;
    } catch {
      await nativeBridge
        .appStatePatch({ extra: { model_roles: roles } })
        .catch(() => undefined);
      return roles;
    }
  },

  async getExtendedUsageSummary(days: number): Promise<ExtendedUsageSummary> {
    const raw = await apiClient.getUsageSummary(days);
    return raw as ExtendedUsageSummary;
  },

  async updateMcpDisabledTools(
    serverId: string,
    disabledTools: string[],
  ): Promise<McpServerSummary> {
    const payload: UpdateMcpServerRequest & { disabled_tools: string[] } = {
      disabled_tools: disabledTools,
    };
    return apiClient.patch<McpServerSummary>(
      `/api/v1/mcp/servers/${encodeURIComponent(serverId)}`,
      payload,
    );
  },

  /* ── Native Edge Compat Methods ─────────────────────────────────────── */

  async fallbackClearHealth(profileId?: string): Promise<FallbackProfile[]> {
    const fn = getOptionalNativeMethod<
      (id?: string) => Promise<FallbackProfile[] | { profiles: FallbackProfile[] }>
    >("fallbackClearHealth");
    if (fn) {
      const res = await fn(profileId);
      if (Array.isArray(res)) return res;
      if (Array.isArray(res?.profiles)) return res.profiles;
    }
    // Graceful fallback: clear cooldown fields via fallbackSetProfiles
    const current = await nativeBridge.fallbackStatus().catch(() => [] as FallbackProfile[]);
    const cleared = current.map((fp) =>
      !profileId || fp.id === profileId
        ? {
            ...fp,
            healthState: "healthy" as const,
            cooldownUntil: null,
            cooldownRemainingSecs: 0,
            healthReason: null,
          }
        : fp,
    );
    await nativeBridge.fallbackSetProfiles(cleared).catch(() => undefined);
    return cleared;
  },

  async permissionRulesList(): Promise<PermissionWhitelistRule[]> {
    const fn = getOptionalNativeMethod<() => Promise<PermissionWhitelistRule[]>>(
      "permissionRulesList",
    );
    if (fn) {
      return fn().catch(() => []);
    }
    try {
      const state = await nativeBridge.appStateGet();
      const stored = state.extra?.permission_rules;
      return Array.isArray(stored) ? (stored as PermissionWhitelistRule[]) : [];
    } catch {
      return [];
    }
  },

  async permissionRulesRevoke(ruleId: string): Promise<boolean> {
    const fn = getOptionalNativeMethod<(id: string) => Promise<boolean>>(
      "permissionRulesRevoke",
    );
    if (fn) {
      return fn(ruleId);
    }
    const existing = await settingsApiCompat.permissionRulesList();
    const next = existing.filter((r) => r.id !== ruleId);
    await nativeBridge
      .appStatePatch({ extra: { permission_rules: next } })
      .catch(() => undefined);
    return true;
  },

  async permissionRulesRestore(rule: PermissionWhitelistRule): Promise<boolean> {
    const fn = getOptionalNativeMethod<(r: PermissionWhitelistRule) => Promise<boolean>>(
      "permissionRulesAdd",
    );
    if (fn) {
      return fn(rule);
    }
    const existing = await settingsApiCompat.permissionRulesList();
    const next = [...existing.filter((r) => r.id !== rule.id), rule];
    await nativeBridge
      .appStatePatch({ extra: { permission_rules: next } })
      .catch(() => undefined);
    return true;
  },

  async harnessOwnMemoryDescribe(): Promise<HarnessOwnMemoryDescriptor> {
    const fn = getOptionalNativeMethod<() => Promise<HarnessOwnMemoryDescriptor>>(
      "harnessOwnMemoryDescribe",
    );
    if (fn) {
      return fn().catch(() => ({
        mode: "FdbaseManaged",
        shared_risk: false,
      }));
    }
    try {
      const state = await nativeBridge.appStateGet();
      const mode = state.extra?.harness_own_memory_mode as HarnessOwnMemoryMode | undefined;
      if (mode === "HarnessOwn" || mode === "BothWarned" || mode === "FdbaseManaged") {
        return {
          mode,
          shared_risk: mode !== "FdbaseManaged",
        };
      }
    } catch {
      // ignore
    }
    return { mode: "FdbaseManaged", shared_risk: false };
  },

  async harnessOwnMemorySetMode(
    mode: HarnessOwnMemoryMode,
  ): Promise<HarnessOwnMemoryDescriptor> {
    const fn = getOptionalNativeMethod<
      (m: HarnessOwnMemoryMode) => Promise<HarnessOwnMemoryDescriptor>
    >("harnessOwnMemorySetMode");
    if (fn) {
      return fn(mode);
    }
    await nativeBridge
      .appStatePatch({ extra: { harness_own_memory_mode: mode } })
      .catch(() => undefined);
    return { mode, shared_risk: mode !== "FdbaseManaged" };
  },

  async networkProxyGet(): Promise<NetworkProxyConfig> {
    const empty: NetworkProxyConfig = {
      http_proxy: "",
      https_proxy: "",
      no_proxy: "localhost,127.0.0.1,::1",
      custom_ca_pem_path: "",
    };
    const fn = getOptionalNativeMethod<() => Promise<Partial<NetworkProxyConfig>>>(
      "networkProxyGet",
    );
    if (fn) {
      const res = await fn().catch(() => empty);
      return {
        http_proxy: res.http_proxy ?? "",
        https_proxy: res.https_proxy ?? "",
        no_proxy: res.no_proxy ?? empty.no_proxy,
        custom_ca_pem_path: res.custom_ca_pem_path ?? "",
      };
    }
    try {
      const state = await nativeBridge.appStateGet();
      const saved = state.extra?.network_proxy as Partial<NetworkProxyConfig> | undefined;
      if (saved) {
        return {
          http_proxy: saved.http_proxy ?? "",
          https_proxy: saved.https_proxy ?? "",
          no_proxy: saved.no_proxy ?? empty.no_proxy,
          custom_ca_pem_path: saved.custom_ca_pem_path ?? "",
        };
      }
    } catch {
      // ignore
    }
    return empty;
  },

  async networkProxySet(config: NetworkProxyConfig): Promise<NetworkProxyConfig> {
    const fn = getOptionalNativeMethod<
      (c: NetworkProxyConfig) => Promise<NetworkProxyConfig>
    >("networkProxySet");
    if (fn) {
      return fn(config);
    }
    await nativeBridge
      .appStatePatch({ extra: { network_proxy: config } })
      .catch(() => undefined);
    return config;
  },

  async diagnosticsPreferencesPatch(
    patch: Partial<Pick<DiagnosticsPreferences, "offlineMode" | "crashReportingEnabled" | "telemetryEnabled">>,
  ): Promise<DiagnosticsPreferences | null> {
    const fn = getOptionalNativeMethod<
      (p: typeof patch) => Promise<DiagnosticsPreferences>
    >("diagnosticsPreferencesPatch");
    if (fn) {
      return fn(patch);
    }
    return null;
  },

  async diagnosticsResetInstallId(): Promise<DiagnosticsPreferences | null> {
    const fn = getOptionalNativeMethod<() => Promise<DiagnosticsPreferences>>(
      "diagnosticsResetInstallId",
    );
    if (fn) {
      return fn();
    }
    return null;
  },

  async diagnosticsCrashReportsList(): Promise<PendingCrashReport[]> {
    const fn = getOptionalNativeMethod<() => Promise<PendingCrashReport[]>>(
      "diagnosticsCrashReportsList",
    );
    if (fn) {
      return fn().catch(() => []);
    }
    return [];
  },

  async diagnosticsCrashReportSubmit(id: string): Promise<boolean> {
    const fn = getOptionalNativeMethod<(reportId: string) => Promise<boolean>>(
      "diagnosticsCrashReportSubmit",
    );
    if (fn) {
      return fn(id);
    }
    return true;
  },

  async diagnosticsCrashReportDismiss(id: string): Promise<boolean> {
    const fn = getOptionalNativeMethod<(reportId: string) => Promise<boolean>>(
      "diagnosticsCrashReportDismiss",
    );
    if (fn) {
      return fn(id);
    }
    return true;
  },
};
