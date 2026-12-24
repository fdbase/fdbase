import { requestJSON, type ApiRequestOptions } from "./http.ts";

export type DocLifecycleStatus = "draft" | "in_review" | "published" | "deprecated" | "archived";
export type DocReviewState = "ok" | "due_soon" | "overdue";
export type DocAuthorityTier = "canonical" | "standard" | "reference";
export type PublishPolicy = "direct_publish" | "require_hitl_approval";
export type ACLTargetKind = "folder" | "file";
export type ACLMode = "inherit" | "restricted";
export type ACLSubjectType = "department" | "user";
export type ACLEffect = "allow" | "deny";
export type ACLPermission = "read" | "write" | "admin";

export interface KBFileTag {
  file_id?: string;
  term_id?: string;
  tag_name: string;
  created_at?: string;
}

export interface KBDocGovernance {
  file_id: string;
  space_id: string;
  space_slug: string;
  rel_path: string;
  canonical_uri: string;
  lifecycle_status: DocLifecycleStatus;
  published_version_no?: number | null;
  published_sha256?: string;
  published_at?: string | null;
  published_by?: string;
  candidate_version_no?: number | null;
  pending_approval_id?: string;
  owner_id?: string;
  review_cycle_days?: number | null;
  last_verified_at?: string | null;
  next_review_at?: string | null;
  review_state: DocReviewState;
  authority_tier: DocAuthorityTier;
  acl_scope_id?: string;
  allowed_principals?: string[];
  injection_risk?: string;
  tags?: KBFileTag[];
  updated_at: string;
}

export interface KBPublishDocInput {
  path: string;
  publish_policy?: PublishPolicy;
  note?: string;
  review_cycle_days?: number;
  authority_tier?: DocAuthorityTier;
  owner_id?: string;
}

export interface KBPublishDocResult {
  governance?: KBDocGovernance;
  approval_id?: string;
  status: DocLifecycleStatus;
  direct_published: boolean;
  diff_summary?: string;
}

export interface KBVerifyDocInput {
  path: string;
  note?: string;
  review_cycle_days?: number;
}

export interface KBDeprecateDocInput {
  path: string;
  target_status?: "deprecated" | "archived";
  reason?: string;
  require_approval?: boolean;
}

export interface KBDeprecateDocResult {
  governance?: KBDocGovernance;
  approval_id?: string;
  status: DocLifecycleStatus;
}

export interface KBPatchGovernanceInput {
  owner_id?: string;
  review_cycle_days?: number;
  authority_tier?: DocAuthorityTier;
  tags?: Array<{ term_id?: string; tag_name: string }>;
}

export interface KBTaxonomyTerm {
  id: string;
  space_id: string;
  space_slug?: string;
  parent_id?: string;
  slug: string;
  name: string;
  description: string;
  sort_order: number;
  uri: string;
  created_at: string;
}

export interface KBCreateTaxonomyInput {
  parent_id?: string;
  slug?: string;
  name: string;
  description?: string;
  sort_order?: number;
}

export interface KBACLEntry {
  id?: string;
  policy_id?: string;
  subject_type: ACLSubjectType;
  subject_id: string;
  effect: ACLEffect;
  permission: ACLPermission;
}

export interface KBACLPolicy {
  id: string;
  space_id: string;
  space_slug?: string;
  target_kind: ACLTargetKind;
  target_path: string;
  mode: ACLMode;
  updated_by?: string;
  updated_at: string;
  entries: KBACLEntry[];
}

export interface KBUpsertACLPolicyInput {
  target_kind: ACLTargetKind;
  target_path: string;
  mode: ACLMode;
  entries: KBACLEntry[];
}

export interface ListSpaceGovernanceFilters {
  lifecycle_status?: DocLifecycleStatus;
  review_state?: DocReviewState;
  owner_id?: string;
  tag?: string;
  limit?: number;
  offset?: number;
}

export type GovernanceBadgeTone =
  | "neutral"
  | "accent"
  | "info"
  | "success"
  | "warning"
  | "destructive";

export function getLifecycleBadgeTone(status?: DocLifecycleStatus): GovernanceBadgeTone {
  switch (status) {
    case "published":
      return "success";
    case "in_review":
      return "accent";
    case "deprecated":
      return "warning";
    case "archived":
      return "destructive";
    default:
      return "neutral";
  }
}

export function getLifecycleLabel(status: DocLifecycleStatus | undefined, isZh: boolean): string {
  switch (status) {
    case "published":
      return isZh ? "已生效" : "Published";
    case "in_review":
      return isZh ? "审批中" : "In Review";
    case "deprecated":
      return isZh ? "已废弃" : "Deprecated";
    case "archived":
      return isZh ? "已归档" : "Archived";
    default:
      return isZh ? "草稿" : "Draft";
  }
}

export function getReviewBadgeTone(state?: DocReviewState): GovernanceBadgeTone {
  switch (state) {
    case "overdue":
      return "destructive";
    case "due_soon":
      return "warning";
    default:
      return "success";
  }
}

export function getReviewStateLabel(state: DocReviewState | undefined, isZh: boolean): string {
  switch (state) {
    case "overdue":
      return isZh ? "复审已逾期" : "Review Overdue";
    case "due_soon":
      return isZh ? "即将到期复审" : "Review Due Soon";
    default:
      return isZh ? "复审正常" : "Verified";
  }
}

export const apiKbGovernance = {
  async listSpaceGovernance(
    slug: string,
    filters?: ListSpaceGovernanceFilters,
    opts?: ApiRequestOptions,
  ): Promise<KBDocGovernance[]> {
    const params = new URLSearchParams();
    if (filters?.lifecycle_status) params.set("lifecycle_status", filters.lifecycle_status);
    if (filters?.review_state) params.set("review_state", filters.review_state);
    if (filters?.owner_id) params.set("owner_id", filters.owner_id);
    if (filters?.tag) params.set("tag", filters.tag);
    if (typeof filters?.limit === "number") params.set("limit", String(filters.limit));
    if (typeof filters?.offset === "number") params.set("offset", String(filters.offset));
    const qs = params.toString();
    const res = await requestJSON<{ space: string; items?: KBDocGovernance[] }>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/governance${qs ? `?${qs}` : ""}`,
      undefined,
      opts,
    );
    return Array.isArray(res?.items) ? res.items : [];
  },

  async getFileGovernance(
    slug: string,
    relPath: string,
    opts?: ApiRequestOptions,
  ): Promise<KBDocGovernance> {
    const qs = new URLSearchParams({ path: relPath }).toString();
    return requestJSON<KBDocGovernance>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/files/governance?${qs}`,
      undefined,
      opts,
    );
  },

  async patchFileGovernance(
    slug: string,
    relPath: string,
    patch: KBPatchGovernanceInput,
    opts?: ApiRequestOptions,
  ): Promise<KBDocGovernance> {
    const qs = new URLSearchParams({ path: relPath }).toString();
    return requestJSON<KBDocGovernance>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/files/governance?${qs}`,
      {
        method: "PATCH",
        body: JSON.stringify({ path: relPath, ...patch }),
      },
      opts,
    );
  },

  async publishFile(
    slug: string,
    input: KBPublishDocInput,
    opts?: ApiRequestOptions,
  ): Promise<KBPublishDocResult> {
    return requestJSON<KBPublishDocResult>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/files/publish`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async verifyFile(
    slug: string,
    input: KBVerifyDocInput,
    opts?: ApiRequestOptions,
  ): Promise<KBDocGovernance> {
    return requestJSON<KBDocGovernance>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/files/verify`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async deprecateFile(
    slug: string,
    input: KBDeprecateDocInput,
    opts?: ApiRequestOptions,
  ): Promise<KBDeprecateDocResult> {
    return requestJSON<KBDeprecateDocResult>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/files/deprecate`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async listTaxonomy(slug: string, opts?: ApiRequestOptions): Promise<KBTaxonomyTerm[]> {
    const res = await requestJSON<{ space: string; items?: KBTaxonomyTerm[] }>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/taxonomy`,
      undefined,
      opts,
    );
    return Array.isArray(res?.items) ? res.items : [];
  },

  async createTaxonomyTerm(
    slug: string,
    input: KBCreateTaxonomyInput,
    opts?: ApiRequestOptions,
  ): Promise<KBTaxonomyTerm> {
    return requestJSON<KBTaxonomyTerm>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/taxonomy`,
      {
        method: "POST",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async deleteTaxonomyTerm(
    slug: string,
    termId: string,
    opts?: ApiRequestOptions,
  ): Promise<{ deleted: boolean; id?: string }> {
    const qs = new URLSearchParams({ id: termId }).toString();
    return requestJSON<{ deleted: boolean; id?: string }>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/taxonomy?${qs}`,
      { method: "DELETE" },
      opts,
    );
  },

  async listAclPolicies(
    slug: string,
    target?: { target_kind?: ACLTargetKind; target_path?: string },
    opts?: ApiRequestOptions,
  ): Promise<KBACLPolicy[]> {
    const params = new URLSearchParams();
    if (target?.target_kind) params.set("target_kind", target.target_kind);
    if (target?.target_path !== undefined) params.set("target_path", target.target_path);
    const qs = params.toString();
    const res = await requestJSON<{ space: string; items?: KBACLPolicy[] }>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/acl${qs ? `?${qs}` : ""}`,
      undefined,
      opts,
    );
    return Array.isArray(res?.items) ? res.items : [];
  },

  async upsertAclPolicy(
    slug: string,
    input: KBUpsertACLPolicyInput,
    opts?: ApiRequestOptions,
  ): Promise<KBACLPolicy> {
    return requestJSON<KBACLPolicy>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/acl`,
      {
        method: "PUT",
        body: JSON.stringify(input),
      },
      opts,
    );
  },

  async deleteAclPolicy(
    slug: string,
    target: { policy_id?: string; target_kind?: ACLTargetKind; target_path?: string },
    opts?: ApiRequestOptions,
  ): Promise<{ deleted: boolean; id?: string }> {
    const params = new URLSearchParams();
    if (target.policy_id) params.set("policy_id", target.policy_id);
    if (target.target_kind) params.set("target_kind", target.target_kind);
    if (target.target_path !== undefined) params.set("target_path", target.target_path);
    const qs = params.toString();
    return requestJSON<{ deleted: boolean; id?: string }>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/kb/acl?${qs}`,
      { method: "DELETE" },
      opts,
    );
  },
};
