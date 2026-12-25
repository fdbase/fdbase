import { ApiError, extractErrorMessage, requestJSON, type ApiRequestOptions } from "./http.ts";

export type PortalScopeType = "space" | "folder";
export type PortalLinkStatus = "active" | "expired" | "revoked";

export interface PublicPortalMeta {
  title: string;
  subtitle: string;
  space_name: string;
  scope_type: PortalScopeType;
  scope_label: string;
  password_required: boolean;
  unlocked: boolean;
  expires_at?: string;
}

export interface PublicPortalUnlockResponse {
  unlocked: boolean;
  expires_at: string;
}

export interface PortalTreeNode {
  path: string;
  name: string;
  title: string;
  summary?: string;
  is_dir: boolean;
  updated_at?: string;
  children?: PortalTreeNode[];
}

export interface PortalSearchHit {
  path: string;
  title: string;
  snippet: string;
  updated_at?: string;
}

export interface PublicPortalTreeResponse {
  title: string;
  default_doc_path: string;
  nodes: PortalTreeNode[];
  total_docs: number;
  query: string;
  search_hits: PortalSearchHit[];
}

export interface PublicPortalDocResponse {
  path: string;
  title: string;
  content_md: string;
  updated_at: string;
  published_version_no: number;
}

export interface PortalShareLink {
  id: string;
  target_type: PortalScopeType;
  target_path: string;
  title: string;
  subtitle: string;
  has_password: boolean;
  status: PortalLinkStatus;
  expires_at?: string;
  revoked_at?: string;
  created_at: string;
  updated_at: string;
}

export interface PortalShareLinkListResponse {
  items: PortalShareLink[];
  total: number;
}

export interface CreatePortalShareLinkInput {
  target_type?: PortalScopeType;
  target_path?: string;
  title?: string;
  subtitle?: string;
  password?: string;
  expires_in_days?: number;
  expires_at?: string;
}

export interface CreatePortalShareLinkResponse {
  portal: PortalShareLink;
  token: string;
}

export interface UpdatePortalShareLinkInput {
  title?: string;
  subtitle?: string;
  password?: string;
  clear_password?: boolean;
  expires_in_days?: number;
  clear_expiry?: boolean;
  revoked?: boolean;
}

export interface DeletePortalShareLinkResponse {
  deleted: boolean;
  id: string;
}

export class PortalApiError extends ApiError {
  readonly retryAfterSec?: number;

  constructor(
    status: number,
    message: string,
    detail?: string,
    code?: string,
    retryAfterSec?: number,
  ) {
    super(status, message, detail, code);
    this.name = "PortalApiError";
    this.retryAfterSec = retryAfterSec;
  }
}

function parseRetryAfterHeader(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return undefined;
}

/**
 * Sends a public portal request strictly using `X-Portal-Token` header + `credentials: "include"`.
 * Never appends the portal token to any URL path or query string, and never broadcasts global
 * workspace auth revocation on HTTP 401.
 */
async function requestPublicPortalJSON<T>(
  url: string,
  token: string,
  init?: RequestInit,
  opts?: { signal?: AbortSignal },
): Promise<T> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-Portal-Token": token,
  };
  if (typeof init?.body === "string" && init.body.length > 0) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(url, {
    credentials: "include",
    ...init,
    ...(opts?.signal && !init?.signal ? { signal: opts.signal } : {}),
    headers,
  });

  if (!res.ok) {
    const rawText = await res.text().catch(() => "");
    const { message, detail, code } = extractErrorMessage(res.status, rawText);
    const retryAfterSec =
      res.status === 429
        ? parseRetryAfterHeader(res.headers?.get?.("Retry-After") ?? null)
        : undefined;
    throw new PortalApiError(res.status, message, detail, code, retryAfterSec);
  }

  const text = await res.text();
  if (!text.trim()) return undefined as T;
  return JSON.parse(text) as T;
}

function normalizeTreeNodes(nodes: PortalTreeNode[] | null | undefined): PortalTreeNode[] {
  if (!Array.isArray(nodes)) return [];
  return nodes.map((node) => ({
    ...node,
    children: node.children ? normalizeTreeNodes(node.children) : undefined,
  }));
}

export const apiKbPortal = {
  // --- Public S4 Portal Endpoints (4 fixed exact paths, zero token in URL) ---

  async getPublicMeta(token: string, opts?: { signal?: AbortSignal }): Promise<PublicPortalMeta> {
    return requestPublicPortalJSON<PublicPortalMeta>(
      "/api/v1/public/portal/meta",
      token,
      { method: "GET" },
      opts,
    );
  },

  async unlockPublicPortal(
    token: string,
    password: string,
    opts?: { signal?: AbortSignal },
  ): Promise<PublicPortalUnlockResponse> {
    return requestPublicPortalJSON<PublicPortalUnlockResponse>(
      "/api/v1/public/portal/unlock",
      token,
      {
        method: "POST",
        body: JSON.stringify({ password }),
      },
      opts,
    );
  },

  async getPublicTree(
    token: string,
    params?: { q?: string },
    opts?: { signal?: AbortSignal },
  ): Promise<PublicPortalTreeResponse> {
    const q = params?.q?.trim();
    const qs = q ? `?${new URLSearchParams({ q }).toString()}` : "";
    const res = await requestPublicPortalJSON<PublicPortalTreeResponse>(
      `/api/v1/public/portal/tree${qs}`,
      token,
      { method: "GET" },
      opts,
    );
    return {
      ...res,
      nodes: normalizeTreeNodes(res?.nodes),
      search_hits: Array.isArray(res?.search_hits) ? res.search_hits : [],
      total_docs: typeof res?.total_docs === "number" ? res.total_docs : 0,
      query: typeof res?.query === "string" ? res.query : "",
      default_doc_path: typeof res?.default_doc_path === "string" ? res.default_doc_path : "",
    };
  },

  async getPublicDoc(
    token: string,
    path: string,
    opts?: { signal?: AbortSignal },
  ): Promise<PublicPortalDocResponse> {
    const qs = new URLSearchParams({ path }).toString();
    return requestPublicPortalJSON<PublicPortalDocResponse>(
      `/api/v1/public/portal/doc?${qs}`,
      token,
      { method: "GET" },
      opts,
    );
  },

  // --- Authenticated Space Admin Portal CRUD ---

  async listSpacePortals(
    slug: string,
    opts?: ApiRequestOptions,
  ): Promise<PortalShareLinkListResponse> {
    const res = await requestJSON<PortalShareLinkListResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/portals`,
      undefined,
      opts,
    );
    return {
      items: Array.isArray(res?.items) ? res.items : [],
      total: typeof res?.total === "number" ? res.total : 0,
    };
  },

  async createSpacePortal(
    slug: string,
    input: CreatePortalShareLinkInput,
    opts?: ApiRequestOptions,
  ): Promise<CreatePortalShareLinkResponse> {
    return requestJSON<CreatePortalShareLinkResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/portals`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async updateSpacePortal(
    slug: string,
    portalId: string,
    input: UpdatePortalShareLinkInput,
    opts?: ApiRequestOptions,
  ): Promise<PortalShareLink> {
    return requestJSON<PortalShareLink>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/portals/${encodeURIComponent(portalId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async deleteSpacePortal(
    slug: string,
    portalId: string,
    opts?: ApiRequestOptions,
  ): Promise<DeletePortalShareLinkResponse> {
    return requestJSON<DeletePortalShareLinkResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/portals/${encodeURIComponent(portalId)}`,
      { method: "DELETE" },
      opts,
    );
  },
};
