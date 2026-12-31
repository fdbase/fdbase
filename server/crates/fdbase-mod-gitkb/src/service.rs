//! L3 GitKB orchestration service (`GitKbService`).
//!
//! Coordinates repository configuration, Vault credential encryption, remote checks,
//! pull planning/recording, and space deletion cleanup without depending on
//! `fdbase-mod-kb` or `fdbase-core`. Push orchestration lives in `service_push.rs`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

use chrono::Utc;
use fdbase_platform::db::DbPool;
use fdbase_platform::vault::SecretStore;
use fdbase_proto::dto::gitkb::{
    GitKbFileSnapshot, GitKbRemoteCheckResponse, GitKbRepoConfigSummary, GitKbSyncResult,
    GitKbSyncRunSummary, UpsertGitKbRepoRequest,
};
use fdbase_proto::{
    AppError, DocumentId, GitKbAuthKind, GitKbRepoId, GitKbSyncDirection, GitKbSyncRunId,
    GitKbSyncStatus, OrgId, Principal, Role, SecretScopeType, SpaceId,
};

use crate::domain::{
    GitKbConfig, compute_credential_fingerprint, normalize_path_prefix, validate_branch_name,
    validate_git_remote_url,
};
use crate::git_cli::{GitAuth, check_remote as git_check_remote, prepare_and_fetch_worktree};
use crate::repo::{
    AccessScope, GitKbRepo, GitKbRepoRecord, InsertSyncRunParams, MAX_SYNC_RUNS_LIMIT,
    UpsertRepoParams,
};
use crate::worktree_fs::read_markdown_files;

const VAULT_CREDENTIAL_NAME: &str = "gitkb_credential";
const DEFAULT_RUNS_LIMIT: i64 = 20;

/// Stored mapping between a repository-relative Markdown path and a KB document UUID.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitKbFileMapping {
    pub rel_path: String,
    pub kb_doc_id: DocumentId,
    pub content_sha256: String,
    pub last_commit_sha: Option<String>,
}

/// Prepared pull plan returned to L4 orchestration (`fdbase-server`) so it can reconcile
/// `fdbase-mod-kb` documents cleanly without L3 cross-module dependencies.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitKbPullPlan {
    pub repo_id: GitKbRepoId,
    pub space_id: SpaceId,
    pub commit_before: Option<String>,
    pub commit_after: Option<String>,
    pub remote_files: Vec<GitKbFileSnapshot>,
    pub existing_mappings: Vec<GitKbFileMapping>,
    pub deleted_mappings: Vec<GitKbFileMapping>,
}

/// Single applied pull change reported back to [`GitKbService::record_pull_result`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitKbAppliedPullChange {
    pub rel_path: String,
    pub kb_doc_id: DocumentId,
    pub content_sha256: String,
}

/// L3 Git Knowledge Base synchronization service.
#[derive(Debug, Clone)]
pub struct GitKbService {
    pub(crate) repo: GitKbRepo,
    pub(crate) secrets: SecretStore,
    pub(crate) data_dir: PathBuf,
    pub(crate) config: GitKbConfig,
}

impl GitKbService {
    #[must_use]
    pub const fn new(
        db: DbPool,
        secrets: SecretStore,
        data_dir: PathBuf,
        config: GitKbConfig,
    ) -> Self {
        Self {
            repo: GitKbRepo::new(db),
            secrets,
            data_dir,
            config,
        }
    }

    #[must_use]
    pub const fn config(&self) -> GitKbConfig {
        self.config
    }

    pub(crate) fn scope_for(principal: &Principal) -> AccessScope {
        AccessScope {
            org_id: principal.org_id,
            user_id: principal.user_id,
            is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
        }
    }

    pub(crate) fn work_dir_for(&self, org_id: OrgId, space_id: SpaceId) -> PathBuf {
        self.data_dir
            .join("gitkb")
            .join(org_id.to_string())
            .join(space_id.to_string())
    }

    pub(crate) async fn resolve_git_auth(
        &self,
        record: &GitKbRepoRecord,
    ) -> Result<GitAuth, AppError> {
        match record.summary.auth_kind {
            GitKbAuthKind::None => Ok(GitAuth::None),
            GitKbAuthKind::Pat => {
                let secret_id = record.credential_secret_id.ok_or_else(|| {
                    AppError::BadRequest(
                        "GitKB auth_kind is 'pat' but no credential secret is configured".into(),
                    )
                })?;
                let bytes = self
                    .secrets
                    .get_secret_plaintext(record.summary.org_id, secret_id)
                    .await?;
                let token = String::from_utf8(bytes).map_err(|_| {
                    AppError::Internal("stored GitKB PAT secret is not valid UTF-8".into())
                })?;
                Ok(GitAuth::Pat(token))
            }
            GitKbAuthKind::SshKey => {
                let secret_id = record.credential_secret_id.ok_or_else(|| {
                    AppError::BadRequest(
                        "GitKB auth_kind is 'ssh_key' but no credential secret is configured"
                            .into(),
                    )
                })?;
                let bytes = self
                    .secrets
                    .get_secret_plaintext(record.summary.org_id, secret_id)
                    .await?;
                let key = String::from_utf8(bytes).map_err(|_| {
                    AppError::Internal("stored GitKB SSH key secret is not valid UTF-8".into())
                })?;
                Ok(GitAuth::SshKey(key))
            }
        }
    }

    pub(crate) async fn require_repo(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<GitKbRepoRecord, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        self.repo
            .get_repo(principal.org_id, space_id)
            .await?
            .ok_or_else(|| {
                AppError::NotFound(format!(
                    "no GitKB repository configured for space '{space_id}'"
                ))
            })
    }

    /// Returns the space's GitKB configuration summary (never includes plaintext credentials).
    pub async fn get_config(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Option<GitKbRepoConfigSummary>, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        Ok(self
            .repo
            .get_repo(principal.org_id, space_id)
            .await?
            .map(|r| r.summary))
    }

    /// Creates or updates a space's GitKB repository binding, encrypting any supplied credential
    /// into [`SecretStore`] and computing an irreversible fingerprint.
    pub async fn upsert_config(
        &self,
        principal: &Principal,
        req: UpsertGitKbRepoRequest,
    ) -> Result<GitKbRepoConfigSummary, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), req.space_id)
            .await?;

        let existing = self.repo.get_repo(principal.org_id, req.space_id).await?;
        let allow_ssh = req
            .allow_ssh
            .unwrap_or_else(|| existing.as_ref().is_some_and(|e| e.summary.allow_ssh));
        let normalized_url =
            validate_git_remote_url(&req.remote_url, allow_ssh, self.config.allow_loopback_http)?;

        let branch_raw = req
            .branch
            .as_deref()
            .or_else(|| existing.as_ref().map(|e| e.summary.branch.as_str()))
            .unwrap_or("main");
        let branch = validate_branch_name(branch_raw)?;

        let prefix_raw = req
            .path_prefix
            .as_deref()
            .or_else(|| existing.as_ref().map(|e| e.summary.path_prefix.as_str()))
            .unwrap_or("");
        let path_prefix = normalize_path_prefix(prefix_raw)?;

        let auth_kind = req
            .auth_kind
            .or_else(|| existing.as_ref().map(|e| e.summary.auth_kind))
            .unwrap_or(GitKbAuthKind::None);
        if auth_kind == GitKbAuthKind::SshKey && !allow_ssh {
            return Err(AppError::Forbidden(
                "auth_kind 'ssh_key' requires allow_ssh=true".into(),
            ));
        }

        let require_push_approval = req.require_push_approval.unwrap_or_else(|| {
            existing
                .as_ref()
                .is_some_and(|e| e.summary.require_push_approval)
        });
        let auto_rag_sync = req
            .auto_rag_sync
            .unwrap_or_else(|| existing.as_ref().is_none_or(|e| e.summary.auto_rag_sync));

        let mut credential_secret_id = existing.as_ref().and_then(|e| e.credential_secret_id);
        let mut credential_fingerprint = existing
            .as_ref()
            .and_then(|e| e.summary.credential_fingerprint.clone());

        if req.clear_credential.unwrap_or(false) {
            if let Some(old_id) = credential_secret_id.take() {
                let _ = self.secrets.delete_secret(principal.org_id, old_id).await?;
            }
            credential_fingerprint = None;
        } else if let Some(raw_secret) = req.credential_secret.as_deref() {
            let trimmed = raw_secret.trim();
            if !trimmed.is_empty() {
                let secret_id = self
                    .secrets
                    .upsert_secret(
                        principal.org_id,
                        SecretScopeType::Space,
                        Some(req.space_id.as_uuid()),
                        VAULT_CREDENTIAL_NAME,
                        trimmed.as_bytes(),
                        Some(principal.user_id),
                    )
                    .await?;
                credential_secret_id = Some(secret_id);
                credential_fingerprint = Some(compute_credential_fingerprint(trimmed));
            }
        }

        let record = self
            .repo
            .upsert_repo(UpsertRepoParams {
                id: existing
                    .as_ref()
                    .map_or_else(GitKbRepoId::new, |e| e.summary.id),
                org_id: principal.org_id,
                space_id: req.space_id,
                remote_url: &normalized_url.url,
                branch: &branch,
                path_prefix: &path_prefix,
                auth_kind,
                credential_secret_id,
                credential_fingerprint: credential_fingerprint.as_deref(),
                allow_ssh,
                require_push_approval,
                auto_rag_sync,
                created_by: principal.user_id,
            })
            .await?;

        Ok(record.summary)
    }

    /// Deletes a space's GitKB configuration, its Vault secret, and its local cache directory.
    pub async fn delete_config(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<bool, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        let deleted = self.repo.delete_repo(principal.org_id, space_id).await?;
        if let Some(rec) = deleted {
            if let Some(secret_id) = rec.credential_secret_id {
                let _ = self
                    .secrets
                    .delete_secret(principal.org_id, secret_id)
                    .await;
            }
            let work_dir = self.work_dir_for(principal.org_id, space_id);
            if work_dir.exists() {
                let _ = fs::remove_dir_all(&work_dir);
            }
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Lists recent GitKB sync runs for a space (bounded to `<= 100`).
    pub async fn list_runs(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        limit: Option<usize>,
    ) -> Result<Vec<GitKbSyncRunSummary>, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        let lim = limit
            .and_then(|v| i64::try_from(v).ok())
            .unwrap_or(DEFAULT_RUNS_LIMIT)
            .clamp(1, MAX_SYNC_RUNS_LIMIT);
        self.repo
            .list_sync_runs(principal.org_id, space_id, lim)
            .await
    }

    /// Lists tracked relative-path-to-KB-document mappings for a space's GitKB repo.
    pub async fn list_mappings(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<GitKbFileMapping>, AppError> {
        let rec = self.require_repo(principal, space_id).await?;
        self.repo
            .list_file_mappings(principal.org_id, rec.summary.id)
            .await
    }

    /// Probes remote connectivity and checks whether the remote branch HEAD diverged from
    /// `last_synced_commit`.
    pub async fn check_remote(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<GitKbRemoteCheckResponse, AppError> {
        let rec = self.require_repo(principal, space_id).await?;
        let normalized = validate_git_remote_url(
            &rec.summary.remote_url,
            rec.summary.allow_ssh,
            self.config.allow_loopback_http,
        )?;
        let auth = self.resolve_git_auth(&rec).await?;

        match git_check_remote(
            &normalized.url,
            &rec.summary.branch,
            rec.summary.allow_ssh,
            &auth,
            self.config,
        )
        .await
        {
            Ok(remote_head) => {
                let diverged = match (&rec.summary.last_synced_commit, &remote_head) {
                    (Some(last), Some(head)) => last != head,
                    _ => false,
                };
                let message = match (&remote_head, diverged) {
                    (None, _) => format!(
                        "remote reachable; branch '{}' does not exist yet (empty remote)",
                        rec.summary.branch
                    ),
                    (Some(head), true) => format!(
                        "remote reachable; branch '{}' diverged at {}",
                        rec.summary.branch, head
                    ),
                    (Some(head), false) => format!(
                        "remote reachable; branch '{}' is at {}",
                        rec.summary.branch, head
                    ),
                };
                Ok(GitKbRemoteCheckResponse {
                    ok: true,
                    remote_url: rec.summary.remote_url,
                    branch: rec.summary.branch,
                    remote_head,
                    last_synced_commit: rec.summary.last_synced_commit,
                    diverged,
                    message,
                })
            }
            Err(err) => Ok(GitKbRemoteCheckResponse {
                ok: false,
                remote_url: rec.summary.remote_url,
                branch: rec.summary.branch,
                remote_head: None,
                last_synced_commit: rec.summary.last_synced_commit,
                diverged: false,
                message: err.to_string(),
            }),
        }
    }

    /// Fetches the remote branch into the space's local cache, reads all Markdown files,
    /// and computes a pull plan against stored `gitkb_file_mappings`.
    pub async fn prepare_pull(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<GitKbPullPlan, AppError> {
        let rec = self.require_repo(principal, space_id).await?;
        let normalized = validate_git_remote_url(
            &rec.summary.remote_url,
            rec.summary.allow_ssh,
            self.config.allow_loopback_http,
        )?;
        let auth = self.resolve_git_auth(&rec).await?;
        let work_dir = self.work_dir_for(principal.org_id, space_id);

        let remote_head = prepare_and_fetch_worktree(
            &work_dir,
            &normalized.url,
            &rec.summary.branch,
            rec.summary.allow_ssh,
            &auth,
            self.config,
        )
        .await?;

        let mut remote_files = read_markdown_files(
            &work_dir,
            &rec.summary.path_prefix,
            self.config.max_files,
            self.config.max_file_bytes,
        )?;
        let existing_mappings = self
            .repo
            .list_file_mappings(principal.org_id, rec.summary.id)
            .await?;

        let existing_by_path: BTreeMap<&str, DocumentId> = existing_mappings
            .iter()
            .map(|m| (m.rel_path.as_str(), m.kb_doc_id))
            .collect();
        for file in &mut remote_files {
            file.kb_doc_id = existing_by_path.get(file.rel_path.as_str()).copied();
        }

        let remote_path_set: BTreeSet<&str> =
            remote_files.iter().map(|f| f.rel_path.as_str()).collect();
        let deleted_mappings: Vec<GitKbFileMapping> = existing_mappings
            .iter()
            .filter(|m| !remote_path_set.contains(m.rel_path.as_str()))
            .cloned()
            .collect();

        Ok(GitKbPullPlan {
            repo_id: rec.summary.id,
            space_id,
            commit_before: rec.summary.last_synced_commit,
            commit_after: remote_head,
            remote_files,
            existing_mappings,
            deleted_mappings,
        })
    }

    /// Persists the outcome of an applied pull plan (mappings, repo sync state, and sync run).
    // reason: mirrors explicit L4 pull orchestration metrics and deleted paths cleanly without hidden state
    #[allow(clippy::too_many_arguments)]
    pub async fn record_pull_result(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        plan: &GitKbPullPlan,
        applied_mappings: &[GitKbAppliedPullChange],
        files_added: i32,
        files_updated: i32,
        files_deleted: i32,
        deleted_rel_paths: &[String],
        message: Option<String>,
    ) -> Result<GitKbSyncResult, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;

        let upserts: Vec<GitKbFileMapping> = applied_mappings
            .iter()
            .map(|c| GitKbFileMapping {
                rel_path: c.rel_path.clone(),
                kb_doc_id: c.kb_doc_id,
                content_sha256: c.content_sha256.clone(),
                last_commit_sha: plan.commit_after.clone(),
            })
            .collect();

        self.repo
            .apply_file_mappings(
                principal.org_id,
                space_id,
                plan.repo_id,
                &upserts,
                deleted_rel_paths,
            )
            .await?;

        let now = Utc::now();
        let config = self
            .repo
            .update_repo_sync_state(
                principal.org_id,
                plan.repo_id,
                plan.commit_after.as_deref(),
                false,
                GitKbSyncStatus::Succeeded,
                None,
                Some(now),
            )
            .await?;

        let run = self
            .repo
            .insert_sync_run(InsertSyncRunParams {
                id: GitKbSyncRunId::new(),
                org_id: principal.org_id,
                space_id,
                repo_id: plan.repo_id,
                direction: GitKbSyncDirection::Pull,
                status: GitKbSyncStatus::Succeeded,
                commit_before: plan.commit_before.as_deref(),
                commit_after: plan.commit_after.as_deref(),
                files_added,
                files_updated,
                files_deleted,
                conflict_paths: &[],
                message: message.as_deref(),
                approval_id: None,
                triggered_by: Some(principal.user_id),
                finished_at: Some(now),
            })
            .await?;

        Ok(GitKbSyncResult {
            run,
            config,
            approval_id: None,
            requires_approval: false,
            conflict_detected: false,
        })
    }

    /// `SpaceDeleteHook`: cleans Vault secrets, local workdir `<data_dir>/gitkb/<org_id>/<space_id>`,
    /// and `gitkb_*` database rows when a space is deleted.
    pub async fn delete_space_gitkb(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<(), AppError> {
        if let Some(rec) = self.repo.delete_repo(org_id, space_id).await?
            && let Some(secret_id) = rec.credential_secret_id
        {
            let _ = self.secrets.delete_secret(org_id, secret_id).await;
        }
        let work_dir = self.work_dir_for(org_id, space_id);
        if work_dir.exists() {
            let _ = fs::remove_dir_all(&work_dir);
        }
        Ok(())
    }
}
