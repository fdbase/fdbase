//! Git Knowledge Base (`core.gitkb`) HTTP routes: repository configuration, remote checks,
//! sync history, bidirectional pull/push orchestration, and HITL push approval gating.

use std::collections::HashMap;

use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use chrono::Utc;
use fdbase_mod_gitkb::{GitKbAppliedPullChange, GitKbFileMapping, compute_sha256_hex};
use fdbase_mod_kb::KbService;
use fdbase_proto::dto::approvals::CreateApprovalRequest;
use fdbase_proto::dto::gitkb::{
    GitKbFileSnapshot, GitKbPullRequest, GitKbPushRequest, GitKbRemoteCheckRequest,
    GitKbRemoteCheckResponse, GitKbRepoConfigSummary, GitKbSyncResult, GitKbSyncRunSummary,
    UpsertGitKbRepoRequest,
};
use fdbase_proto::dto::kb::{CreateDocumentRequest, UpdateDocumentRequest};
use fdbase_proto::dto::plugins::{CORE_PLUGIN_GITKB, CORE_PLUGIN_RAG};
use fdbase_proto::dto::rag::IndexRagDocumentRequest;
use fdbase_proto::{
    AppError, ApprovalRiskLevel, DocumentId, DocumentKind, ErrorBody, GitKbSyncDirection,
    GitKbSyncRunId, GitKbSyncStatus, Principal, SpaceId, SpaceRole,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for space-scoped GitKB configuration endpoints.
#[derive(Debug, Deserialize, IntoParams)]
pub struct GitKbSpaceQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
}

/// Query parameters for `GET /api/v1/gitkb/runs`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListGitKbRunsQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
    /// Maximum number of sync runs to return (1..=100, default 20).
    pub limit: Option<usize>,
}

/// Exports all Markdown documents in `space_id` as deterministic [`GitKbFileSnapshot`] entries.
///
/// Reused by both `POST /api/v1/gitkb/push` and the `gitkb_sync_push` Agent Tool.
pub(crate) async fn export_space_kb_snapshots(
    kb: &KbService,
    principal: &Principal,
    space_id: SpaceId,
) -> Result<Vec<GitKbFileSnapshot>, AppError> {
    let summaries = kb.list_documents(principal, Some(space_id), None).await?;
    let mut snapshots = Vec::new();
    for summary in summaries {
        if summary.kind != DocumentKind::Markdown {
            continue;
        }
        let detail = kb.get_document(principal, summary.id).await?;
        let content_sha256 = compute_sha256_hex(&detail.content_md);
        snapshots.push(GitKbFileSnapshot {
            rel_path: String::new(),
            title: detail.title,
            content_md: detail.content_md,
            kb_doc_id: Some(detail.id),
            content_sha256,
        });
    }
    Ok(snapshots)
}

/// Returns the GitKB repository configuration summary for a space (never exposes secrets).
#[utoipa::path(
    get,
    path = "/api/v1/gitkb/config",
    tag = "GitKB",
    security(("bearer_auth" = [])),
    params(GitKbSpaceQuery),
    responses(
        (status = 200, description = "GitKB repository configuration", body = GitKbRepoConfigSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Repository not configured or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_config(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<GitKbSpaceQuery>,
) -> ApiResult<Json<GitKbRepoConfigSummary>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_GITKB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let config = services
        .gitkb
        .get_config(&principal, query.space_id)
        .await?
        .ok_or_else(|| {
            AppError::NotFound("gitkb repository is not configured for this space".into())
        })?;
    Ok(Json(config))
}

/// Creates or updates a space's GitKB repository binding and encrypts optional credentials in Vault.
#[utoipa::path(
    put,
    path = "/api/v1/gitkb/config",
    tag = "GitKB",
    security(("bearer_auth" = [])),
    request_body = UpsertGitKbRepoRequest,
    responses(
        (status = 200, description = "GitKB repository configuration saved", body = GitKbRepoConfigSummary),
        (status = 400, description = "Invalid remote URL, branch, or prefix", body = ErrorBody),
        (status = 403, description = "Forbidden or blocked SSRF/protocol target", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn upsert_config(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<UpsertGitKbRepoRequest>,
) -> ApiResult<Json<GitKbRepoConfigSummary>> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_GITKB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let summary = services.gitkb.upsert_config(&principal, req).await?;

    let target_id = summary.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "gitkb.config.upsert",
            "gitkb_repo",
            Some(&target_id),
            json!({
                "remote_url": summary.remote_url,
                "branch": summary.branch,
                "path_prefix": summary.path_prefix,
                "auth_kind": summary.auth_kind,
                "has_credential": summary.has_credential,
                "credential_fingerprint": summary.credential_fingerprint,
                "allow_ssh": summary.allow_ssh,
                "require_push_approval": summary.require_push_approval,
                "auto_rag_sync": summary.auto_rag_sync,
            }),
            None,
        )
        .await;

    Ok(Json(summary))
}

/// Deletes a space's GitKB repository binding, stored Vault credential, and local Git cache.
#[utoipa::path(
    delete,
    path = "/api/v1/gitkb/config",
    tag = "GitKB",
    security(("bearer_auth" = [])),
    params(GitKbSpaceQuery),
    responses(
        (status = 204, description = "GitKB repository configuration deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_config(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<GitKbSpaceQuery>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_GITKB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Editor)
        .await?;

    let deleted = services
        .gitkb
        .delete_config(&principal, query.space_id)
        .await?;
    let target_id = query.space_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(query.space_id),
            Some(principal.user_id),
            "gitkb.config.delete",
            "gitkb_repo",
            Some(&target_id),
            json!({
                "deleted": deleted,
            }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Lists recent GitKB pull and push sync runs for a space.
#[utoipa::path(
    get,
    path = "/api/v1/gitkb/runs",
    tag = "GitKB",
    security(("bearer_auth" = [])),
    params(ListGitKbRunsQuery),
    responses(
        (status = 200, description = "Recent GitKB sync runs", body = [GitKbSyncRunSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_runs(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListGitKbRunsQuery>,
) -> ApiResult<Json<Vec<GitKbSyncRunSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_GITKB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let runs = services
        .gitkb
        .list_runs(&principal, query.space_id, query.limit)
        .await?;
    Ok(Json(runs))
}

/// Probes remote repository connectivity and checks branch HEAD divergence.
#[utoipa::path(
    post,
    path = "/api/v1/gitkb/check",
    tag = "GitKB",
    security(("bearer_auth" = [])),
    request_body = GitKbRemoteCheckRequest,
    responses(
        (status = 200, description = "Remote connectivity check result", body = GitKbRemoteCheckResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Repository not configured or plugin disabled", body = ErrorBody)
    )
)]
pub async fn check_remote(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<GitKbRemoteCheckRequest>,
) -> ApiResult<Json<GitKbRemoteCheckResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_GITKB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Viewer)
        .await?;

    let response = services
        .gitkb
        .check_remote(&principal, req.space_id)
        .await?;
    Ok(Json(response))
}

/// Pulls Markdown documents from the configured remote Git repository into the space KB.
#[utoipa::path(
    post,
    path = "/api/v1/gitkb/pull",
    tag = "GitKB",
    security(("bearer_auth" = [])),
    request_body = GitKbPullRequest,
    responses(
        (status = 200, description = "GitKB pull sync result", body = GitKbSyncResult),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Repository not configured or plugin disabled", body = ErrorBody)
    )
)]
pub async fn pull(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<GitKbPullRequest>,
) -> ApiResult<Json<GitKbSyncResult>> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_GITKB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let config = services
        .gitkb
        .get_config(&principal, space_id)
        .await?
        .ok_or_else(|| {
            AppError::NotFound("gitkb repository is not configured for this space".into())
        })?;
    let plan = services.gitkb.prepare_pull(&principal, space_id).await?;

    let existing_by_path: HashMap<&str, &GitKbFileMapping> = plan
        .existing_mappings
        .iter()
        .map(|m| (m.rel_path.as_str(), m))
        .collect();

    if req.dry_run.unwrap_or(false) {
        let mut files_added: i32 = 0;
        let mut files_updated: i32 = 0;
        for file in &plan.remote_files {
            if let Some(mapping) = existing_by_path.get(file.rel_path.as_str()) {
                if mapping.content_sha256 != file.content_sha256 {
                    files_updated += 1;
                }
            } else {
                files_added += 1;
            }
        }
        let files_deleted = i32::try_from(plan.deleted_mappings.len()).unwrap_or(i32::MAX);
        let now = Utc::now();
        let run = GitKbSyncRunSummary {
            id: GitKbSyncRunId::new(),
            repo_id: plan.repo_id,
            space_id,
            direction: GitKbSyncDirection::Pull,
            status: GitKbSyncStatus::Succeeded,
            commit_before: plan.commit_before,
            commit_after: plan.commit_after,
            files_added,
            files_updated,
            files_deleted,
            conflict_paths: Vec::new(),
            message: Some(format!(
                "dry run: +{files_added} / ~{files_updated} / -{files_deleted} Markdown file(s)"
            )),
            approval_id: None,
            triggered_by: Some(principal.user_id),
            created_at: now,
            finished_at: Some(now),
        };
        return Ok(Json(GitKbSyncResult {
            run,
            config,
            approval_id: None,
            requires_approval: false,
            conflict_detected: false,
        }));
    }

    let rag_plugin_enabled = services
        .core
        .plugins
        .is_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_RAG)
        .await
        .unwrap_or(false);
    let should_auto_rag = config.auto_rag_sync && rag_plugin_enabled;

    let mut applied_changes = Vec::with_capacity(plan.remote_files.len());
    let mut rag_upsert_docs: Vec<(DocumentId, String, String)> = Vec::new();
    let mut files_added: i32 = 0;
    let mut files_updated: i32 = 0;

    for file in &plan.remote_files {
        let mapped = existing_by_path.get(file.rel_path.as_str()).copied();
        let existing_doc = match mapped {
            Some(m) => match services.kb.get_document(&principal, m.kb_doc_id).await {
                Ok(doc) if doc.space_id == space_id => Some((m, doc)),
                _ => None,
            },
            None => None,
        };

        if let Some((mapping, doc)) = existing_doc {
            let changed = mapping.content_sha256 != file.content_sha256
                || doc.content_md != file.content_md
                || doc.title != file.title;
            if changed {
                let updated = services
                    .kb
                    .update_document(
                        &principal,
                        doc.id,
                        UpdateDocumentRequest {
                            title: Some(file.title.clone()),
                            folder_id: None,
                            content_md: Some(file.content_md.clone()),
                        },
                    )
                    .await?;
                files_updated += 1;
                if should_auto_rag {
                    rag_upsert_docs.push((updated.id, updated.title, updated.content_md));
                }
            }
            applied_changes.push(GitKbAppliedPullChange {
                rel_path: file.rel_path.clone(),
                kb_doc_id: doc.id,
                content_sha256: file.content_sha256.clone(),
            });
        } else {
            let created = services
                .kb
                .create_document(
                    &principal,
                    CreateDocumentRequest {
                        space_id,
                        folder_id: None,
                        title: file.title.clone(),
                        content_md: Some(file.content_md.clone()),
                    },
                )
                .await?;
            files_added += 1;
            if should_auto_rag {
                rag_upsert_docs.push((created.id, created.title, created.content_md));
            }
            applied_changes.push(GitKbAppliedPullChange {
                rel_path: file.rel_path.clone(),
                kb_doc_id: created.id,
                content_sha256: file.content_sha256.clone(),
            });
        }
    }

    let mut deleted_rel_paths = Vec::with_capacity(plan.deleted_mappings.len());
    let mut files_deleted: i32 = 0;
    for mapping in &plan.deleted_mappings {
        let _ = services
            .kb
            .delete_document(&principal, mapping.kb_doc_id)
            .await;
        if rag_plugin_enabled {
            let source_uri = format!("fdb://{space_id}/kb/doc/{}", mapping.kb_doc_id);
            let _ = services
                .rag
                .delete_by_source_uri(principal.org_id, space_id, &source_uri)
                .await;
        }
        deleted_rel_paths.push(mapping.rel_path.clone());
        files_deleted += 1;
    }

    if should_auto_rag {
        for (kb_doc_id, title, content_md) in rag_upsert_docs {
            let source_uri = format!("fdb://{space_id}/kb/doc/{kb_doc_id}");
            let _ = services
                .rag
                .submit_index(
                    &principal,
                    IndexRagDocumentRequest {
                        space_id,
                        source_uri,
                        title,
                        content: Some(content_md),
                        chunks: None,
                        embedding_model: None,
                    },
                )
                .await;
        }
    }

    let summary_msg =
        format!("pulled +{files_added} / ~{files_updated} / -{files_deleted} Markdown file(s)");
    let result = services
        .gitkb
        .record_pull_result(
            &principal,
            space_id,
            &plan,
            &applied_changes,
            files_added,
            files_updated,
            files_deleted,
            &deleted_rel_paths,
            Some(summary_msg),
        )
        .await?;

    let target_id = result.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "gitkb.sync.pull",
            "gitkb_sync_run",
            Some(&target_id),
            json!({
                "repo_id": result.config.id,
                "commit_before": result.run.commit_before,
                "commit_after": result.run.commit_after,
                "files_added": files_added,
                "files_updated": files_updated,
                "files_deleted": files_deleted,
                "auto_rag_sync": should_auto_rag,
            }),
            None,
        )
        .await;

    Ok(Json(result))
}

/// Pushes space Markdown knowledge documents to the configured remote Git repository
/// (fast-forward only, with optional HITL approval gating).
#[utoipa::path(
    post,
    path = "/api/v1/gitkb/push",
    tag = "GitKB",
    security(("bearer_auth" = [])),
    request_body = GitKbPushRequest,
    responses(
        (status = 200, description = "GitKB push sync result (or pending approval / conflict)", body = GitKbSyncResult),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Repository not configured or plugin disabled", body = ErrorBody)
    )
)]
pub async fn push(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<GitKbPushRequest>,
) -> ApiResult<Json<GitKbSyncResult>> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_GITKB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let config = services
        .gitkb
        .get_config(&principal, space_id)
        .await?
        .ok_or_else(|| {
            AppError::NotFound("gitkb repository is not configured for this space".into())
        })?;

    let dry_run = req.dry_run.unwrap_or(false);
    if config.require_push_approval && !dry_run {
        let approval = services
            .core
            .approvals
            .create_approval(
                &principal,
                CreateApprovalRequest {
                    space_id,
                    conversation_id: None,
                    action_kind: "tool.gitkb_sync_push".to_string(),
                    title: format!("GitKB Push ({})", config.branch),
                    summary: format!(
                        "Push knowledge base Markdown changes to {} (branch '{}')",
                        config.remote_url, config.branch
                    ),
                    payload_json: Some(json!({
                        "tool_name": "gitkb_sync_push",
                        "arguments": {
                            "commit_message": req.commit_message,
                        }
                    })),
                    risk_level: Some(ApprovalRiskLevel::High),
                    expires_at: None,
                },
            )
            .await?;

        let result = services
            .gitkb
            .record_pending_push_approval(
                &principal,
                space_id,
                approval.id,
                req.commit_message.as_deref(),
            )
            .await?;

        let target_id = result.run.id.to_string();
        let _ = services
            .core
            .audit
            .record(
                principal.org_id,
                Some(space_id),
                Some(principal.user_id),
                "gitkb.sync.push",
                "gitkb_sync_run",
                Some(&target_id),
                json!({
                    "repo_id": result.config.id,
                    "requires_approval": true,
                    "approval_id": approval.id,
                }),
                None,
            )
            .await;

        return Ok(Json(result));
    }

    let snapshots = export_space_kb_snapshots(&services.kb, &principal, space_id).await?;
    let result = services
        .gitkb
        .execute_push(
            &principal,
            space_id,
            &snapshots,
            req.commit_message.as_deref(),
            dry_run,
            None,
        )
        .await?;

    let target_id = result.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "gitkb.sync.push",
            "gitkb_sync_run",
            Some(&target_id),
            json!({
                "repo_id": result.config.id,
                "status": result.run.status,
                "dry_run": dry_run,
                "conflict_detected": result.conflict_detected,
                "commit_before": result.run.commit_before,
                "commit_after": result.run.commit_after,
                "files_added": result.run.files_added,
                "files_updated": result.run.files_updated,
                "files_deleted": result.run.files_deleted,
            }),
            None,
        )
        .await;

    Ok(Json(result))
}
