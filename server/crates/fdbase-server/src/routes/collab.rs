//! Collaboration annotation threads, comments, `@mention` notifications, and space presence routes.

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_proto::dto::collab::{
    CollabCommentView, CollabPresenceHeartbeatRequest, CollabPresenceMember, CollabThreadSummary,
    CreateCollabCommentRequest, CreateCollabThreadRequest, UpdateCollabThreadStatusRequest,
};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::plugins::CORE_PLUGIN_COLLAB;
use fdbase_proto::{
    AppError, CollabThreadId, CollabThreadStatus, ErrorBody, Principal, SpaceId, SpaceRole,
};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

/// Query parameters for `GET /api/v1/collab/threads`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListCollabThreadsQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
    /// Optional `fdb://` target resource URI filter.
    pub target_uri: Option<String>,
    /// Optional thread lifecycle status filter (`open` or `resolved`).
    pub status: Option<CollabThreadStatus>,
}

/// Query parameters for `GET /api/v1/collab/presence`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListCollabPresenceQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
    /// Optional `fdb://` target resource URI filter.
    pub target_uri: Option<String>,
}

async fn load_thread_and_authorize(
    services: &RuntimeServices,
    principal: &Principal,
    thread_id: CollabThreadId,
    required_role: SpaceRole,
) -> Result<CollabThreadSummary, AppError> {
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_COLLAB)
        .await?;
    let thread = services.collab.get_thread(principal, thread_id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(thread.space_id), CORE_PLUGIN_COLLAB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(principal, thread.space_id, required_role)
        .await?;
    Ok(thread)
}

/// Lists anchored collaboration threads within a space, optionally filtered by target URI or status.
#[utoipa::path(
    get,
    path = "/api/v1/collab/threads",
    tag = "Collab",
    security(("bearer_auth" = [])),
    params(ListCollabThreadsQuery),
    responses(
        (status = 200, description = "Collaboration threads", body = [CollabThreadSummary]),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_threads(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListCollabThreadsQuery>,
) -> ApiResult<Json<Vec<CollabThreadSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_COLLAB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let threads = services
        .collab
        .list_threads(
            &principal,
            query.space_id,
            query.target_uri.as_deref(),
            query.status,
        )
        .await?;
    Ok(Json(threads))
}

/// Creates a new anchored collaboration thread with its opening comment and emits a realtime event.
#[utoipa::path(
    post,
    path = "/api/v1/collab/threads",
    tag = "Collab",
    security(("bearer_auth" = [])),
    request_body = CreateCollabThreadRequest,
    responses(
        (status = 201, description = "Collaboration thread created", body = CollabThreadSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_thread(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateCollabThreadRequest>,
) -> ApiResult<(StatusCode, Json<CollabThreadSummary>)> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_COLLAB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Editor)
        .await?;

    let (thread, mentions) = services.collab.create_thread(&principal, req).await?;

    let attention_dot = if mentions.is_empty() {
        AttentionDot::None
    } else {
        AttentionDot::Unread
    };
    services.core.events.publish(SystemEvent::CollabActivity {
        org_id: principal.org_id,
        space_id: thread.space_id,
        target_uri: thread.target_uri.clone(),
        thread_id: thread.id,
        action: "thread_created".to_string(),
        actor_name: principal.display_name.clone(),
        mentions: mentions.clone(),
        attention_dot,
    });

    let target_id = thread.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(thread.space_id),
            Some(principal.user_id),
            "collab.thread.create",
            "collab_thread",
            Some(&target_id),
            json!({
                "target_uri": thread.target_uri,
                "mentions": mentions,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(thread)))
}

/// Appends a reply comment to an existing collaboration thread and emits a realtime event.
#[utoipa::path(
    post,
    path = "/api/v1/collab/threads/{id}/comments",
    tag = "Collab",
    security(("bearer_auth" = [])),
    params(("id" = CollabThreadId, Path, description = "Collaboration thread ID")),
    request_body = CreateCollabCommentRequest,
    responses(
        (status = 201, description = "Comment added", body = CollabCommentView),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Thread not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn add_comment(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<CollabThreadId>,
    Json(req): Json<CreateCollabCommentRequest>,
) -> ApiResult<(StatusCode, Json<CollabCommentView>)> {
    let services = state.require_services()?;
    let existing = load_thread_and_authorize(services, &principal, id, SpaceRole::Editor).await?;

    let (comment, target_uri, mentions) = services.collab.add_comment(&principal, id, req).await?;

    let attention_dot = if mentions.is_empty() {
        AttentionDot::None
    } else {
        AttentionDot::Unread
    };
    services.core.events.publish(SystemEvent::CollabActivity {
        org_id: principal.org_id,
        space_id: existing.space_id,
        target_uri: target_uri.clone(),
        thread_id: id,
        action: "comment_added".to_string(),
        actor_name: principal.display_name.clone(),
        mentions: mentions.clone(),
        attention_dot,
    });

    let target_id = comment.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "collab.comment.create",
            "collab_comment",
            Some(&target_id),
            json!({
                "thread_id": id,
                "target_uri": target_uri,
                "mentions": mentions,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(comment)))
}

/// Resolves or reopens a collaboration thread and emits a realtime status update event.
#[utoipa::path(
    patch,
    path = "/api/v1/collab/threads/{id}/status",
    tag = "Collab",
    security(("bearer_auth" = [])),
    params(("id" = CollabThreadId, Path, description = "Collaboration thread ID")),
    request_body = UpdateCollabThreadStatusRequest,
    responses(
        (status = 200, description = "Thread status updated", body = CollabThreadSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Thread not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_thread_status(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<CollabThreadId>,
    Json(req): Json<UpdateCollabThreadStatusRequest>,
) -> ApiResult<Json<CollabThreadSummary>> {
    let services = state.require_services()?;
    let _existing = load_thread_and_authorize(services, &principal, id, SpaceRole::Editor).await?;

    let updated = services
        .collab
        .update_thread_status(&principal, id, req)
        .await?;

    services.core.events.publish(SystemEvent::CollabActivity {
        org_id: principal.org_id,
        space_id: updated.space_id,
        target_uri: updated.target_uri.clone(),
        thread_id: updated.id,
        action: "status_updated".to_string(),
        actor_name: principal.display_name.clone(),
        mentions: Vec::new(),
        attention_dot: AttentionDot::None,
    });

    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(updated.space_id),
            Some(principal.user_id),
            "collab.thread.status",
            "collab_thread",
            Some(&target_id),
            json!({
                "status": updated.status,
                "target_uri": updated.target_uri,
            }),
            None,
        )
        .await;

    Ok(Json(updated))
}

/// Deletes a collaboration thread and its comments, emitting a realtime removal event.
#[utoipa::path(
    delete,
    path = "/api/v1/collab/threads/{id}",
    tag = "Collab",
    security(("bearer_auth" = [])),
    params(("id" = CollabThreadId, Path, description = "Collaboration thread ID")),
    responses(
        (status = 204, description = "Collaboration thread deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Thread not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_thread(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<CollabThreadId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let _existing = load_thread_and_authorize(services, &principal, id, SpaceRole::Editor).await?;

    let (space_id, target_uri) = services.collab.delete_thread(&principal, id).await?;

    services.core.events.publish(SystemEvent::Removed {
        org_id: principal.org_id,
        space_id: Some(space_id),
        resource_kind: "collab_thread".to_string(),
        resource_id: id.to_string(),
    });

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "collab.thread.delete",
            "collab_thread",
            Some(&target_id),
            json!({ "target_uri": target_uri }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Records a caller presence heartbeat for a target resource and returns currently active members.
#[utoipa::path(
    post,
    path = "/api/v1/collab/presence",
    tag = "Collab",
    security(("bearer_auth" = [])),
    request_body = CollabPresenceHeartbeatRequest,
    responses(
        (status = 200, description = "Active presence members", body = [CollabPresenceMember]),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn heartbeat_presence(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CollabPresenceHeartbeatRequest>,
) -> ApiResult<Json<Vec<CollabPresenceMember>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(req.space_id), CORE_PLUGIN_COLLAB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, req.space_id, SpaceRole::Viewer)
        .await?;

    let active = services.collab.heartbeat_presence(&principal, req).await?;
    Ok(Json(active))
}

/// Lists active presence members in a space, optionally filtered by target URI.
#[utoipa::path(
    get,
    path = "/api/v1/collab/presence",
    tag = "Collab",
    security(("bearer_auth" = [])),
    params(ListCollabPresenceQuery),
    responses(
        (status = 200, description = "Active presence members", body = [CollabPresenceMember]),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_presence(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListCollabPresenceQuery>,
) -> ApiResult<Json<Vec<CollabPresenceMember>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_COLLAB)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let active = services
        .collab
        .list_presence(&principal, query.space_id, query.target_uri.as_deref())
        .await?;
    Ok(Json(active))
}
