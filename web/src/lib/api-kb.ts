import { api } from "@/api";

import { type ApiRequestOptions, requestJSON } from "./http.ts";

export type KBRefineryStatus =
  | "pending"
  | "queued"
  | "parsing"
  | "indexed"
  | "partial"
  | "failed"
  | string;

export type KBRefineryTier = "auto" | "meta_only" | "tier0_builtin" | "tier1_sidecar" | "tier2_vlm";

export interface KBTreeEntry {
  id?: string;
  name: string;
  rel_path: string;
  kind: "folder" | "file";
  is_dir: boolean;
  size_bytes: number;
  mime_type: string;
  updated_at: string;
  pinned?: boolean;
  child_count?: number;
  has_error?: boolean;
  source_type?: "local" | "cloud" | "git" | string;
  cache_state?: "cached" | "none" | "partial" | string;
  refinery_status?: KBRefineryStatus;
  refinery_tier?: string;
  refinery_error?: string;
  sha256?: string;
  locked?: boolean;
  shared?: boolean;
}

export interface KBQuota {
  used_bytes: number;
  limit_bytes: number;
  trash_count: number;
}

export interface KBTreeResponse {
  space_slug: string;
  path: string;
  entries: KBTreeEntry[];
  pinned: KBTreeEntry[];
  quota: KBQuota;
}

export interface KBTreeBatchResponse {
  space_slug: string;
  children_by_path: Record<string, KBTreeEntry[]>;
  pinned: KBTreeEntry[];
  quota: KBQuota;
}

export interface KBMoveEntryResponse {
  moved: boolean;
  from_path: string;
  to_path: string;
  kind: string;
  updated_count: number;
}

export type KBBatchAction = "trash" | "move" | "reindex" | "pin" | "unpin";

export interface KBBatchResponse {
  action: KBBatchAction;
  succeeded: string[];
  failed: Array<{ path: string; error: string }>;
}

export interface KBPinResponse {
  path: string;
  pinned: boolean;
}

export interface GitTreeEntry {
  name: string;
  path: string;
  kind: "tree" | "blob";
  size: number;
  mode: string;
}

export interface GitTreeResponse {
  repository_id: string;
  ref: string;
  path: string;
  entries: GitTreeEntry[];
}

export interface KBRefinedChunk {
  id?: string;
  chunk_index?: number;
  parent_chunk_index?: number | null;
  block_type?: string;
  heading_path?: string[];
  content: string;
  page?: number;
  line_start?: number;
  line_end?: number;
  bbox?: number[];
  anchor_meta?: Record<string, unknown>;
}

export interface KBRefinedResponse {
  rel_path: string;
  refinery_status: KBRefineryStatus;
  refinery_tier: string;
  refinery_engine: string;
  refinery_error?: string;
  refinery_warnings: string[];
  chunks_count: number;
  page_count?: number;
  ocr_applied?: boolean;
  needs_ocr?: boolean;
  markdown: string;
  ir?: unknown;
  chunks?: KBRefinedChunk[];
}

export interface KBReindexRequest {
  path: string;
  tier?: "auto" | "tier0_builtin" | "tier1_sidecar" | "tier2_vlm";
  force?: boolean;
  ocr?: boolean;
}

export interface KBReindexResponse {
  accepted: boolean;
  rel_path: string;
  refinery_status: KBRefineryStatus;
  job_id?: string;
}

export interface KBRefineryStatusResponse {
  space_slug: string;
  sidecar_configured: boolean;
  sidecar_healthy: boolean;
  counts: {
    pending: number;
    queued: number;
    parsing: number;
    indexed: number;
    partial: number;
    failed: number;
  };
}

export type ScopedFileTicketMode = "read" | "write";

export interface ScopedFileTicketRequest {
  rel_path: string;
  plugin_id: string;
  mode?: ScopedFileTicketMode;
  ttl_seconds?: number;
}

export interface ScopedFileTicketResponse {
  ticket: string;
  expires_at: string;
  mode: ScopedFileTicketMode | string;
  space_slug: string;
  rel_path: string;
  plugin_id: string;
  sha256: string;
  size_bytes: number;
  mime_type: string;
  stream_url: string;
  preview_stream_url: string;
  preview_upload_url: string;
}

export type CollabTicketRole = "auto" | "editor" | "viewer";

export interface CollabTicketRequest {
  rel_path: string;
  plugin_id: string;
  role?: CollabTicketRole;
  ttl_seconds?: number;
}

export interface CollabTicketResponse {
  ticket: string;
  room_id: string;
  role: "editor" | "viewer" | string;
  expires_at: string;
  channel_url: string;
  space_slug: string;
  rel_path: string;
  plugin_id: string;
  max_frame_bytes: number;
}

function normalizeTreeEntry(raw: Partial<KBTreeEntry>): KBTreeEntry {
  const isDir = raw.is_dir ?? raw.kind === "folder";
  const relPath = (raw.rel_path ?? "").replace(/^\/+/, "");
  const name = raw.name || relPath.split("/").pop() || relPath;
  return {
    id: raw.id,
    name,
    rel_path: relPath,
    kind: isDir ? "folder" : "file",
    is_dir: isDir,
    size_bytes: typeof raw.size_bytes === "number" ? raw.size_bytes : 0,
    mime_type: raw.mime_type ?? "",
    updated_at: raw.updated_at ?? "",
    pinned: Boolean(raw.pinned),
    child_count: typeof raw.child_count === "number" ? raw.child_count : undefined,
    has_error: Boolean(raw.has_error),
    source_type: raw.source_type,
    cache_state: raw.cache_state,
    refinery_status: raw.refinery_status,
    refinery_tier: raw.refinery_tier,
    refinery_error: raw.refinery_error,
    sha256: raw.sha256,
    locked: Boolean(raw.locked),
    shared: Boolean(raw.shared),
  };
}

function normalizeQuota(raw?: Partial<KBQuota>): KBQuota {
  return {
    used_bytes: typeof raw?.used_bytes === "number" ? raw.used_bytes : 0,
    limit_bytes: typeof raw?.limit_bytes === "number" ? raw.limit_bytes : 0,
    trash_count: typeof raw?.trash_count === "number" ? raw.trash_count : 0,
  };
}

export const apiKb = {
  async getTree(
    slug: string,
    path = "",
    opts?: ApiRequestOptions & { includeCounts?: boolean },
  ): Promise<KBTreeResponse> {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    if (opts?.includeCounts !== false) params.set("include_counts", "true");
    const qs = params.toString();
    const res = await requestJSON<KBTreeResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/tree${qs ? `?${qs}` : ""}`,
      undefined,
      opts,
    );
    return {
      space_slug: res.space_slug || slug,
      path: res.path ?? path,
      entries: Array.isArray(res.entries) ? res.entries.map(normalizeTreeEntry) : [],
      pinned: Array.isArray(res.pinned) ? res.pinned.map(normalizeTreeEntry) : [],
      quota: normalizeQuota(res.quota),
    };
  },

  async getTreeWithFallback(
    slug: string,
    path = "",
    opts?: ApiRequestOptions & { includeCounts?: boolean },
  ): Promise<KBTreeResponse> {
    try {
      return await this.getTree(slug, path, opts);
    } catch (err) {
      if (opts?.signal?.aborted) throw err;
      // Graceful fallback for older backends without /tree
      const fallback = await api.listSpaceFiles(slug, path, { signal: opts?.signal });
      const entries = (fallback.items ?? []).map((item) =>
        normalizeTreeEntry({
          name: item.name,
          rel_path: item.rel_path,
          is_dir: item.is_dir,
          kind: item.is_dir ? "folder" : "file",
          size_bytes: item.size_bytes,
          mime_type: item.mime_type,
          updated_at: item.updated_at,
        }),
      );
      return {
        space_slug: slug,
        path,
        entries,
        pinned: [],
        quota: { used_bytes: 0, limit_bytes: 0, trash_count: 0 },
      };
    }
  },

  async getTreeBatch(
    slug: string,
    paths: string[],
    opts?: ApiRequestOptions,
  ): Promise<KBTreeBatchResponse> {
    const res = await requestJSON<KBTreeBatchResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/tree/batch`,
      {
        method: "POST",
        body: JSON.stringify({ paths }),
      },
      opts,
    );
    const normalizedMap: Record<string, KBTreeEntry[]> = {};
    for (const [k, list] of Object.entries(res.children_by_path ?? {})) {
      normalizedMap[k] = Array.isArray(list) ? list.map(normalizeTreeEntry) : [];
    }
    return {
      space_slug: res.space_slug || slug,
      children_by_path: normalizedMap,
      pinned: Array.isArray(res.pinned) ? res.pinned.map(normalizeTreeEntry) : [],
      quota: normalizeQuota(res.quota),
    };
  },

  moveEntry(
    slug: string,
    body: { from_path: string; to_path: string },
  ): Promise<KBMoveEntryResponse> {
    return requestJSON<KBMoveEntryResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/entries/move`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  },

  batchEntries(
    slug: string,
    body: { action: KBBatchAction; paths: string[]; target_dir?: string },
  ): Promise<KBBatchResponse> {
    return requestJSON<KBBatchResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/entries/batch`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    );
  },

  pinEntry(
    slug: string,
    body: { path: string; kind: "folder" | "file"; pinned: boolean },
  ): Promise<KBPinResponse> {
    return requestJSON<KBPinResponse>(`/api/v1/spaces/${encodeURIComponent(slug)}/entries/pin`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  },

  async getGitTree(
    repoId: string,
    opts?: ApiRequestOptions & { ref?: string; path?: string },
  ): Promise<GitTreeResponse> {
    const params = new URLSearchParams();
    if (opts?.ref) params.set("ref", opts.ref);
    if (opts?.path) params.set("path", opts.path);
    const qs = params.toString();
    const res = await requestJSON<GitTreeResponse>(
      `/api/v1/git/repositories/${encodeURIComponent(repoId)}/tree${qs ? `?${qs}` : ""}`,
      undefined,
      opts,
    );
    return {
      repository_id: res.repository_id || repoId,
      ref: res.ref || opts?.ref || "",
      path: res.path ?? opts?.path ?? "",
      entries: Array.isArray(res.entries) ? res.entries : [],
    };
  },

  async getRefinedFile(
    slug: string,
    path: string,
    format: "markdown" | "ir" | "chunks" = "markdown",
    opts?: ApiRequestOptions,
  ): Promise<KBRefinedResponse> {
    const params = new URLSearchParams({ path, format });
    const res = await requestJSON<KBRefinedResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/files/refined?${params.toString()}`,
      undefined,
      opts,
    );
    return {
      rel_path: res.rel_path || path,
      refinery_status: res.refinery_status || "pending",
      refinery_tier: res.refinery_tier || "",
      refinery_engine: res.refinery_engine || "",
      refinery_error: res.refinery_error,
      refinery_warnings: Array.isArray(res.refinery_warnings) ? res.refinery_warnings : [],
      chunks_count: typeof res.chunks_count === "number" ? res.chunks_count : 0,
      page_count: res.page_count,
      ocr_applied: Boolean(res.ocr_applied),
      needs_ocr: Boolean(res.needs_ocr),
      markdown: res.markdown ?? "",
      ir: res.ir,
      chunks: Array.isArray(res.chunks) ? res.chunks : undefined,
    };
  },

  reindexFile<T = KBReindexResponse>(slug: string, body: KBReindexRequest): Promise<T> {
    return requestJSON<T>(`/api/v1/spaces/${encodeURIComponent(slug)}/files/reindex`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  },

  getRefineryStatus(slug: string, opts?: ApiRequestOptions): Promise<KBRefineryStatusResponse> {
    return requestJSON<KBRefineryStatusResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/refinery/status`,
      undefined,
      opts,
    );
  },

  getPageImageUrl(slug: string, path: string, page: number): string {
    const params = new URLSearchParams({
      path,
      page: String(Math.max(1, Math.trunc(page))),
    });
    return `/api/v1/spaces/${encodeURIComponent(slug)}/files/page-image?${params.toString()}`;
  },

  issueScopedFileTicket(
    spaceSlug: string,
    body: ScopedFileTicketRequest,
    opts?: ApiRequestOptions,
  ): Promise<ScopedFileTicketResponse> {
    return requestJSON<ScopedFileTicketResponse>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/scoped-ticket`,
      {
        method: "POST",
        body: JSON.stringify({
          rel_path: body.rel_path,
          plugin_id: body.plugin_id,
          ...(body.mode ? { mode: body.mode } : {}),
          ...(typeof body.ttl_seconds === "number" ? { ttl_seconds: body.ttl_seconds } : {}),
        }),
      },
      opts,
    );
  },

  issueCollabTicket(
    spaceSlug: string,
    body: CollabTicketRequest,
    opts?: ApiRequestOptions,
  ): Promise<CollabTicketResponse> {
    return requestJSON<CollabTicketResponse>(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/files/collab-ticket`,
      {
        method: "POST",
        body: JSON.stringify({
          rel_path: body.rel_path,
          plugin_id: body.plugin_id,
          ...(body.role ? { role: body.role } : {}),
          ...(typeof body.ttl_seconds === "number" ? { ttl_seconds: body.ttl_seconds } : {}),
        }),
      },
      opts,
    );
  },
};

export function issueScopedFileTicket(
  spaceSlug: string,
  body: ScopedFileTicketRequest,
  opts?: ApiRequestOptions,
): Promise<ScopedFileTicketResponse> {
  return apiKb.issueScopedFileTicket(spaceSlug, body, opts);
}

export function issueCollabTicket(
  spaceSlug: string,
  body: CollabTicketRequest,
  opts?: ApiRequestOptions,
): Promise<CollabTicketResponse> {
  return apiKb.issueCollabTicket(spaceSlug, body, opts);
}
