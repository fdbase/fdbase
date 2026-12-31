//! Push orchestration (`record_pending_push_approval` and `execute_push`) for [`GitKbService`].

use std::collections::{BTreeSet, HashMap};

use chrono::Utc;
use fdbase_proto::dto::gitkb::{GitKbFileSnapshot, GitKbSyncResult, GitKbSyncRunSummary};
use fdbase_proto::{
    AppError, ApprovalId, DocumentId, GitKbSyncDirection, GitKbSyncRunId, GitKbSyncStatus,
    Principal, SpaceId,
};

use crate::domain::{
    compute_sha256_hex, slugify_doc_filename, validate_git_remote_url, validate_rel_markdown_path,
};
use crate::git_cli::{GitPushOutcome, PushRequestParams, write_commit_and_push_ff};
use crate::repo::InsertSyncRunParams;
use crate::service::{GitKbFileMapping, GitKbService};

impl GitKbService {
    /// Records a push run gated on HITL approval (`status = pending_approval`).
    pub async fn record_pending_push_approval(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        approval_id: ApprovalId,
        commit_message: Option<&str>,
    ) -> Result<GitKbSyncResult, AppError> {
        let rec = self.require_repo(principal, space_id).await?;
        let msg = commit_message
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .unwrap_or("GitKB push awaiting HITL approval");

        let config = self
            .repo
            .update_repo_sync_state(
                principal.org_id,
                rec.summary.id,
                None,
                true,
                GitKbSyncStatus::PendingApproval,
                None,
                None,
            )
            .await?;

        let run = self
            .repo
            .insert_sync_run(InsertSyncRunParams {
                id: GitKbSyncRunId::new(),
                org_id: principal.org_id,
                space_id,
                repo_id: rec.summary.id,
                direction: GitKbSyncDirection::Push,
                status: GitKbSyncStatus::PendingApproval,
                commit_before: rec.summary.last_synced_commit.as_deref(),
                commit_after: None,
                files_added: 0,
                files_updated: 0,
                files_deleted: 0,
                conflict_paths: &[],
                message: Some(msg),
                approval_id: Some(approval_id),
                triggered_by: Some(principal.user_id),
                finished_at: None,
            })
            .await?;

        Ok(GitKbSyncResult {
            run,
            config,
            approval_id: Some(approval_id),
            requires_approval: true,
            conflict_detected: false,
        })
    }

    /// Exports KB Markdown snapshots to the local Git worktree, resolves deterministic `.md`
    /// paths for unmapped documents, and performs a fast-forward-only push.
    ///
    /// If the remote branch diverged or rejects a fast-forward push, records a `conflict` run
    /// and returns `conflict_detected: true` without ever force-pushing.
    pub async fn execute_push(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        kb_docs: &[GitKbFileSnapshot],
        commit_message: Option<&str>,
        dry_run: bool,
        approval_id: Option<ApprovalId>,
    ) -> Result<GitKbSyncResult, AppError> {
        let rec = self.require_repo(principal, space_id).await?;
        let normalized = validate_git_remote_url(
            &rec.summary.remote_url,
            rec.summary.allow_ssh,
            self.config.allow_loopback_http,
        )?;
        let auth = self.resolve_git_auth(&rec).await?;
        let existing_mappings = self
            .repo
            .list_file_mappings(principal.org_id, rec.summary.id)
            .await?;

        let existing_by_doc: HashMap<DocumentId, String> = existing_mappings
            .iter()
            .map(|m| (m.kb_doc_id, m.rel_path.clone()))
            .collect();

        let mut resolved_files = Vec::with_capacity(kb_docs.len());
        let mut used_paths = BTreeSet::new();
        for doc in kb_docs {
            let rel_path = if !doc.rel_path.trim().is_empty() {
                validate_rel_markdown_path(&doc.rel_path)?
            } else if let Some(doc_id) = doc.kb_doc_id
                && let Some(mapped) = existing_by_doc.get(&doc_id)
            {
                mapped.clone()
            } else {
                let id = doc.kb_doc_id.unwrap_or_else(DocumentId::new);
                slugify_doc_filename(&doc.title, id)
            };
            if !used_paths.insert(rel_path.clone()) {
                return Err(AppError::BadRequest(format!(
                    "duplicate target Markdown path '{rel_path}' in push set"
                )));
            }
            resolved_files.push(GitKbFileSnapshot {
                rel_path,
                title: doc.title.clone(),
                content_md: doc.content_md.clone(),
                kb_doc_id: doc.kb_doc_id,
                content_sha256: compute_sha256_hex(&doc.content_md),
            });
        }

        let work_dir = self.work_dir_for(principal.org_id, space_id);
        let msg = commit_message
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .unwrap_or("chore(gitkb): sync knowledge base from FDBase");

        let outcome = write_commit_and_push_ff(PushRequestParams {
            work_dir: &work_dir,
            remote_url: &normalized.url,
            branch: &rec.summary.branch,
            path_prefix: &rec.summary.path_prefix,
            allow_ssh: rec.summary.allow_ssh,
            expected_remote_commit: rec.summary.last_synced_commit.as_deref(),
            files: &resolved_files,
            commit_message: msg,
            author_name: &principal.display_name,
            author_email: &principal.email,
            dry_run,
            auth: &auth,
            config: self.config,
        })
        .await?;

        let now = Utc::now();
        match outcome {
            GitPushOutcome::NoChanges { commit_sha } => {
                let run = self
                    .repo
                    .insert_sync_run(InsertSyncRunParams {
                        id: GitKbSyncRunId::new(),
                        org_id: principal.org_id,
                        space_id,
                        repo_id: rec.summary.id,
                        direction: GitKbSyncDirection::Push,
                        status: GitKbSyncStatus::Succeeded,
                        commit_before: commit_sha.as_deref(),
                        commit_after: commit_sha.as_deref(),
                        files_added: 0,
                        files_updated: 0,
                        files_deleted: 0,
                        conflict_paths: &[],
                        message: Some("no changes to push"),
                        approval_id,
                        triggered_by: Some(principal.user_id),
                        finished_at: Some(now),
                    })
                    .await?;
                Ok(GitKbSyncResult {
                    run,
                    config: rec.summary,
                    approval_id,
                    requires_approval: false,
                    conflict_detected: false,
                })
            }
            GitPushOutcome::DryRun {
                commit_before,
                added,
                updated,
                deleted,
            } => {
                let run = GitKbSyncRunSummary {
                    id: GitKbSyncRunId::new(),
                    repo_id: rec.summary.id,
                    space_id,
                    direction: GitKbSyncDirection::Push,
                    status: GitKbSyncStatus::Succeeded,
                    commit_before,
                    commit_after: None,
                    files_added: added,
                    files_updated: updated,
                    files_deleted: deleted,
                    conflict_paths: Vec::new(),
                    message: Some("dry run: changes calculated without pushing".to_string()),
                    approval_id,
                    triggered_by: Some(principal.user_id),
                    created_at: now,
                    finished_at: Some(now),
                };
                Ok(GitKbSyncResult {
                    run,
                    config: rec.summary,
                    approval_id,
                    requires_approval: false,
                    conflict_detected: false,
                })
            }
            GitPushOutcome::Pushed {
                commit_before,
                commit_after,
                added,
                updated,
                deleted,
            } => {
                let deleted_rel_paths: Vec<String> = existing_mappings
                    .iter()
                    .filter(|m| !used_paths.contains(&m.rel_path))
                    .map(|m| m.rel_path.clone())
                    .collect();
                let upserts: Vec<GitKbFileMapping> = resolved_files
                    .iter()
                    .filter_map(|f| {
                        f.kb_doc_id.map(|doc_id| GitKbFileMapping {
                            rel_path: f.rel_path.clone(),
                            kb_doc_id: doc_id,
                            content_sha256: f.content_sha256.clone(),
                            last_commit_sha: Some(commit_after.clone()),
                        })
                    })
                    .collect();
                self.repo
                    .apply_file_mappings(
                        principal.org_id,
                        space_id,
                        rec.summary.id,
                        &upserts,
                        &deleted_rel_paths,
                    )
                    .await?;

                let config = self
                    .repo
                    .update_repo_sync_state(
                        principal.org_id,
                        rec.summary.id,
                        Some(&commit_after),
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
                        repo_id: rec.summary.id,
                        direction: GitKbSyncDirection::Push,
                        status: GitKbSyncStatus::Succeeded,
                        commit_before: commit_before.as_deref(),
                        commit_after: Some(&commit_after),
                        files_added: added,
                        files_updated: updated,
                        files_deleted: deleted,
                        conflict_paths: &[],
                        message: Some(msg),
                        approval_id,
                        triggered_by: Some(principal.user_id),
                        finished_at: Some(now),
                    })
                    .await?;

                Ok(GitKbSyncResult {
                    run,
                    config,
                    approval_id,
                    requires_approval: false,
                    conflict_detected: false,
                })
            }
            GitPushOutcome::Conflict {
                local_base,
                remote_head,
                conflict_paths,
                message,
            } => {
                let config = self
                    .repo
                    .update_repo_sync_state(
                        principal.org_id,
                        rec.summary.id,
                        None,
                        true,
                        GitKbSyncStatus::Conflict,
                        Some(&message),
                        Some(now),
                    )
                    .await?;
                let run = self
                    .repo
                    .insert_sync_run(InsertSyncRunParams {
                        id: GitKbSyncRunId::new(),
                        org_id: principal.org_id,
                        space_id,
                        repo_id: rec.summary.id,
                        direction: GitKbSyncDirection::Push,
                        status: GitKbSyncStatus::Conflict,
                        commit_before: local_base.as_deref(),
                        commit_after: remote_head.as_deref(),
                        files_added: 0,
                        files_updated: 0,
                        files_deleted: 0,
                        conflict_paths: &conflict_paths,
                        message: Some(&message),
                        approval_id,
                        triggered_by: Some(principal.user_id),
                        finished_at: Some(now),
                    })
                    .await?;

                Ok(GitKbSyncResult {
                    run,
                    config,
                    approval_id,
                    requires_approval: false,
                    conflict_detected: true,
                })
            }
        }
    }
}
