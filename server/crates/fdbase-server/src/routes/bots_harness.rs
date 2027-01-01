//! Cloud Bot <-> Local Compute-Node Harness routing status and binding HTTP routes.

use axum::Json;
use axum::extract::{Path, State};
use fdbase_proto::dto::bots::{
    BotComputeNodeOptionDto, BotHarnessStatusDto, BotSummary, UpdateBotHarnessBindingRequest,
};
use fdbase_proto::{ErrorBody, SpaceId, SpaceRole};
use serde_json::json;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::bot_executor::{LocalHarnessRoutingStatus, resolve_local_harness_routing};
use crate::error::ApiResult;
use crate::routes::bots::authorize_bots_space;
use crate::state::AppState;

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
    let effective_slug = match &routing {
        LocalHarnessRoutingStatus::LocalReady {
            node_slug: Some(slug),
            ..
        } => Some(slug.as_str()),
        _ => bot
            .local_harness_binding
            .as_ref()
            .and_then(|b| b.compute_node_id.as_deref()),
    };
    let node_summary = match effective_slug {
        Some(slug) => state.compat.node_summary(org_id, slug).await,
        None => None,
    };
    let (node_protocol_version, node_capabilities, node_last_seen_at) = match node_summary {
        Some((protocol_version, capabilities, last_seen_at)) => {
            (Some(protocol_version), capabilities, Some(last_seen_at))
        }
        None => (None, Vec::new(), None),
    };
    let available_nodes: Vec<BotComputeNodeOptionDto> = state
        .compat
        .list_org_nodes(org_id)
        .await
        .into_iter()
        .map(|node| BotComputeNodeOptionDto {
            slug: node.slug,
            name: node.name,
            online: node.online,
            capabilities: node.capabilities,
            allowed_roots: node.allowed_roots,
            installed_harnesses: node.installed_harnesses,
            last_seen_at: Some(node.last_seen_at),
        })
        .collect();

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
        available_nodes,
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
