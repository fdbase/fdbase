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

export interface UIManifestSlotContribution {
  id: string;
  slot: string;
  extension?: string;
  title?: string;
  title_zh?: string;
  icon?: string;
  nav_key?: string;
  order?: number;
  capability?: string;
  render_tier?: "builtin" | "l1_block" | "l2_iframe" | "l3_iframe" | string;
  entry_url?: string;
  meta?: Record<string, unknown>;
}

export interface UIManifestResponse {
  profile?: string;
  etag?: string;
  capabilities?: Record<string, boolean> | string[];
  extensions?: Array<{
    slug: string;
    enabled?: boolean;
    status?: string;
    capabilities?: string[];
  }>;
  slots?: UIManifestSlotContribution[];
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

export const shellApi = {
  /**
   * 1-RTT aggregated shell bootstrap endpoint with ETag/304 support.
   * Returns `null` when the backend does not expose `/api/v1/shell/bootstrap` (404),
   * allowing callers to seamlessly fall back to parallel legacy requests.
   */
  async getShellBootstrap(options?: ApiRequestOptions): Promise<ShellBootstrapResponse | null> {
    try {
      return await requestJSON<ShellBootstrapResponse>(
        "/api/v1/shell/bootstrap",
        signalInit(options),
        {
          signal: options?.signal,
          etag: options?.etag ?? true,
          broadcastUnauthorized: false,
        },
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
        return null;
      }
      throw err;
    }
  },

  /**
   * Fetches dynamic extension UI slot manifest (RBAC pre-filtered) with ETag/304 caching.
   * Returns `null` on 404 so older backends degrade seamlessly without errors.
   */
  async getUIManifest(options?: ApiRequestOptions): Promise<UIManifestResponse | null> {
    try {
      return await requestJSON<UIManifestResponse>(
        "/api/v1/extensions/ui-manifest",
        signalInit(options),
        {
          signal: options?.signal,
          etag: options?.etag ?? true,
          broadcastUnauthorized: false,
        },
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
        return null;
      }
      throw err;
    }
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
};
