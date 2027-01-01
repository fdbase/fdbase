//! Workflows (`core.workflows`) HTTP routes: DAG workflow CRUD, manual & external webhook
//! triggers, and async execution. Run history, HITL resume, cancel, and retry live in
//! `workflows_runs.rs`.

#[path = "workflows_runs.rs"]
mod runs;

pub use runs::{
    __path_cancel_run, __path_get_run_detail, __path_list_runs, __path_resume_run,
    __path_retry_run, ListWorkflowRunsQuery, cancel_run, get_run_detail, list_runs, resume_run,
    retry_run,
};
pub(crate) use runs::{
    handle_workflow_pending_approval, handle_workflow_pending_approval_with,
    publish_workflow_run_event, publish_workflow_run_event_with,
};

use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header::AUTHORIZATION};
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKFLOWS;
use fdbase_proto::dto::workflows::{
    CreateWorkflowRequest, TriggerWorkflowRequest, UpdateWorkflowRequest,
    WorkflowDefinitionSummary, WorkflowRunDetail,
};
use fdbase_proto::{
    AppError, ErrorBody, Principal, SpaceId, SpaceRole, WorkflowId, WorkflowRunId,
    WorkflowTriggerKind,
};
use serde::Deserialize;
use serde_json::{Value, json};
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::bot_trigger_scheduler::fire_bot_event_triggers_async;
use crate::error::ApiResult;
use crate::state::AppState;
use crate::workflow_executor::resolve_system_principal;

/// Query parameters for `GET /api/v1/workflows`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListWorkflowsQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
}

/// Query parameters for `POST /api/v1/workflows/{id}/trigger` and `POST /api/v1/workflows/{id}/webhook`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct TriggerWorkflowQuery {
    /// When `true`, creates the run immediately and drives DAG execution asynchronously in the background.
    #[serde(rename = "async", default)]
    pub is_async: bool,
}

fn extract_optional_bearer_token(headers: &HeaderMap) -> Option<&str> {
    let raw = headers.get(AUTHORIZATION)?.to_str().ok()?.trim();
    let (scheme, token) = raw.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let clean = token.trim();
    (!clean.is_empty()).then_some(clean)
}

fn extract_idempotency_key_header(headers: &HeaderMap) -> Option<String> {
    headers
        .get("Idempotency-Key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn spawn_async_workflow_drive(
    state: &AppState,
    services: Arc<crate::state::RuntimeServices>,
    principal: Principal,
    run_id: WorkflowRunId,
) {
    state.tracker.spawn(async move {
        match services
            .workflows
            .drive_run_by_id(principal.org_id, run_id, Some(&principal))
            .await
        {
            Ok(exec) => match handle_workflow_pending_approval(&services, &principal, exec).await {
                Ok(final_detail) => publish_workflow_run_event(&services, &final_detail),
                Err(err) => {
                    tracing::warn!(
                        %run_id,
                        error = format!("{err:#}"),
                        "async workflow pending approval attachment failed"
                    );
                }
            },
            Err(err) => {
                tracing::warn!(
                    %run_id,
                    error = format!("{err:#}"),
                    "async workflow execution failed"
                );
            }
        }
    });
}

/// Lists workflow definitions in a space.
#[utoipa::path(
    get,
    path = "/api/v1/workflows",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(ListWorkflowsQuery),
    responses(
        (status = 200, description = "Workflow definitions in space", body = [WorkflowDefinitionSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_workflows(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListWorkflowsQuery>,
) -> ApiResult<Json<Vec<WorkflowDefinitionSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(query.space_id),
            CORE_PLUGIN_WORKFLOWS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let items = services
        .workflows
        .list_workflows(&principal, query.space_id)
        .await?;
    Ok(Json(items))
}

/// Creates a new DAG workflow definition in a space.
#[utoipa::path(
    post,
    path = "/api/v1/workflows",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    request_body = CreateWorkflowRequest,
    responses(
        (status = 201, description = "Workflow created", body = WorkflowDefinitionSummary),
        (status = 400, description = "Invalid workflow DAG or fields", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_workflow(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateWorkflowRequest>,
) -> ApiResult<(StatusCode, Json<WorkflowDefinitionSummary>)> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_WORKFLOWS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let created = services.workflows.create_workflow(&principal, req).await?;
    let target_id = created.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "workflows.create",
            "workflow",
            Some(&target_id),
            json!({
                "name": created.name,
                "trigger_kind": created.trigger_kind,
                "step_count": created.steps.len(),
                "has_webhook_secret": created.has_webhook_secret,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(created)))
}

/// Fetches a single workflow definition by ID.
#[utoipa::path(
    get,
    path = "/api/v1/workflows/{id}",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("id" = WorkflowId, Path, description = "Workflow ID")),
    responses(
        (status = 200, description = "Workflow definition", body = WorkflowDefinitionSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_workflow(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkflowId>,
) -> ApiResult<Json<WorkflowDefinitionSummary>> {
    let services = state.require_services()?;
    let wf = services.workflows.get_workflow(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(wf.space_id), CORE_PLUGIN_WORKFLOWS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, wf.space_id, SpaceRole::Viewer)
        .await?;
    Ok(Json(wf))
}

/// Updates an existing workflow definition and bumps its version.
#[utoipa::path(
    patch,
    path = "/api/v1/workflows/{id}",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("id" = WorkflowId, Path, description = "Workflow ID")),
    request_body = UpdateWorkflowRequest,
    responses(
        (status = 200, description = "Workflow updated", body = WorkflowDefinitionSummary),
        (status = 400, description = "Invalid workflow DAG or fields", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_workflow(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkflowId>,
    Json(req): Json<UpdateWorkflowRequest>,
) -> ApiResult<Json<WorkflowDefinitionSummary>> {
    let services = state.require_services()?;
    let existing = services.workflows.get_workflow(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_WORKFLOWS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let updated = services
        .workflows
        .update_workflow(&principal, id, req)
        .await?;
    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(updated.space_id),
            Some(principal.user_id),
            "workflows.update",
            "workflow",
            Some(&target_id),
            json!({
                "name": updated.name,
                "version": updated.version,
                "enabled": updated.enabled,
            }),
            None,
        )
        .await;

    Ok(Json(updated))
}

/// Deletes a workflow definition, its run history, and any Vault webhook secret.
#[utoipa::path(
    delete,
    path = "/api/v1/workflows/{id}",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("id" = WorkflowId, Path, description = "Workflow ID")),
    responses(
        (status = 204, description = "Workflow deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_workflow(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<WorkflowId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = services.workflows.get_workflow(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_WORKFLOWS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let space_id = services.workflows.delete_workflow(&principal, id).await?;
    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "workflows.delete",
            "workflow",
            Some(&target_id),
            json!({ "name": existing.name }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Triggers a workflow manually and drives execution until completion or HITL pause
/// (or queues asynchronously when `?async=true`).
#[utoipa::path(
    post,
    path = "/api/v1/workflows/{id}/trigger",
    tag = "Workflows",
    security(("bearer_auth" = [])),
    params(("id" = WorkflowId, Path, description = "Workflow ID"), TriggerWorkflowQuery),
    request_body = TriggerWorkflowRequest,
    responses(
        (status = 200, description = "Workflow run detail", body = WorkflowRunDetail),
        (status = 400, description = "Workflow disabled or invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn trigger_workflow(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    headers: HeaderMap,
    Path(id): Path<WorkflowId>,
    Query(query): Query<TriggerWorkflowQuery>,
    Json(req): Json<TriggerWorkflowRequest>,
) -> ApiResult<Json<WorkflowRunDetail>> {
    let services = state.require_services()?;
    let wf = services.workflows.get_workflow(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(wf.space_id), CORE_PLUGIN_WORKFLOWS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, wf.space_id, SpaceRole::Editor)
        .await?;

    let input_json = req.input_json.unwrap_or_else(|| json!({}));
    let idempotency_key = req
        .idempotency_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| extract_idempotency_key_header(&headers));

    let detail = if query.is_async {
        let (pending_detail, created) = services
            .workflows
            .create_pending_run(
                &principal,
                id,
                WorkflowTriggerKind::Manual,
                input_json,
                idempotency_key.as_deref(),
            )
            .await?;
        publish_workflow_run_event(services, &pending_detail);
        if created {
            spawn_async_workflow_drive(
                &state,
                Arc::clone(services),
                principal.clone(),
                pending_detail.run.id,
            );
        }
        pending_detail
    } else {
        let exec = services
            .workflows
            .trigger_workflow_with_idempotency(
                &principal,
                id,
                WorkflowTriggerKind::Manual,
                input_json,
                idempotency_key.as_deref(),
            )
            .await?;
        let final_detail = handle_workflow_pending_approval(services, &principal, exec).await?;
        publish_workflow_run_event(services, &final_detail);
        final_detail
    };

    let target_id = detail.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(wf.space_id),
            Some(principal.user_id),
            "workflows.trigger",
            "workflow_run",
            Some(&target_id),
            json!({
                "workflow_id": id,
                "status": detail.run.status,
                "waiting_approval_id": detail.run.waiting_approval_id,
                "async": query.is_async,
                "idempotency_key": idempotency_key,
            }),
            None,
        )
        .await;

    Ok(Json(detail))
}

/// Triggers a workflow via webhook after constant-time `X-Webhook-Secret` verification.
///
/// Works both for unauthenticated external webhook callers (authenticating solely via
/// `X-Webhook-Secret`) and authenticated callers supplying `Authorization: Bearer <jwt>`.
/// Supports `Idempotency-Key` header deduplication and optional `?async=true`.
#[utoipa::path(
    post,
    path = "/api/v1/workflows/{id}/webhook",
    tag = "Workflows",
    security((), ("bearer_auth" = [])),
    params(("id" = WorkflowId, Path, description = "Workflow ID"), TriggerWorkflowQuery),
    request_body = Value,
    responses(
        (status = 200, description = "Workflow run detail", body = WorkflowRunDetail),
        (status = 401, description = "Invalid or missing X-Webhook-Secret header", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Workflow not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn webhook_trigger(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<WorkflowId>,
    Query(query): Query<TriggerWorkflowQuery>,
    Json(payload): Json<Value>,
) -> ApiResult<Json<WorkflowRunDetail>> {
    let services = state.require_services()?;

    let provided_secret = headers
        .get("X-Webhook-Secret")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::Unauthorized("missing or invalid X-Webhook-Secret header".into())
        })?;
    let idempotency_key = extract_idempotency_key_header(&headers);

    let (authenticated, principal, wf) = if let Some(token) =
        extract_optional_bearer_token(&headers)
    {
        let auth_principal = services
            .core
            .auth
            .authenticate_token_for_method(token, true)
            .await?;
        let wf = services.workflows.get_workflow(&auth_principal, id).await?;
        services
            .core
            .plugins
            .require_plugin_enabled(
                auth_principal.org_id,
                Some(wf.space_id),
                CORE_PLUGIN_WORKFLOWS,
            )
            .await?;
        services
            .core
            .spaces
            .require_space_access(&auth_principal, wf.space_id, SpaceRole::Editor)
            .await?;

        let verified = services
            .workflows
            .verify_webhook_secret(auth_principal.org_id, id, provided_secret)
            .await?;
        if !verified {
            return Err(AppError::Unauthorized("invalid X-Webhook-Secret header".into()).into());
        }
        (true, auth_principal, wf)
    } else {
        let (org_id, space_id, wf) = services
            .workflows
            .verify_webhook_secret_public(id, provided_secret)
            .await?;
        services
            .core
            .plugins
            .require_plugin_enabled(org_id, Some(space_id), CORE_PLUGIN_WORKFLOWS)
            .await?;
        let actor = resolve_system_principal(&services.core, org_id, wf.created_by).await?;
        (false, actor, wf)
    };

    let detail = if query.is_async {
        let (pending_detail, created) = services
            .workflows
            .create_pending_run(
                &principal,
                id,
                WorkflowTriggerKind::Webhook,
                payload,
                idempotency_key.as_deref(),
            )
            .await?;
        publish_workflow_run_event(services, &pending_detail);
        if created {
            spawn_async_workflow_drive(
                &state,
                Arc::clone(services),
                principal.clone(),
                pending_detail.run.id,
            );
        }
        pending_detail
    } else {
        let exec = if authenticated {
            services
                .workflows
                .trigger_workflow_with_idempotency(
                    &principal,
                    id,
                    WorkflowTriggerKind::Webhook,
                    payload,
                    idempotency_key.as_deref(),
                )
                .await?
        } else {
            services
                .workflows
                .trigger_workflow_system(
                    wf.org_id,
                    id,
                    WorkflowTriggerKind::Webhook,
                    payload,
                    idempotency_key.as_deref(),
                    Some(&principal),
                )
                .await?
        };
        let final_detail = handle_workflow_pending_approval(services, &principal, exec).await?;
        publish_workflow_run_event(services, &final_detail);
        final_detail
    };

    let target_id = detail.run.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            wf.org_id,
            Some(wf.space_id),
            authenticated.then_some(principal.user_id),
            "workflows.webhook",
            "workflow_run",
            Some(&target_id),
            json!({
                "workflow_id": id,
                "status": detail.run.status,
                "waiting_approval_id": detail.run.waiting_approval_id,
                "authenticated": authenticated,
                "idempotency_key": idempotency_key,
                "async": query.is_async,
            }),
            None,
        )
        .await;

    fire_bot_event_triggers_async(
        Arc::clone(services),
        principal,
        wf.space_id,
        "webhook.received",
        format!(
            "Workflow '{}' ({}) webhook received (run {})",
            wf.name, id, detail.run.id
        ),
    );

    Ok(Json(detail))
}
