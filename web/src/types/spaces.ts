export type SpaceKind = "personal" | "department" | "enterprise" | "project";

export interface SpaceSummary {
  id: string;
  slug: string;
  name: string;
  kind: SpaceKind;
  description: string;
  mount_path: string;
  model_policy?: "any" | "local_only" | string;
  allow_cross_ref?: boolean;
  created_at?: string;
}

export interface UpdateSpaceRequest {
  name?: string;
  description?: string;
  model_policy?: "any" | "local_only" | string;
  allow_cross_ref?: boolean;
}

export interface FileEntry {
  name: string;
  rel_path: string;
  is_dir: boolean;
  size_bytes: number;
  mime_type: string;
  sha256?: string;
  updated_at: string;
}

export interface FileContent {
  rel_path: string;
  name: string;
  size_bytes: number;
  mime_type: string;
  sha256?: string;
  content: string;
  updated_at: string;
}

export interface FederatedSearchItem {
  type: string;
  id: string;
  uri: string;
  title: string;
  snippet?: string;
  space_id?: string;
  space_slug?: string;
  space_name?: string;
  route_hint?: string;
  meta?: Record<string, unknown>;
}

export interface ResolvedFdbResource {
  uri: string;
  found: boolean;
  kind: string;
  title: string;
  snippet?: string;
  space_id?: string;
  space_slug?: string;
  space_name?: string;
  route_hint?: string;
  backlinks_count?: number;
  comments_count?: number;
  metadata?: Record<string, unknown>;
}

// --- M3: Space VFS Chunked Uploads, Sheet Preview & KB Search ---

export interface UploadInitRequest {
  path: string;
  size_bytes: number;
  mime_type?: string;
}

export interface UploadInitResponse {
  upload_id: string;
  part_size: number;
}

export interface UploadCompleteResponse {
  file?: FileEntry;
  rel_path?: string;
  name?: string;
  size_bytes?: number;
}

export interface SheetPreviewResponse {
  sheets: string[];
  active_sheet: string;
  headers: string[];
  rows: Array<Array<string | number | boolean | null>>;
  total_rows: number;
  offset?: number;
  limit?: number;
}

export interface SearchHit {
  id?: string;
  chunk_id?: string;
  source_provider?: string;
  source_uri: string;
  source_kind?: string;
  source_rev?: string;
  rel_path?: string;
  path?: string;
  title?: string;
  snippet?: string;
  content?: string;
  score: number;
  anchor_meta?: Record<string, unknown>;
}

export interface KBSearchResponse {
  items: SearchHit[];
}

// --- M5: Git Knowledge Source (mod-git-kb) ---

export type GitProvider = "github" | "gitlab" | "gitee" | "generic" | string;

export interface GitRepository {
  id: string;
  org_id?: string;
  space_id?: string;
  slug: string;
  name: string;
  provider: GitProvider;
  remote_url: string;
  default_ref?: string;
  tracked_refs?: string[];
  status?: string;
  last_commit_sha?: string;
  last_synced_commit?: string;
  last_synced_at?: string | null;
  last_error?: string;
  quota_bytes?: number;
  repo_bytes?: number;
  storage_bytes?: number;
  allow_lan?: boolean;
  path_filters?: { include?: string[]; exclude?: string[] };
  created_at?: string;
  updated_at?: string;
}

export interface BindGitRepositoryRequest {
  slug?: string;
  name: string;
  provider: GitProvider;
  remote_url: string;
  default_ref?: string;
  tracked_refs?: string[];
  auth_token?: string;
  auth_secret?: string;
  allow_lan?: boolean;
  path_filters?: { include: string[]; exclude?: string[] };
}

export interface GitSyncRun {
  id?: string;
  repository_id?: string;
  repo_id?: string;
  status?: string;
  ref?: string;
  commit_sha?: string;
  after_sha?: string;
  files_indexed?: number;
  chunks_written?: number;
  files_skipped?: number;
  error?: string;
  stats?: {
    files_indexed?: number;
    chunks_written?: number;
    files_skipped?: number;
    [key: string]: unknown;
  };
  started_at?: string;
  finished_at?: string;
}

export interface GitIssue {
  id: string;
  repository_id?: string;
  repo_id?: string;
  number: number;
  title: string;
  body?: string;
  body_md?: string;
  state: string;
  labels?: string[];
  assignees?: string[];
  author?: string;
  html_url?: string;
  url?: string;
  source_uri?: string;
  updated_at?: string;
  created_at?: string;
}

// --- M6: Universal Backlinks & Anchor Comments (mod-collab) ---

export interface BacklinkItem {
  id: string;
  space_id?: string;
  from_uri: string;
  to_uri: string;
  relation: string;
  weight?: number;
  created_at?: string;
}

export interface BacklinksResponse {
  uri?: string;
  inbound: BacklinkItem[];
  outbound: BacklinkItem[];
}

export interface CreateBacklinkRequest {
  from_uri: string;
  to_uri: string;
  relation?: string;
  weight?: number;
}

export interface CommentItem {
  id: string;
  org_id?: string;
  space_id?: string;
  target_uri: string;
  anchor_json?: Record<string, unknown> | null;
  author_id?: string | null;
  author_name?: string;
  body: string;
  mentions: string[];
  resolved_at?: string | null;
  created_at?: string;
}

export interface CreateCommentRequest {
  target_uri: string;
  body: string;
  mentions?: string[];
  anchor_json?: Record<string, unknown>;
}

// --- M6: Multi-Backend Cloud Assets & Conflict Center (mod-cloud-assets) ---

export type AssetStoreProvider =
  | "gdrive"
  | "feishu_drive"
  | "onedrive"
  | "sharepoint"
  | "s3"
  | "webdav";

export type AssetStoreRole = "primary" | "mirror" | "cold";

export type AssetStoreStatus =
  | "pending"
  | "syncing"
  | "ready"
  | "error"
  | "paused"
  | "reauth_required"
  | string;

export interface AssetStoreItem {
  id: string;
  org_id?: string;
  space_id?: string;
  slug: string;
  name: string;
  provider: AssetStoreProvider;
  role: AssetStoreRole;
  root_ref: string;
  auth_mode?: string;
  sync_mode?: string;
  quota_bytes?: number;
  used_bytes?: number;
  status: AssetStoreStatus;
  last_synced_at?: string | null;
  last_error?: string;
  created_at?: string;
  updated_at?: string;
}

export interface CreateAssetStoreRequest {
  slug?: string;
  name: string;
  provider: AssetStoreProvider;
  role: AssetStoreRole;
  root_ref: string;
  auth_mode?: string;
  sync_mode?: string;
  credentials?: Record<string, string>;
  quota_bytes?: number;
}

export interface AssetStoreTestResponse {
  ok: boolean;
  connected?: boolean;
  provider?: string;
  latency_ms?: number;
  message?: string;
  error?: string;
  checked_at?: string;
  details?: Record<string, unknown>;
}

export interface AssetSyncRun {
  id?: string;
  store_id?: string;
  trigger?: string;
  status?: string;
  files_synced?: number;
  conflicts_created?: number;
  stats?: {
    files_synced?: number;
    files_added?: number;
    files_updated?: number;
    conflicts_created?: number;
    [key: string]: unknown;
  };
  error?: string;
  started_at?: string;
  finished_at?: string;
}

export interface AssetConflictItem {
  id: string;
  space_id?: string;
  storage_id?: string;
  store_name?: string;
  rel_path: string;
  name?: string;
  external_id?: string;
  external_rev?: string;
  sync_state: string;
  size_bytes?: number;
  conflict_reason?: string;
  updated_at?: string;
  created_at?: string;
}
