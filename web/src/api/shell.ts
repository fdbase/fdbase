import type { BrandConfig } from "../lib/brand.ts";
import {
  ApiError,
  clearEtagCache,
  requestJSON,
  signalInit,
  type ApiRequestOptions,
} from "../lib/http.ts";
import type {
  AuthMeResponse,
  CapabilitiesResponse,
  ComputeNodeEnrollRequest,
  ComputeNodeEnrollResponse,
  SetupStatusResponse,
  SpaceKind,
  SpaceSummary,
  SystemInfo,
  SystemUpdateStatus,
} from "../types.ts";

export type PreviewRenderMode = "stream_pdf" | "iframe";
export type PreviewAccessMode = "view" | "edit";
export type PreviewSlotPlatform = "web" | "desktop" | "mobile";

export interface SlotFileMatch {
  extensions?: string[];
  mime_types?: string[];
  max_bytes?: number;
}

export interface SlotMobileFallback {
  mode?: string;
  title_zh?: string;
  title_en?: string;
  hint_zh?: string;
  hint_en?: string;
  action_label_zh?: string;
  action_label_en?: string;
}

export interface PreviewTabSlotMeta extends Record<string, unknown> {
  render_mode?: PreviewRenderMode | string;
  default_for_binary?: boolean;
  file_match?: SlotFileMatch;
  modes?: Array<PreviewAccessMode | string>;
  platforms?: Array<PreviewSlotPlatform | string>;
  mobile_fallback?: SlotMobileFallback;
  session_endpoint?: string;
  render_tool?: string;
  session_tool?: string;
  status_tool?: string;
}

export interface UIManifestSlotContribution {
  id: string;
  slot: string;
  extension?: string;
  title?: string;
  title_zh?: string;
  icon?: string;
  path?: string;
  uri_pattern?: string;
  nav_key?: string;
  route_slugs?: string[];
  hash_format?: "standard" | "spaces" | "tables";
  uri_providers?: string[];
  uri_kinds?: string[];
  full_height?: boolean;
  max_width_class?: string;
  show_header_space_context?: boolean;
  keep_nav_on_space_switch?: boolean;
  override_builtin?: boolean;
  order?: number;
  capability?: string;
  render_tier?: "builtin" | "l1_block" | "l2_iframe" | "l3_iframe" | string;
  entry_url?: string;
  meta?: PreviewTabSlotMeta | Record<string, unknown>;
}

export interface UIManifestTrustedEsmDescriptor {
  plugin_id: string;
  version: string;
  sha256: string;
  entry: string;
  entry_url: string;
  slots?: string[];
  sdk_version?: string;
  host_sdk_range?: string;
  mobile_fallback?: string;
  official_signed?: boolean;
  enterprise_signed?: boolean;
  render_mode?: string;
  fallback_view_id?: string;
}

export interface UIManifestResponse {
  profile?: string;
  etag?: string;
  allowed_entry_origins?: string[];
  prefer_remote_views?: boolean | string[];
  capabilities?: Record<string, boolean> | string[];
  extensions?: Array<{
    slug: string;
    enabled?: boolean;
    status?: string;
    capabilities?: string[];
  }>;
  slots?: UIManifestSlotContribution[];
  trusted_esm?: UIManifestTrustedEsmDescriptor[];
}

export interface ShellBootstrapResponse {
  setup?: SetupStatusResponse;
  brand?: Partial<BrandConfig> & Record<string, unknown>;
  me?: AuthMeResponse | null;
  auth_disabled?: boolean;
  system_info?: SystemInfo | null;
  spaces?: SpaceSummary[];
  pending_approvals_count?: number;
  update_status?: SystemUpdateStatus | null;
  capabilities?: Record<string, boolean> | string[];
  ui_manifest?: UIManifestResponse | null;
}

async function requestOptionalJSON<T>(url: string, options?: ApiRequestOptions): Promise<T | null> {
  try {
    return await requestJSON<T>(url, signalInit(options), {
      signal: options?.signal,
      etag: options?.etag ?? true,
      broadcastUnauthorized: false,
    });
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
      return null;
    }
    throw err;
  }
}

export const shellApi = {
  /**
   * 1-RTT aggregated shell bootstrap endpoint with ETag/304 support.
   * Returns `null` when the backend does not expose `/api/v1/shell/bootstrap` (404),
   * allowing callers to seamlessly fall back to parallel legacy requests.
   */
  getShellBootstrap(options?: ApiRequestOptions): Promise<ShellBootstrapResponse | null> {
    return requestOptionalJSON<ShellBootstrapResponse>("/api/v1/shell/bootstrap", options);
  },

  /**
   * Fetches dynamic extension UI slot manifest (RBAC pre-filtered) with ETag/304 caching.
   * Returns `null` on 404 so older backends degrade seamlessly without errors.
   */
  getUIManifest(options?: ApiRequestOptions): Promise<UIManifestResponse | null> {
    return requestOptionalJSON<UIManifestResponse>("/api/v1/extensions/ui-manifest", options);
  },

  /**
   * Lightweight approval badge count. Uses `/api/v1/approvals/count?status=pending` when available,
   * and falls back to `/api/v1/approvals?status=pending&limit=1` or count field without downloading full payloads.
   */
  async getPendingApprovalsCount(options?: ApiRequestOptions): Promise<number> {
    try {
      const res = await requestJSON<{ count?: number; pending?: number; total?: number }>(
        "/api/v1/approvals/count?status=pending",
        signalInit(options),
        { signal: options?.signal, broadcastUnauthorized: false },
      );
      const count = res?.count ?? res?.pending ?? res?.total;
      if (typeof count === "number" && Number.isFinite(count)) {
        return Math.max(0, Math.trunc(count));
      }
    } catch (err) {
      if (!(err instanceof ApiError && (err.status === 404 || err.status === 405))) {
        throw err;
      }
    }
    const fallback = await requestJSON<
      { total?: number; count?: number; items?: unknown[] } | unknown[]
    >("/api/v1/approvals?status=pending", signalInit(options), {
      signal: options?.signal,
      broadcastUnauthorized: false,
    });
    if (Array.isArray(fallback)) return fallback.length;
    if (typeof fallback?.total === "number") return Math.max(0, Math.trunc(fallback.total));
    if (typeof fallback?.count === "number") return Math.max(0, Math.trunc(fallback.count));
    return Array.isArray(fallback?.items) ? fallback.items.length : 0;
  },

  getCapabilities(options?: ApiRequestOptions): Promise<CapabilitiesResponse> {
    return requestJSON<CapabilitiesResponse>("/api/v1/capabilities", signalInit(options), {
      signal: options?.signal,
      etag: options?.etag ?? true,
    });
  },

  getSetupStatus(): Promise<SetupStatusResponse> {
    return requestJSON<SetupStatusResponse>("/api/v1/setup/status");
  },

  getBrand(): Promise<Partial<BrandConfig> & Record<string, unknown>> {
    return requestJSON<Partial<BrandConfig> & Record<string, unknown>>("/api/v1/brand", undefined, {
      etag: true,
    });
  },

  getMe(): Promise<AuthMeResponse> {
    return requestJSON<AuthMeResponse>("/api/v1/auth/me");
  },

  async logout(): Promise<void> {
    clearEtagCache();
    try {
      await requestJSON<void>("/api/v1/auth/logout", {
        method: "POST",
      });
    } finally {
      clearEtagCache();
    }
  },

  getSystemInfo(options?: ApiRequestOptions): Promise<SystemInfo> {
    return requestJSON<SystemInfo>("/api/v1/system/info", signalInit(options));
  },

  listSpaces(options?: ApiRequestOptions): Promise<{ items: SpaceSummary[] }> {
    return requestJSON<{ items: SpaceSummary[] }>("/api/v1/spaces", signalInit(options));
  },

  createSpace(input: {
    slug: string;
    name: string;
    kind: SpaceKind;
    description: string;
    model_policy?: "any" | "local_only" | string;
  }): Promise<SpaceSummary> {
    return requestJSON<SpaceSummary>("/api/v1/spaces", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  getSystemUpdateStatus(options?: ApiRequestOptions): Promise<SystemUpdateStatus> {
    return requestJSON<SystemUpdateStatus>("/api/v1/system/update", signalInit(options));
  },

  snoozeSystemUpdate(version: string, days = 7): Promise<void> {
    return requestJSON<void>("/api/v1/system/update/snooze", {
      method: "POST",
      body: JSON.stringify({ version, days }),
    });
  },

  enrollComputeNode(input: ComputeNodeEnrollRequest): Promise<ComputeNodeEnrollResponse> {
    return requestJSON<ComputeNodeEnrollResponse>("/api/v1/compute-nodes/enroll", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  async listAgentRuns(
    params?: { space_slug?: string; limit?: number },
    options?: ApiRequestOptions,
  ): Promise<HeadlessAgentRunItem[]> {
    const qs = new URLSearchParams();
    if (params?.space_slug?.trim()) qs.set("space_slug", params.space_slug.trim());
    if (typeof params?.limit === "number" && params.limit > 0) {
      qs.set("limit", String(Math.trunc(params.limit)));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const data = await requestOptionalJSON<
      | { items?: HeadlessAgentRunItem[] | null; runs?: HeadlessAgentRunItem[] | null }
      | HeadlessAgentRunItem[]
    >(`/api/v1/agent/runs${suffix}`, { ...options, etag: false });
    if (!data) return [];
    if (Array.isArray(data)) return data;
    if (Array.isArray(data.items)) return data.items;
    if (Array.isArray(data.runs)) return data.runs;
    return [];
  },

  async createAgentRun(
    input: { space_slug?: string; prompt: string; wait?: boolean },
    options?: ApiRequestOptions,
  ): Promise<HeadlessAgentRunItem> {
    const res = await requestJSON<{ run?: HeadlessAgentRunItem } | HeadlessAgentRunItem>(
      "/api/v1/agent/runs",
      {
        method: "POST",
        body: JSON.stringify(input),
        ...signalInit(options),
      },
    );
    if (res && typeof res === "object" && "run" in res && res.run) {
      return res.run;
    }
    return res as HeadlessAgentRunItem;
  },

  cancelAgentRun(runId: string, options?: ApiRequestOptions): Promise<void> {
    return requestJSON<void>(`/api/v1/agent/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
      ...signalInit(options),
    });
  },
};

export interface HeadlessAgentRunItem {
  id: string;
  space_slug?: string;
  prompt?: string;
  summary?: string;
  status: string;
  created_at?: string;
  updated_at?: string;
}
