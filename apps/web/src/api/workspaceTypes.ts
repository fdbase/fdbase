import type { DocumentId, OrgId, SpaceId, UserId } from './types';

export type WorkspaceNodeId = string;
export interface WorkspaceNode {
  id: WorkspaceNodeId; org_id: OrgId; space_id: SpaceId; parent_id?: WorkspaceNodeId | null;
  position: number; provider_plugin: string; node_kind: string; target_uri: string;
  title_cache: string; icon?: string | null; cover_url?: string | null; cover_position: number;
  is_pinned: boolean; archived_at?: string | null; created_by?: UserId | null; created_at: string; updated_at: string;
}
export interface WorkspaceNodeListResponse { nodes: WorkspaceNode[]; }
export interface CreateWorkspaceNodeRequest {
  parent_id?: WorkspaceNodeId | null; position?: number | null; provider_plugin: string;
  node_kind: string; target_uri: string; title_cache?: string | null;
  icon?: string | null; cover_url?: string | null; cover_position?: number | null;
}
export interface UpdateWorkspaceNodeRequest {
  parent_id?: WorkspaceNodeId | null; position?: number; title_cache?: string;
  icon?: string | null; cover_url?: string | null; cover_position?: number; is_pinned?: boolean;
}
export interface DeleteWorkspaceNodeResponse { deleted: boolean; }
export interface PermanentDeleteWorkspaceNodeResponse { deleted: boolean; id: WorkspaceNodeId; }
export interface WorkspaceNodeReorderItem { id: WorkspaceNodeId; parent_id?: WorkspaceNodeId | null; position: number; }
export interface ReorderWorkspaceNodesRequest { items: WorkspaceNodeReorderItem[]; }
export interface PageVersionSummary {
  id: string; page_id: DocumentId; space_id: SpaceId; version_num: number;
  title: string; char_count: number; created_at: string; created_by?: UserId | null;
}
export interface PageVersionDetail extends PageVersionSummary { content_md: string; }
export interface PageVersionListResponse { versions: PageVersionSummary[]; }

export type WorkspaceCreateOptionGroup = 'core' | 'extension';
export type WorkspaceCreateMode =
  | 'instant_page'
  | 'instant_table'
  | 'upload_file'
  | 'plugin_resource';

export interface WorkspaceCreateNodeOption {
  provider_plugin: string;
  node_kind: string;
  group: WorkspaceCreateOptionGroup;
  create_mode: WorkspaceCreateMode;
  title_zh: string;
  title_en: string;
  description_zh: string;
  description_en: string;
  icon: string;
  supports_children: boolean;
}

export interface WorkspacePageTemplate {
  id: string;
  icon: string;
  title_zh: string;
  title_en: string;
  description_zh: string;
  description_en: string;
  suggested_title_zh: string;
  suggested_title_en: string;
  content_markdown: string;
}

export interface WorkspaceCreateOptionsResponse {
  node_types: WorkspaceCreateNodeOption[];
  page_templates: WorkspacePageTemplate[];
}
