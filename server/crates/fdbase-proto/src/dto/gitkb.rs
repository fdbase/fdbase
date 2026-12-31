//! Git Knowledge Base (`core.gitkb`) DTOs: repository configuration, pull/push sync runs,
//! remote checks, and Markdown file snapshots.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    ApprovalId, DocumentId, GitKbAuthKind, GitKbRepoId, GitKbSyncDirection, GitKbSyncRunId,
    GitKbSyncStatus, OrgId, SpaceId, UserId,
};

/// Public summary of a space-bound GitKB repository configuration.
///
/// Plaintext credentials (PATs or SSH private keys) are never serialized into this DTO.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitKbRepoConfigSummary {
    pub id: GitKbRepoId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub remote_url: String,
    pub branch: String,
    pub path_prefix: String,
    pub auth_kind: GitKbAuthKind,
    pub has_credential: bool,
    pub credential_fingerprint: Option<String>,
    pub allow_ssh: bool,
    pub require_push_approval: bool,
    pub auto_rag_sync: bool,
    pub last_synced_commit: Option<String>,
    pub last_sync_status: GitKbSyncStatus,
    pub last_sync_error: Option<String>,
    pub last_synced_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create or update a space's GitKB repository binding.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpsertGitKbRepoRequest {
    pub space_id: SpaceId,
    pub remote_url: String,
    pub branch: Option<String>,
    pub path_prefix: Option<String>,
    pub auth_kind: Option<GitKbAuthKind>,
    pub credential_secret: Option<String>,
    pub clear_credential: Option<bool>,
    pub allow_ssh: Option<bool>,
    pub require_push_approval: Option<bool>,
    pub auto_rag_sync: Option<bool>,
}

/// Execution summary of a single GitKB pull or push sync run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitKbSyncRunSummary {
    pub id: GitKbSyncRunId,
    pub repo_id: GitKbRepoId,
    pub space_id: SpaceId,
    pub direction: GitKbSyncDirection,
    pub status: GitKbSyncStatus,
    pub commit_before: Option<String>,
    pub commit_after: Option<String>,
    pub files_added: i32,
    pub files_updated: i32,
    pub files_deleted: i32,
    pub conflict_paths: Vec<String>,
    pub message: Option<String>,
    pub approval_id: Option<ApprovalId>,
    pub triggered_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub finished_at: Option<DateTime<Utc>>,
}

/// Request payload to pull Markdown files from the configured remote Git repository into a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitKbPullRequest {
    pub space_id: SpaceId,
    pub dry_run: Option<bool>,
}

/// Request payload to push space Markdown knowledge documents to the configured remote Git repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitKbPushRequest {
    pub space_id: SpaceId,
    pub commit_message: Option<String>,
    pub dry_run: Option<bool>,
}

/// Request payload to probe connectivity and divergence status for a space's remote Git repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitKbRemoteCheckRequest {
    pub space_id: SpaceId,
}

/// Connectivity and remote HEAD divergence check result for a space's GitKB configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitKbRemoteCheckResponse {
    pub ok: bool,
    pub remote_url: String,
    pub branch: String,
    pub remote_head: Option<String>,
    pub last_synced_commit: Option<String>,
    pub diverged: bool,
    pub message: String,
}

/// Combined outcome returned by a GitKB pull or push sync invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitKbSyncResult {
    pub run: GitKbSyncRunSummary,
    pub config: GitKbRepoConfigSummary,
    pub approval_id: Option<ApprovalId>,
    pub requires_approval: bool,
    pub conflict_detected: bool,
}

/// Deterministic snapshot of a single Markdown file tracked by GitKB sync.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct GitKbFileSnapshot {
    pub rel_path: String,
    pub title: String,
    pub content_md: String,
    pub kb_doc_id: Option<DocumentId>,
    pub content_sha256: String,
}
