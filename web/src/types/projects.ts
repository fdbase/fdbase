// --- M5: Projects & Context Pack IR (mod-projects) ---

export type ProjectVisibility = "space" | "private";
export type ProjectStatus = "active" | "paused" | "archived";
export type ProjectMemberRole = "owner" | "editor" | "viewer";
export type ProjectMemoryKind =
  | "decision"
  | "constraint"
  | "fact"
  | "glossary"
  | "stakeholder"
  | "lesson"
  | "open_question"
  | string;
export type ProjectMemoryStatus = "proposed" | "active" | "superseded" | "rejected" | "archived";
export type ContextAuthority = "human" | "agent" | "inferred" | string;
export type ContextFreshness = "fresh" | "stale" | "unknown" | string;

export interface ProjectItem {
  id: string;
  org_id?: string;
  space_id?: string;
  space_slug?: string;
  slug: string;
  name: string;
  brief_md: string;
  status: ProjectStatus;
  visibility: ProjectVisibility;
  owner_id?: string;
  context_policy?: Record<string, unknown>;
  memory_version: number;
  created_at?: string;
  updated_at?: string;
}

export interface ProjectMember {
  project_id: string;
  user_id: string;
  role: ProjectMemberRole | string;
  display_name?: string;
  username?: string;
  email?: string;
  added_by?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CreateProjectRequest {
  slug?: string;
  name: string;
  brief_md?: string;
  visibility?: ProjectVisibility;
  context_policy?: Record<string, unknown>;
}

export interface UpdateProjectRequest {
  name?: string;
  brief_md?: string;
  status?: ProjectStatus;
  visibility?: ProjectVisibility;
  context_policy?: Record<string, unknown>;
}

export interface ProjectLink {
  id: string;
  project_id?: string;
  target_uri: string;
  relation?: string;
  pinned?: boolean;
  weight?: number;
  note?: string;
  resolved_title?: string;
  created_at?: string;
}

export interface CreateProjectLinkRequest {
  target_uri: string;
  relation?: string;
  pinned?: boolean;
  weight?: number;
  note?: string;
}

export interface UpdateProjectLinkRequest {
  relation?: string;
  pinned?: boolean;
  weight?: number;
  note?: string;
}

export interface ProjectMemory {
  id: string;
  project_id?: string;
  kind: ProjectMemoryKind;
  title: string;
  content_md: string;
  status: ProjectMemoryStatus;
  authority: ContextAuthority;
  confidence?: number;
  source_links: string[];
  supersedes_id?: string | null;
  version: number;
  stale: boolean;
  stale_reason?: string;
  proposed_by?: string | null;
  approved_by?: string | null;
  approved_at?: string | null;
  expires_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface ProposeProjectMemoryRequest {
  kind: ProjectMemoryKind;
  title: string;
  content_md: string;
  authority?: ContextAuthority;
  confidence?: number;
  source_links?: string[];
  supersedes_id?: string;
}

export interface ContextPackItem {
  id?: string;
  kind?: string;
  title?: string;
  content: string;
  citation?: string;
  authority?: ContextAuthority;
  freshness?: ContextFreshness;
  source_rev?: string;
  pinned?: boolean;
  compressed?: boolean;
  tokens?: number;
  truncated?: boolean;
  stale_reason?: string;
}

export interface ContextPackSection {
  name: string;
  key?: string;
  title?: string;
  weight?: number;
  budget_tokens?: number;
  allocated_tokens?: number;
  used_tokens?: number;
  tokens?: number;
  compressed_count?: number;
  dropped_count?: number;
  items: ContextPackItem[];
}

export interface ContextManifest {
  project_id?: string;
  space_id?: string;
  space_slug?: string;
  memory_version?: number;
  query_hash?: string;
  pack_hash?: string;
  budget_tokens: number;
  used_tokens: number;
  l1_tokens?: number;
  source_revisions?: Record<string, string>;
  generated_at?: string;
}

export interface ContextPackResponse {
  manifest: ContextManifest;
  l1_invariants?: string[];
  sections: ContextPackSection[];
  total_tokens?: number;
}
