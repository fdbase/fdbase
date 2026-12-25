import { requestJSON, type ApiRequestOptions } from "./http.ts";

export interface StorefrontFileMeta {
  file_id: string;
  rel_path: string;
  name: string;
  sha256: string;
  size_bytes: number;
  updated_at: string;
  lifecycle_status: string;
  published_version_no?: number | null;
  candidate_version_no?: number | null;
  review_state: string;
  authority_tier: string;
}

export interface StorefrontSubfolder {
  rel_path: string;
  name: string;
  display_title: string;
  summary: string;
  child_count: number;
  has_storefront: boolean;
  pinned: boolean;
  portal_visible: boolean;
  portal_sort_order: number;
  updated_at: string;
}

export interface StorefrontItem {
  id: string;
  name: string;
  rel_path: string;
  item_kind: "handbook" | "source_file";
  mime_type: string;
  size_bytes: number;
  pinned: boolean;
  lifecycle_status: string;
  review_state: string;
  authority_tier: string;
  published_version_no?: number | null;
  acl_restricted: boolean;
  updated_at: string;
}

export interface FolderStorefrontResponse {
  space_slug: string;
  folder_path: string;
  folder_name: string;
  is_root: boolean;
  view: "published" | "draft";
  can_edit: boolean;
  display_title: string;
  summary: string;
  storefront_file_path: string;
  portal_visible: boolean;
  portal_sort_order: number;
  has_storefront: boolean;
  storefront_file?: StorefrontFileMeta;
  content_md: string;
  subfolders: StorefrontSubfolder[];
  handbooks: StorefrontItem[];
  source_files: StorefrontItem[];
}

export interface PatchFolderMetaInput {
  path: string;
  display_title?: string;
  summary?: string;
  storefront_file_path?: string;
  portal_visible?: boolean;
  portal_sort_order?: number;
}

export interface FolderMetaRecord {
  id: string;
  space_slug: string;
  rel_path: string;
  parent_path: string;
  display_title: string;
  summary: string;
  storefront_file_path: string;
  portal_visible: boolean;
  portal_sort_order: number;
  updated_at: string;
}

export interface KBHealthAttentionDoc {
  file_id: string;
  rel_path: string;
  name: string;
  lifecycle_status: string;
  review_state: "due_soon" | "overdue";
  authority_tier: string;
  owner_id?: string;
  next_review_at?: string;
  updated_at: string;
}

export interface KBHealthResponse {
  space_slug: string;
  total_docs: number;
  published_docs: number;
  draft_docs: number;
  in_review_docs: number;
  deprecated_docs: number;
  freshness_rate: number;
  review_due_count: number;
  review_overdue_count: number;
  open_gaps_count: number;
  attention_docs: KBHealthAttentionDoc[];
}

export type KBGapStatus = "open" | "resolved" | "dismissed" | "in_progress" | "ignored";

export interface KBKnowledgeGap {
  id: string;
  space_id: string;
  sample_query: string;
  reason: string;
  hit_count: number;
  unique_askers: number;
  status: KBGapStatus;
  resolved_target_uri: string;
  pinned_answer_md: string;
  last_seen_at: string;
  resolved_by?: string;
  resolved_at?: string;
  created_at: string;
}

export interface KBGapsListResponse {
  space_slug: string;
  k_threshold: number;
  suppressed_count: number;
  items: KBKnowledgeGap[];
}

export interface PatchKBGapInput {
  status?: "open" | "resolved" | "dismissed";
  resolved_target_uri?: string;
  pinned_answer_md?: string;
}

export const apiKbLiving = {
  async getFolderStorefront(
    slug: string,
    params?: { path?: string; view?: "" | "published" | "draft" },
    opts?: ApiRequestOptions,
  ): Promise<FolderStorefrontResponse> {
    const qs = new URLSearchParams();
    if (params?.path !== undefined && params.path !== "") qs.set("path", params.path);
    if (params?.view) qs.set("view", params.view);
    const query = qs.toString();
    const res = await requestJSON<FolderStorefrontResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/folders/storefront${query ? `?${query}` : ""}`,
      undefined,
      opts,
    );
    return {
      ...res,
      subfolders: Array.isArray(res?.subfolders) ? res.subfolders : [],
      handbooks: Array.isArray(res?.handbooks) ? res.handbooks : [],
      source_files: Array.isArray(res?.source_files) ? res.source_files : [],
    };
  },

  async patchFolderMeta(
    slug: string,
    input: PatchFolderMetaInput,
    opts?: ApiRequestOptions,
  ): Promise<FolderMetaRecord> {
    return requestJSON<FolderMetaRecord>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/folders/meta`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async getSpaceHealth(
    slug: string,
    path?: string,
    opts?: ApiRequestOptions,
  ): Promise<KBHealthResponse> {
    const qs = path ? `?${new URLSearchParams({ path }).toString()}` : "";
    const res = await requestJSON<KBHealthResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/health${qs}`,
      undefined,
      opts,
    );
    return {
      ...res,
      attention_docs: Array.isArray(res?.attention_docs) ? res.attention_docs : [],
    };
  },

  async listKnowledgeGaps(
    slug: string,
    params?: { status?: "" | "open" | "resolved" | "dismissed"; limit?: number },
    opts?: ApiRequestOptions,
  ): Promise<KBGapsListResponse> {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (typeof params?.limit === "number") qs.set("limit", String(params.limit));
    const query = qs.toString();
    const res = await requestJSON<KBGapsListResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/gaps${query ? `?${query}` : ""}`,
      undefined,
      opts,
    );
    return {
      ...res,
      items: Array.isArray(res?.items) ? res.items : [],
    };
  },

  async patchKnowledgeGap(
    slug: string,
    gapId: string,
    input: PatchKBGapInput,
    opts?: ApiRequestOptions,
  ): Promise<KBKnowledgeGap> {
    return requestJSON<KBKnowledgeGap>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/gaps/${encodeURIComponent(gapId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(input),
      },
      opts,
    );
  },
};
