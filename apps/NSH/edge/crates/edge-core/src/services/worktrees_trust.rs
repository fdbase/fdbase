//! Workspace permission rules, folder trust, and isolated Git worktree lifecycle service.

use std::path::{Path, PathBuf};

use axum::http::StatusCode;
use serde::{Deserialize, Serialize};

use crate::folder_trust::{
    FolderTrustLevel, PermissionRuleKind, TrustedFolderEntry, WorkspacePermissionRule,
};
use crate::ipc::{IpcAppState, lookup_active_run_cwd};
use crate::services::{ServiceError, ServiceResult};
use crate::worktree::{
    WORKTREES_DIR_NAME, WorktreeAuditReport, WorktreeCleanupResult, WorktreeCreateOptions,
    WorktreeCreateOutcome, WorktreeDiffSummary, WorktreeManager, WorktreeOrphanCleanupResult,
    WorktreeRemovalGate, WorktreeThreadInfo,
};

fn default_true() -> bool {
    true
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRulesQuery {
    #[serde(default, alias = "workspace_path")]
    pub workspace_path: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddPermissionRuleRequest {
    #[serde(alias = "workspace_path")]
    pub workspace_path: String,
    pub kind: PermissionRuleKind,
    pub pattern: String,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustFolderGrantRequest {
    pub path: String,
    pub trust_level: FolderTrustLevel,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub granted_by: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustFolderRevokeRequest {
    pub path: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustFolderCheckRequest {
    pub path: String,
    #[serde(default)]
    pub required_level: Option<FolderTrustLevel>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustFolderCheckResponse {
    pub trusted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry: Option<TrustedFolderEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCreateRequest {
    pub repo_root: String,
    pub thread_id: String,
    #[serde(default)]
    pub base_ref: Option<String>,
    #[serde(default, alias = "carry_changes")]
    pub carry_changes: bool,
    #[serde(default = "default_true", alias = "apply_worktree_include")]
    pub apply_worktree_include: bool,
}

#[derive(Debug, Deserialize)]
pub struct WorktreeListQuery {
    #[serde(alias = "repoRoot")]
    pub repo_root: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeDiffRequest {
    pub repo_root: String,
    pub thread_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeCleanupRequest {
    pub repo_root: String,
    pub thread_id: String,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub delete_branch: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeOrphanCleanupRequest {
    pub repo_root: String,
}

pub fn list_permission_rules(
    state: &IpcAppState,
    workspace_path: Option<&str>,
) -> Vec<WorkspacePermissionRule> {
    let filter_path = workspace_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    state
        .folder_trust
        .list_permission_rules(filter_path.as_deref())
}

pub fn add_permission_rule(
    state: &IpcAppState,
    req: AddPermissionRuleRequest,
) -> ServiceResult<WorkspacePermissionRule> {
    state
        .folder_trust
        .add_permission_rule(
            Path::new(&req.workspace_path),
            req.kind,
            &req.pattern,
            req.note,
        )
        .map_err(ServiceError::from_phase1_edge_error)
}

pub fn remove_permission_rule(state: &IpcAppState, id: &str) -> ServiceResult<bool> {
    state
        .folder_trust
        .remove_permission_rule(id)
        .map_err(ServiceError::from_phase1_edge_error)
}

pub fn list_trusted_folders(state: &IpcAppState) -> Vec<TrustedFolderEntry> {
    state.folder_trust.list()
}

pub fn grant_trusted_folder(
    state: &IpcAppState,
    req: TrustFolderGrantRequest,
) -> ServiceResult<TrustedFolderEntry> {
    state
        .folder_trust
        .grant(
            Path::new(&req.path),
            req.trust_level,
            req.label,
            req.granted_by.unwrap_or_else(|| "ipc".to_string()),
        )
        .map_err(ServiceError::from_phase1_edge_error)
}

pub fn revoke_trusted_folder(state: &IpcAppState, path: &str) -> ServiceResult<bool> {
    state
        .folder_trust
        .revoke(Path::new(path))
        .map_err(ServiceError::from_phase1_edge_error)
}

pub fn check_trusted_folder(
    state: &IpcAppState,
    req: TrustFolderCheckRequest,
) -> TrustFolderCheckResponse {
    let required = req.required_level.unwrap_or(FolderTrustLevel::Standard);
    match state
        .folder_trust
        .check_access(Path::new(&req.path), required)
    {
        Ok(entry) => TrustFolderCheckResponse {
            trusted: true,
            entry: Some(entry),
            error: None,
        },
        Err(err) => TrustFolderCheckResponse {
            trusted: false,
            entry: None,
            error: Some(err.to_string()),
        },
    }
}

pub async fn create_worktree(
    state: &IpcAppState,
    req: WorktreeCreateRequest,
) -> ServiceResult<WorktreeCreateOutcome> {
    state
        .folder_trust
        .check_access(Path::new(&req.repo_root), FolderTrustLevel::Standard)
        .map_err(ServiceError::from_phase1_edge_error)?;
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    let opts = WorktreeCreateOptions {
        base_ref: req.base_ref,
        carry_changes: req.carry_changes,
        apply_worktree_include: req.apply_worktree_include,
    };
    WorktreeManager::create_thread_with_options(
        Path::new(&req.repo_root),
        &req.thread_id,
        opts,
        &allowed_roots,
    )
    .await
    .map_err(ServiceError::from_phase1_edge_error)
}

pub async fn list_worktrees(
    state: &IpcAppState,
    repo_root: &str,
) -> ServiceResult<Vec<WorktreeThreadInfo>> {
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    WorktreeManager::list_threads(Path::new(repo_root), &allowed_roots)
        .await
        .map_err(ServiceError::from_phase1_edge_error)
}

pub async fn audit_worktrees(
    state: &IpcAppState,
    repo_root: &str,
) -> ServiceResult<WorktreeAuditReport> {
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    WorktreeManager::audit_worktrees(Path::new(repo_root), &allowed_roots)
        .await
        .map_err(ServiceError::from_phase1_edge_error)
}

pub async fn diff_worktree(
    state: &IpcAppState,
    repo_root: &str,
    thread_id: &str,
) -> ServiceResult<WorktreeDiffSummary> {
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    WorktreeManager::diff_thread(Path::new(repo_root), thread_id, &allowed_roots)
        .await
        .map_err(ServiceError::from_phase1_edge_error)
}

pub async fn cleanup_worktree(
    state: &IpcAppState,
    req: WorktreeCleanupRequest,
) -> ServiceResult<WorktreeCleanupResult> {
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    let target_wt = PathBuf::from(&req.repo_root)
        .join(WORKTREES_DIR_NAME)
        .join(&req.thread_id);
    let active_runs: Vec<(String, PathBuf)> = state
        .active_runs
        .lock()
        .await
        .keys()
        .filter_map(|rid| lookup_active_run_cwd(rid).map(|cwd| (rid.clone(), cwd)))
        .collect();
    let active_ptys: Vec<(String, PathBuf, Option<String>, bool)> = state
        .pty_manager
        .list_sessions()
        .into_iter()
        .map(|p| (p.session_id, p.cwd, p.worktree_id, p.alive))
        .collect();
    if let Err(occ) =
        WorktreeRemovalGate::check(&target_wt, &req.thread_id, &active_runs, &active_ptys)
    {
        let msg = format!(
            "cannot remove worktree '{}': occupied by {} active run(s) and {} active PTY session(s)",
            req.thread_id,
            occ.active_run_ids.len(),
            occ.active_pty_ids.len()
        );
        return Err(ServiceError::with_json_body(
            StatusCode::CONFLICT,
            "WORKTREE_IN_USE",
            msg.clone(),
            serde_json::json!({
                "code": "WORKTREE_IN_USE",
                "error": msg,
                "activeRunIds": occ.active_run_ids,
                "activePtyIds": occ.active_pty_ids,
                "worktreePath": occ.worktree_path,
            }),
        ));
    }

    WorktreeManager::cleanup_thread(
        Path::new(&req.repo_root),
        &req.thread_id,
        req.force,
        req.delete_branch,
        &allowed_roots,
    )
    .await
    .map_err(ServiceError::from_phase1_edge_error)
}

pub async fn cleanup_orphan_worktrees(
    state: &IpcAppState,
    repo_root: &str,
) -> ServiceResult<WorktreeOrphanCleanupResult> {
    state
        .folder_trust
        .check_access(Path::new(repo_root), FolderTrustLevel::Standard)
        .map_err(ServiceError::from_phase1_edge_error)?;
    let allowed_roots = state.task_executor.get_allowed_roots().await;
    let mut occupied_paths: Vec<PathBuf> = state
        .active_runs
        .lock()
        .await
        .keys()
        .filter_map(|rid| lookup_active_run_cwd(rid))
        .collect();
    for pty in state.pty_manager.list_sessions() {
        if pty.alive {
            occupied_paths.push(pty.cwd);
        }
    }
    WorktreeManager::cleanup_orphans(Path::new(repo_root), &allowed_roots, &occupied_paths)
        .await
        .map_err(ServiceError::from_phase1_edge_error)
}
