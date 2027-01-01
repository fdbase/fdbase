//! Core Plugin `core.bots` HTTP routes mounted under `/api/v1/spaces/{space_id}/bots*`:
//! - Named Bots CRUD,
//! - Phase 3 Bot x Plugin RBAC matrix bindings & evaluation,
//! - Persistent multi-bot threads & `?since_rev=` incremental message sync + `@mention`/`@all`
//!   concurrent routing & deterministic final summarizer,
//! - Built-in `team` collaborative tasks.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use fdbase_proto::dto::bots::{
    BotHarnessStatusDto, BotPluginAccessDecision, BotPluginBindingDto, BotSummary, BotTeamTaskDto,
    BotThreadMessageDto, BotThreadSummary, CreateBotRequest, CreateBotTeamTaskRequest,
    CreateBotThreadRequest, EvaluateBotPluginAccessRequest, PostBotThreadMessageRequest,
    PostBotThreadMessageResponse, SetBotPluginBindingsRequest, UpdateBotHarnessBindingRequest,
    UpdateBotRequest, UpdateBotTeamTaskRequest,
};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::plugins::CORE_PLUGIN_BOTS;
use fdbase_proto::{AppError, ErrorBody, Principal, SpaceId, SpaceRole};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::bot_executor::resolve_local_harness_routing;
use crate::error::ApiResult;
pub use crate::routes::bot_triggers::{
    ListBotTriggerRunsQuery, ListBotTriggersQuery, create_bot_trigger, delete_bot_trigger,
    list_bot_trigger_runs, list_bot_triggers, run_bot_trigger, update_bot_trigger,
};
use crate::state::{AppState, RuntimeServices};

/// Query parameters for `GET /api/v1/spaces/{space_id}/bots`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListBotsQuery {
    /// When `true`, only return enabled bots.
    pub enabled_only: Option<bool>,
}

/// Query parameters for `GET /api/v1/spaces/{space_id}/bots/threads/{thread_id}/messages`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListBotThreadMessagesQuery {
    /// Return only messages with `rev > since_rev` for incremental sync.
    pub since_rev: Option<i64>,
}

/// Query parameters for `GET /api/v1/spaces/{space_id}/bots/team-tasks`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListBotTeamTasksQuery {
    /// Optional status filter (`pending`, `in_progress`, `completed`, `failed`, `cancelled`).
    pub status: Option<String>,
    /// Optional target bot ID filter.
    pub to_bot_id: Option<Uuid>,
    /// Optional thread ID filter.
    pub thread_id: Option<Uuid>,
}

/// Mounts all Core Plugin `core.bots` HTTP routes (bots, RBAC bindings, threads, team tasks,
/// and autonomous duty triggers).
pub(crate) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/spaces/{space_id}/bots",
            get(list_bots).post(create_bot),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/threads",
            get(list_bot_threads).post(create_bot_thread),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/threads/{thread_id}",
            get(get_bot_thread).delete(delete_bot_thread),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/threads/{thread_id}/messages",
            get(list_bot_thread_messages).post(post_bot_thread_message),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/team-tasks",
            get(list_bot_team_tasks).post(create_bot_team_task),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/team-tasks/{task_id}",
            patch(update_bot_team_task),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/triggers",
            get(list_bot_triggers),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/triggers/{trigger_id}",
            patch(update_bot_trigger).delete(delete_bot_trigger),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/triggers/{trigger_id}/run",
            post(run_bot_trigger),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/triggers/{trigger_id}/runs",
            get(list_bot_trigger_runs),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/{bot_id}",
            get(get_bot).patch(update_bot).delete(delete_bot),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/{bot_id}/triggers",
            post(create_bot_trigger),
        )
        // Wave 2 OpenAPI/mount note: register `routes::bots::get_bot_harness_status` and
        // `routes::bots::update_bot_harness_binding` in `openapi.rs` and `LocalHarnessKind`,
        // `LocalHarnessBinding`, `UpdateBotHarnessBindingRequest`, `BotHarnessStatusDto` in
        // `openapi_schemas.rs` (kept untouched in Wave 1).
        .route(
            "/api/v1/spaces/{space_id}/bots/{bot_id}/harness",
            get(get_bot_harness_status).put(update_bot_harness_binding),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/{bot_id}/bindings",
            get(list_bot_plugin_bindings).put(set_bot_plugin_bindings),
        )
        .route(
            "/api/v1/spaces/{space_id}/bots/{bot_id}/bindings/evaluate",
            post(evaluate_bot_plugin_access),
        )
}

pub(super) async fn authorize_bots_space(
    services: &RuntimeServices,
    principal: &Principal,
    space_id: SpaceId,
    required_role: SpaceRole,
) -> Result<(), AppError> {
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_BOTS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(principal, space_id, required_role)
        .await?;
    Ok(())
}

// ============================================================================
// Named Bots CRUD
// ============================================================================

/// Lists named bots in a space.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/bots",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ListBotsQuery
    ),
    responses(
        (status = 200, description = "Space bots", body = [BotSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled or space not found", body = ErrorBody)
    )
)]
pub async fn list_bots(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Query(query): Query<ListBotsQuery>,
) -> ApiResult<Json<Vec<BotSummary>>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let bots = services
        .bots
        .list_bots(&principal, space_id, query.enabled_only.unwrap_or(false))
        .await?;
    Ok(Json(bots))
}

/// Creates a new named bot in a space.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/bots",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = CreateBotRequest,
    responses(
        (status = 201, description = "Bot created", body = BotSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled or space not found", body = ErrorBody),
        (status = 409, description = "Duplicate bot slug in space", body = ErrorBody)
    )
)]
pub async fn create_bot(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<CreateBotRequest>,
) -> ApiResult<(StatusCode, Json<BotSummary>)> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    let bot = services.bots.create_bot(&principal, space_id, req).await?;

    let target_id = bot.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "bots.create",
            "bot",
            Some(&target_id),
            json!({
                "slug": bot.slug,
                "name": bot.name,
                "harness_engine": bot.harness_engine,
                "local_harness_binding": bot.local_harness_binding,
            }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(bot)))
}

/// Fetches a single named bot by ID.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/bots/{bot_id}",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("bot_id" = Uuid, Path, description = "Bot ID")
    ),
    responses(
        (status = 200, description = "Bot summary", body = BotSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Bot not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_bot(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, bot_id)): Path<(SpaceId, Uuid)>,
) -> ApiResult<Json<BotSummary>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let bot = services.bots.get_bot(&principal, space_id, bot_id).await?;
    Ok(Json(bot))
}

/// Partially updates an existing named bot.
#[utoipa::path(
    patch,
    path = "/api/v1/spaces/{space_id}/bots/{bot_id}",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("bot_id" = Uuid, Path, description = "Bot ID")
    ),
    request_body = UpdateBotRequest,
    responses(
        (status = 200, description = "Bot updated", body = BotSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Bot not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_bot(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, bot_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<UpdateBotRequest>,
) -> ApiResult<Json<BotSummary>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    let updated = services
        .bots
        .update_bot(&principal, space_id, bot_id, req)
        .await?;
    Ok(Json(updated))
}

/// Deletes a named bot and its plugin bindings.
#[utoipa::path(
    delete,
    path = "/api/v1/spaces/{space_id}/bots/{bot_id}",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("bot_id" = Uuid, Path, description = "Bot ID")
    ),
    responses(
        (status = 204, description = "Bot deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Bot not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_bot(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, bot_id)): Path<(SpaceId, Uuid)>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    services
        .bots
        .delete_bot(&principal, space_id, bot_id)
        .await?;

    let target_id = bot_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "bots.delete",
            "bot",
            Some(&target_id),
            json!({ "bot_id": bot_id }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

// ============================================================================
// Cloud Bot <-> Local Compute-Node Harness Routing Binding (ROADMAP §7 P1-1)
// Wave 2 OpenAPI note: register `get_bot_harness_status` & `update_bot_harness_binding`
// in `openapi.rs` and harness DTOs in `openapi_schemas.rs`.
// ============================================================================

async fn build_bot_harness_status_dto(
    state: &AppState,
    org_id: fdbase_proto::OrgId,
    bot: &BotSummary,
) -> BotHarnessStatusDto {
    let routing = resolve_local_harness_routing(
        bot.local_harness_binding.as_ref(),
        Some(state.compat.as_ref()),
        org_id,
    )
    .await;
    let node_summary = match bot
        .local_harness_binding
        .as_ref()
        .and_then(|b| b.compute_node_id.as_deref())
    {
        Some(slug) => state.compat.node_summary(org_id, slug).await,
        None => None,
    };
    let (node_protocol_version, node_capabilities, node_last_seen_at) = match node_summary {
        Some((protocol_version, capabilities, last_seen_at)) => {
            (Some(protocol_version), capabilities, Some(last_seen_at))
        }
        None => (None, Vec::new(), None),
    };

    BotHarnessStatusDto {
        bot_id: bot.id,
        bot_slug: bot.slug.clone(),
        harness_engine: bot.harness_engine.clone(),
        local_harness_binding: bot.local_harness_binding.clone(),
        node_online: routing.node_online(),
        routing_mode: routing.routing_mode().to_string(),
        status_message: routing.status_message(),
        node_capabilities,
        node_protocol_version,
        node_last_seen_at,
    }
}

/// Returns a named bot's local compute-node harness binding and live node presence status.
///
/// Wave 2 OpenAPI registration note: add `routes::bots::get_bot_harness_status` to `openapi.rs`.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/bots/{bot_id}/harness",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("bot_id" = Uuid, Path, description = "Bot ID")
    ),
    responses(
        (status = 200, description = "Bot local harness binding and live node status", body = BotHarnessStatusDto),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Bot not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_bot_harness_status(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, bot_id)): Path<(SpaceId, Uuid)>,
) -> ApiResult<Json<BotHarnessStatusDto>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let bot = services.bots.get_bot(&principal, space_id, bot_id).await?;
    Ok(Json(
        build_bot_harness_status_dto(&state, principal.org_id, &bot).await,
    ))
}

/// Sets, updates, or clears a named bot's local compute-node harness routing binding.
///
/// Wave 2 OpenAPI registration note: add `routes::bots::update_bot_harness_binding` to `openapi.rs`.
#[utoipa::path(
    put,
    path = "/api/v1/spaces/{space_id}/bots/{bot_id}/harness",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("bot_id" = Uuid, Path, description = "Bot ID")
    ),
    request_body = UpdateBotHarnessBindingRequest,
    responses(
        (status = 200, description = "Updated bot harness binding and live node status", body = BotHarnessStatusDto),
        (status = 400, description = "Invalid local harness binding", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Bot not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_bot_harness_binding(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, bot_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<UpdateBotHarnessBindingRequest>,
) -> ApiResult<Json<BotHarnessStatusDto>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    let updated = services
        .bots
        .update_local_harness_binding(&principal, space_id, bot_id, req.local_harness_binding)
        .await?;

    let target_id = bot_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "bots.harness.updated",
            "bot",
            Some(&target_id),
            json!({
                "bot_slug": updated.slug,
                "harness_engine": updated.harness_engine,
                "local_harness_binding": updated.local_harness_binding,
            }),
            None,
        )
        .await;

    Ok(Json(
        build_bot_harness_status_dto(&state, principal.org_id, &updated).await,
    ))
}

// ============================================================================
// Phase 3 Bot x Plugin RBAC Matrix
// ============================================================================

/// Lists declarative plugin capability bindings for a bot.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/bots/{bot_id}/bindings",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("bot_id" = Uuid, Path, description = "Bot ID")
    ),
    responses(
        (status = 200, description = "Bot plugin bindings", body = [BotPluginBindingDto]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Bot not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_bot_plugin_bindings(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, bot_id)): Path<(SpaceId, Uuid)>,
) -> ApiResult<Json<Vec<BotPluginBindingDto>>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let bindings = services
        .bots
        .list_plugin_bindings(&principal, space_id, bot_id)
        .await?;
    Ok(Json(bindings))
}

/// Atomically replaces all plugin capability bindings for a bot (requires Space Admin).
#[utoipa::path(
    put,
    path = "/api/v1/spaces/{space_id}/bots/{bot_id}/bindings",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("bot_id" = Uuid, Path, description = "Bot ID")
    ),
    request_body = SetBotPluginBindingsRequest,
    responses(
        (status = 200, description = "Updated bot plugin bindings", body = [BotPluginBindingDto]),
        (status = 400, description = "Invalid binding specification", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Bot not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn set_bot_plugin_bindings(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, bot_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<SetBotPluginBindingsRequest>,
) -> ApiResult<Json<Vec<BotPluginBindingDto>>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Admin).await?;
    let bindings = services
        .bots
        .set_plugin_bindings(&principal, space_id, bot_id, req)
        .await?;

    let target_id = bot_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "bots.bindings.updated",
            "bot",
            Some(&target_id),
            json!({ "binding_count": bindings.len() }),
            None,
        )
        .await;

    Ok(Json(bindings))
}

/// Evaluates whether the caller can invoke a plugin capability through the specified bot.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/bots/{bot_id}/bindings/evaluate",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("bot_id" = Uuid, Path, description = "Bot ID")
    ),
    request_body = EvaluateBotPluginAccessRequest,
    responses(
        (status = 200, description = "RBAC access decision", body = BotPluginAccessDecision),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Bot not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn evaluate_bot_plugin_access(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, bot_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<EvaluateBotPluginAccessRequest>,
) -> ApiResult<Json<BotPluginAccessDecision>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let decision = services
        .bots
        .evaluate_plugin_access(
            &principal,
            space_id,
            bot_id,
            &req.plugin_id,
            &req.capability,
        )
        .await?;
    Ok(Json(decision))
}

// ============================================================================
// Persistent Multi-Bot Threads & Messages (?since_rev=)
// ============================================================================

/// Lists persistent multi-bot threads in a space.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/bots/threads",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    responses(
        (status = 200, description = "Bot threads", body = [BotThreadSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled or space not found", body = ErrorBody)
    )
)]
pub async fn list_bot_threads(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
) -> ApiResult<Json<Vec<BotThreadSummary>>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let threads = services.bots.list_threads(&principal, space_id).await?;
    Ok(Json(threads))
}

/// Creates a persistent multi-bot thread in a space.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/bots/threads",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = CreateBotThreadRequest,
    responses(
        (status = 201, description = "Bot thread created", body = BotThreadSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled or space not found", body = ErrorBody)
    )
)]
pub async fn create_bot_thread(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<CreateBotThreadRequest>,
) -> ApiResult<(StatusCode, Json<BotThreadSummary>)> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    let thread = services
        .bots
        .create_thread(&principal, space_id, req)
        .await?;
    Ok((StatusCode::CREATED, Json(thread)))
}

/// Fetches a persistent multi-bot thread by ID.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/bots/threads/{thread_id}",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("thread_id" = Uuid, Path, description = "Thread ID")
    ),
    responses(
        (status = 200, description = "Bot thread summary", body = BotThreadSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Thread not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn get_bot_thread(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, thread_id)): Path<(SpaceId, Uuid)>,
) -> ApiResult<Json<BotThreadSummary>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let thread = services
        .bots
        .get_thread(&principal, space_id, thread_id)
        .await?;
    Ok(Json(thread))
}

/// Deletes a persistent multi-bot thread and all its messages.
#[utoipa::path(
    delete,
    path = "/api/v1/spaces/{space_id}/bots/threads/{thread_id}",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("thread_id" = Uuid, Path, description = "Thread ID")
    ),
    responses(
        (status = 204, description = "Bot thread deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Thread not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_bot_thread(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, thread_id)): Path<(SpaceId, Uuid)>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    services
        .bots
        .delete_thread(&principal, space_id, thread_id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Lists messages in a bot thread, optionally filtered by `?since_rev=` for incremental sync.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/bots/threads/{thread_id}/messages",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("thread_id" = Uuid, Path, description = "Thread ID"),
        ListBotThreadMessagesQuery
    ),
    responses(
        (status = 200, description = "Ordered thread messages", body = [BotThreadMessageDto]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Thread not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_bot_thread_messages(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, thread_id)): Path<(SpaceId, Uuid)>,
    Query(query): Query<ListBotThreadMessagesQuery>,
) -> ApiResult<Json<Vec<BotThreadMessageDto>>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let messages = services
        .bots
        .list_thread_messages(&principal, space_id, thread_id, query.since_rev)
        .await?;
    Ok(Json(messages))
}

/// Posts a user message to a bot thread, concurrently dispatching `@mention`/`@all` bot replies
/// and generating a final summarizer message when 2+ bots respond.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/bots/threads/{thread_id}/messages",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("thread_id" = Uuid, Path, description = "Thread ID")
    ),
    request_body = PostBotThreadMessageRequest,
    responses(
        (status = 201, description = "Message posted and bot replies dispatched", body = PostBotThreadMessageResponse),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Thread not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn post_bot_thread_message(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, thread_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<PostBotThreadMessageRequest>,
) -> ApiResult<(StatusCode, Json<PostBotThreadMessageResponse>)> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    let resp = services
        .bots
        .post_thread_message(&principal, space_id, thread_id, req)
        .await?;

    let has_pending_approval = resp
        .dispatched_bot_replies
        .iter()
        .chain(resp.summary_message.iter())
        .any(|m| m.content.contains("\"status\":\"pending_approval\""));
    let bot_id = resp
        .summary_message
        .as_ref()
        .and_then(|m| m.sender_bot_id)
        .or_else(|| {
            resp.dispatched_bot_replies
                .first()
                .and_then(|m| m.sender_bot_id)
        });
    let reply_count =
        resp.dispatched_bot_replies.len() + usize::from(resp.summary_message.is_some());
    let summary = if has_pending_approval {
        "Bot 回复包含待人工审批操作".to_string()
    } else if reply_count > 0 {
        format!("线程收到 {reply_count} 条 Bot 新回复")
    } else {
        "线程已发送新消息".to_string()
    };
    services.core.events.publish(SystemEvent::BotActivity {
        org_id: principal.org_id,
        space_id,
        thread_id: Some(thread_id),
        bot_id,
        action: "message_posted".to_string(),
        summary,
        attention_dot: if has_pending_approval {
            AttentionDot::PendingApproval
        } else {
            AttentionDot::Unread
        },
    });

    Ok((StatusCode::CREATED, Json(resp)))
}

// ============================================================================
// Built-in `team` MCP Tasks
// ============================================================================

/// Lists collaborative team tasks in a space.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/bots/team-tasks",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ListBotTeamTasksQuery
    ),
    responses(
        (status = 200, description = "Bot team tasks", body = [BotTeamTaskDto]),
        (status = 400, description = "Invalid status filter", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled or space not found", body = ErrorBody)
    )
)]
pub async fn list_bot_team_tasks(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Query(query): Query<ListBotTeamTasksQuery>,
) -> ApiResult<Json<Vec<BotTeamTaskDto>>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let tasks = services
        .bots
        .list_team_tasks(
            &principal,
            space_id,
            query.status.as_deref(),
            query.to_bot_id,
            query.thread_id,
        )
        .await?;
    Ok(Json(tasks))
}

/// Delegates a new collaborative team task to a bot in the space.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/bots/team-tasks",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(("space_id" = SpaceId, Path, description = "Space ID")),
    request_body = CreateBotTeamTaskRequest,
    responses(
        (status = 201, description = "Team task created", body = BotTeamTaskDto),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Bot, thread, or space not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_bot_team_task(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Json(req): Json<CreateBotTeamTaskRequest>,
) -> ApiResult<(StatusCode, Json<BotTeamTaskDto>)> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    let task = services
        .bots
        .create_team_task(&principal, space_id, req)
        .await?;
    services.core.events.publish(SystemEvent::BotActivity {
        org_id: principal.org_id,
        space_id,
        thread_id: task.thread_id,
        bot_id: Some(task.to_bot_id),
        action: "team_task_updated".to_string(),
        summary: format!("已委派协同任务「{}」", task.title),
        attention_dot: AttentionDot::Unread,
    });
    Ok((StatusCode::CREATED, Json(task)))
}

/// Updates the status or result text of a collaborative team task.
#[utoipa::path(
    patch,
    path = "/api/v1/spaces/{space_id}/bots/team-tasks/{task_id}",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("task_id" = Uuid, Path, description = "Team Task ID")
    ),
    request_body = UpdateBotTeamTaskRequest,
    responses(
        (status = 200, description = "Team task updated", body = BotTeamTaskDto),
        (status = 400, description = "Invalid input or forbidden status transition", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Team task not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_bot_team_task(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, task_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<UpdateBotTeamTaskRequest>,
) -> ApiResult<Json<BotTeamTaskDto>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    let updated = services
        .bots
        .update_team_task(&principal, space_id, task_id, req)
        .await?;
    services.core.events.publish(SystemEvent::BotActivity {
        org_id: principal.org_id,
        space_id,
        thread_id: updated.thread_id,
        bot_id: Some(updated.to_bot_id),
        action: "team_task_updated".to_string(),
        summary: format!("协同任务「{}」状态更新为 {}", updated.title, updated.status),
        attention_dot: if updated.status == "failed" {
            AttentionDot::Failed
        } else {
            AttentionDot::Unread
        },
    });
    Ok(Json(updated))
}
