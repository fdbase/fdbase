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

export interface KBHealthSecurityAlert {
  file_id: string;
  rel_path: string;
  name: string;
  reason: string;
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
  pending_proposals_count?: number;
  security_alerts_count?: number;
  security_alerts?: KBHealthSecurityAlert[];
}

export type ProposalType =
  | "update_doc"
  | "create_doc"
  | "update_storefront"
  | "deprecate_doc"
  | "fill_gap"
  | "verify_renew";

export type ProposalRiskLevel = "low" | "medium" | "high" | "critical";

export type ProposalStatus =
  | "pending"
  | "approved"
  | "applied"
  | "rejected"
  | "superseded"
  | "conflict"
  | "expired"
  | "quarantined";

export interface EvidenceRef {
  uri: string;
  rel_path?: string;
  title?: string;
  sha256?: string;
  anchor?: string;
  page?: number;
  sheet?: string;
  excerpt?: string;
}

export interface KBProposal {
  id: string;
  org_id: string;
  space_id: string;
  space_slug: string;
  proposal_type: ProposalType;
  target_rel_path: string;
  target_file_id?: string;
  base_sha256: string;
  base_version_no?: number | null;
  title: string;
  rationale: string;
  summary_points: string[];
  proposed_content: string;
  unified_diff: string;
  evidence_uris: EvidenceRef[];
  confidence_score: number;
  risk_level: ProposalRiskLevel;
  trigger_source: string;
  trigger_event_id?: string;
  gap_id?: string;
  digest_batch_key?: string;
  approval_id?: string;
  status: ProposalStatus;
  conflict_reason?: string;
  security_alerts?: string[];
  origin_actor_id?: string;
  created_by?: string;
  created_by_agent?: string;
  applied_version_no?: number | null;
  applied_at?: string;
  expires_at?: string;
  created_at: string;
  updated_at: string;
}

export interface KBProposalsListResponse {
  space_slug: string;
  proposals: KBProposal[];
  total: number;
  pending_count: number;
  quarantined_count: number;
}

export interface CreateKBProposalInput {
  proposal_type: ProposalType;
  target_rel_path: string;
  title: string;
  rationale?: string;
  summary_points?: string[];
  proposed_content: string;
  base_sha256?: string;
  evidence_uris?: EvidenceRef[];
  trigger_source?: string;
  gap_id?: string;
  digest_batch_key?: string;
}

export interface DecideKBProposalInput {
  decision: "approved" | "rejected";
  note?: string;
  edited_content?: string;
}

export interface DecideKBProposalResponse {
  proposal: KBProposal;
  applied: boolean;
  conflict: boolean;
  published_version_no?: number;
}

export interface BatchDecideProposalsInput {
  proposal_ids: string[];
  decision: "approved" | "rejected";
  note?: string;
}

export interface BatchDecideProposalItemResult {
  proposal_id: string;
  approval_id?: string;
  ok: boolean;
  status?: string;
  risk_level?: string;
  error?: string;
}

export interface BatchDecideProposalsResponse {
  decision: "approved" | "rejected";
  succeeded: number;
  failed: number;
  results: BatchDecideProposalItemResult[];
}

export type WashTargetMode = "auto" | "markdown" | "table" | "summary_card";
export type WashRecommendedMode = "markdown" | "table" | "summary_card";

export interface WashNumericAudit {
  passed: boolean;
  source_token_count: number;
  cleaned_token_count: number;
  unmatched_tokens: string[];
  added_tokens: string[];
  warnings: string[];
}

export interface WashMarkdownPreview {
  raw_excerpt: string;
  cleaned_markdown: string;
  page_count: number;
  numeric_audit: WashNumericAudit;
}

export interface WashTableColumnPlan {
  source_idx: number;
  key: string;
  name: string;
  field_type: string;
  normalizer?: string;
}

export interface TableWashPlan {
  sheet_name: string;
  sheets: string[];
  table_name: string;
  recommended_mode: WashRecommendedMode;
  irregular_reason?: string;
  merged_cell_count: number;
  total_rows_estimate: number;
  header_row_index: number;
  skip_rows: number[];
  exclude_summary_rows: boolean;
  dropped_summary_rows?: number;
  columns: WashTableColumnPlan[];
  sample_before: string[][];
  sample_after: Array<Record<string, unknown>>;
}

export interface WashPreviewInput {
  rel_path: string;
  target_mode?: WashTargetMode;
  target_folder?: string;
  sheet_name?: string;
}

export interface WashPreviewResponse {
  wash_id: string;
  space_slug: string;
  source_rel_path: string;
  source_file_id?: string;
  source_sha256: string;
  source_uri: string;
  source_format: string;
  recommended_mode: WashRecommendedMode;
  recommendation_reason: string;
  wash_mode: "ai" | "deterministic";
  suggested_title: string;
  suggested_target_path: string;
  summary_points: string[];
  warnings: string[];
  markdown_preview?: WashMarkdownPreview;
  table_plan?: TableWashPlan;
}

export interface WashCommitInput {
  source_rel_path: string;
  target_mode: WashRecommendedMode;
  target_rel_path?: string;
  title?: string;
  cleaned_markdown?: string;
  summary_points?: string[];
  submit_as_proposal?: boolean;
  table_plan?: TableWashPlan;
}

export interface WashCommitTableResult {
  table_id: string;
  table_slug: string;
  table_name: string;
  records_count: number;
  skipped_rows: number;
  batch_id?: string;
}

export interface WashCommitResponse {
  target_mode: WashRecommendedMode;
  source_rel_path: string;
  source_archived: boolean;
  source_uri: string;
  target_rel_path?: string;
  target_file_id?: string;
  proposal?: KBProposal;
  table?: WashCommitTableResult;
  numeric_audit?: WashNumericAudit;
}

export interface GardenerScanInput {
  folder_path?: string;
  source_rel_paths?: string[];
  target_rel_path?: string;
}

export interface GardenerScanResponse {
  space_slug: string;
  folder_path: string;
  scanned_sources: number;
  filtered_restricted: number;
  created_proposals: KBProposal[];
  quarantined_count: number;
}

export interface KBCaptureInput {
  title: string;
  content: string;
  target_folder?: string;
  target_rel_path?: string;
  source_channel_id?: string;
  source_message_ref?: string;
  rationale?: string;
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
      security_alerts: Array.isArray(res?.security_alerts) ? res.security_alerts : [],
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

  async listProposals(
    slug: string,
    params?: {
      status?: "" | ProposalStatus;
      target_path?: string;
      trigger_source?: string;
      digest_batch_key?: string;
      summary_only?: boolean;
      limit?: number;
      offset?: number;
    },
    opts?: ApiRequestOptions,
  ): Promise<KBProposalsListResponse> {
    const qs = new URLSearchParams();
    if (params?.status) qs.set("status", params.status);
    if (params?.target_path) qs.set("target_path", params.target_path);
    if (params?.trigger_source) qs.set("trigger_source", params.trigger_source);
    if (params?.digest_batch_key) qs.set("digest_batch_key", params.digest_batch_key);
    if (params?.summary_only) qs.set("summary_only", "true");
    if (typeof params?.limit === "number") qs.set("limit", String(params.limit));
    if (typeof params?.offset === "number") qs.set("offset", String(params.offset));
    const query = qs.toString();
    const res = await requestJSON<KBProposalsListResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/proposals${query ? `?${query}` : ""}`,
      undefined,
      opts,
    );
    return {
      ...res,
      proposals: Array.isArray(res?.proposals) ? res.proposals : [],
      total: typeof res?.total === "number" ? res.total : 0,
      pending_count: typeof res?.pending_count === "number" ? res.pending_count : 0,
      quarantined_count: typeof res?.quarantined_count === "number" ? res.quarantined_count : 0,
    };
  },

  async createProposal(
    slug: string,
    input: CreateKBProposalInput,
    opts?: ApiRequestOptions,
  ): Promise<KBProposal> {
    return requestJSON<KBProposal>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/proposals`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async getProposal(
    slug: string,
    proposalId: string,
    opts?: ApiRequestOptions,
  ): Promise<KBProposal> {
    return requestJSON<KBProposal>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/proposals/${encodeURIComponent(proposalId)}`,
      undefined,
      opts,
    );
  },

  async decideProposal(
    slug: string,
    proposalId: string,
    input: DecideKBProposalInput,
    opts?: ApiRequestOptions,
  ): Promise<DecideKBProposalResponse> {
    return requestJSON<DecideKBProposalResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/proposals/${encodeURIComponent(proposalId)}/decide`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async batchDecideProposals(
    slug: string,
    input: BatchDecideProposalsInput,
    opts?: ApiRequestOptions,
  ): Promise<BatchDecideProposalsResponse> {
    const res = await requestJSON<BatchDecideProposalsResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/proposals/batch-decide`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
    return {
      ...res,
      results: Array.isArray(res?.results) ? res.results : [],
    };
  },

  async washPreview(
    slug: string,
    input: WashPreviewInput,
    opts?: ApiRequestOptions,
  ): Promise<WashPreviewResponse> {
    const res = await requestJSON<WashPreviewResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/wash/preview`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
    return {
      ...res,
      summary_points: Array.isArray(res?.summary_points) ? res.summary_points : [],
      warnings: Array.isArray(res?.warnings) ? res.warnings : [],
      markdown_preview: res?.markdown_preview
        ? {
            ...res.markdown_preview,
            numeric_audit: res.markdown_preview.numeric_audit
              ? {
                  ...res.markdown_preview.numeric_audit,
                  unmatched_tokens: Array.isArray(
                    res.markdown_preview.numeric_audit.unmatched_tokens,
                  )
                    ? res.markdown_preview.numeric_audit.unmatched_tokens
                    : [],
                  added_tokens: Array.isArray(res.markdown_preview.numeric_audit.added_tokens)
                    ? res.markdown_preview.numeric_audit.added_tokens
                    : [],
                  warnings: Array.isArray(res.markdown_preview.numeric_audit.warnings)
                    ? res.markdown_preview.numeric_audit.warnings
                    : [],
                }
              : {
                  passed: true,
                  source_token_count: 0,
                  cleaned_token_count: 0,
                  unmatched_tokens: [],
                  added_tokens: [],
                  warnings: [],
                },
          }
        : undefined,
      table_plan: res?.table_plan
        ? {
            ...res.table_plan,
            sheets: Array.isArray(res.table_plan.sheets) ? res.table_plan.sheets : [],
            skip_rows: Array.isArray(res.table_plan.skip_rows) ? res.table_plan.skip_rows : [],
            columns: Array.isArray(res.table_plan.columns) ? res.table_plan.columns : [],
            sample_before: Array.isArray(res.table_plan.sample_before)
              ? res.table_plan.sample_before
              : [],
            sample_after: Array.isArray(res.table_plan.sample_after)
              ? res.table_plan.sample_after
              : [],
          }
        : undefined,
    };
  },

  async washCommit(
    slug: string,
    input: WashCommitInput,
    opts?: ApiRequestOptions,
  ): Promise<WashCommitResponse> {
    return requestJSON<WashCommitResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/wash/commit`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async scanGardener(
    slug: string,
    input: GardenerScanInput = {},
    opts?: ApiRequestOptions,
  ): Promise<GardenerScanResponse> {
    const res = await requestJSON<GardenerScanResponse>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/gardener/scan`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
    return {
      ...res,
      created_proposals: Array.isArray(res?.created_proposals) ? res.created_proposals : [],
    };
  },

  async captureToKb(
    slug: string,
    input: KBCaptureInput,
    opts?: ApiRequestOptions,
  ): Promise<KBProposal> {
    return requestJSON<KBProposal>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/capture`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
  },
};
