//! HTTP routes for `core.bots` autonomous duty triggers (Cron + Event + Manual Run-Now).

use std::collections::HashSet;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_mod_bots::validate_sop_graph_json;
use fdbase_proto::dto::bots::{
    BotTriggerDto, BotTriggerRunDto, CreateBotTriggerRequest, RunBotTriggerRequest,
    RunBotTriggerResponse, UpdateBotTriggerRequest,
};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::{ErrorBody, Principal, SpaceId, SpaceRole};
use serde::Deserialize;
use serde_json::{Value, json};
use utoipa::IntoParams;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::bots::authorize_bots_space;
use crate::state::{AppState, RuntimeServices};
use crate::zeroclaw_bridge::assemble_bot_tool_descriptors;

/// Query parameters for `GET /api/v1/spaces/{space_id}/bots/triggers`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListBotTriggersQuery {
    /// Optional bot ID filter.
    pub bot_id: Option<Uuid>,
}

/// Query parameters for `GET /api/v1/spaces/{space_id}/bots/triggers/{trigger_id}/runs`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListBotTriggerRunsQuery {
    /// Maximum number of run records to return (default 50, max 200).
    pub limit: Option<i64>,
}

/// Lists autonomous duty triggers in a space, optionally filtered by `bot_id`.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/bots/triggers",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ListBotTriggersQuery
    ),
    responses(
        (status = 200, description = "Bot triggers", body = [BotTriggerDto]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Plugin disabled or space not found", body = ErrorBody)
    )
)]
pub async fn list_bot_triggers(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(space_id): Path<SpaceId>,
    Query(query): Query<ListBotTriggersQuery>,
) -> ApiResult<Json<Vec<BotTriggerDto>>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let triggers = services
        .bots
        .list_triggers(&principal, space_id, query.bot_id)
        .await?;
    Ok(Json(triggers))
}

/// Creates a new autonomous duty trigger for a named bot.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/bots/{bot_id}/triggers",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("bot_id" = Uuid, Path, description = "Bot ID")
    ),
    request_body = CreateBotTriggerRequest,
    responses(
        (status = 201, description = "Bot trigger created", body = BotTriggerDto),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Bot, thread, or space not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_bot_trigger(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, bot_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<CreateBotTriggerRequest>,
) -> ApiResult<(StatusCode, Json<BotTriggerDto>)> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    if let Some(ref sop) = req.sop_graph_json {
        validate_trigger_sop_for_bot(services, &principal, space_id, bot_id, sop).await?;
    }
    let trigger = services
        .bots
        .create_trigger(&principal, space_id, bot_id, req)
        .await?;

    let target_id = trigger.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "bots.triggers.create",
            "bot_trigger",
            Some(&target_id),
            json!({ "bot_id": bot_id, "name": trigger.name, "kind": trigger.kind }),
            None,
        )
        .await;

    Ok((StatusCode::CREATED, Json(trigger)))
}

/// Partially updates an existing autonomous duty trigger.
#[utoipa::path(
    patch,
    path = "/api/v1/spaces/{space_id}/bots/triggers/{trigger_id}",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("trigger_id" = Uuid, Path, description = "Trigger ID")
    ),
    request_body = UpdateBotTriggerRequest,
    responses(
        (status = 200, description = "Bot trigger updated", body = BotTriggerDto),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Trigger or thread not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn update_bot_trigger(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, trigger_id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<UpdateBotTriggerRequest>,
) -> ApiResult<Json<BotTriggerDto>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    if let Some(ref sop) = req.sop_graph_json {
        let existing = services
            .bots
            .list_triggers(&principal, space_id, None)
            .await?
            .into_iter()
            .find(|t| t.id == trigger_id);
        if let Some(trigger) = existing {
            validate_trigger_sop_for_bot(services, &principal, space_id, trigger.bot_id, sop)
                .await?;
        } else {
            validate_sop_graph_json(sop, None)?;
        }
    }
    let updated = services
        .bots
        .update_trigger(&principal, space_id, trigger_id, req)
        .await?;

    let target_id = trigger_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "bots.triggers.update",
            "bot_trigger",
            Some(&target_id),
            json!({ "name": updated.name, "enabled": updated.enabled }),
            None,
        )
        .await;

    Ok(Json(updated))
}

/// Deletes an autonomous duty trigger and its run history.
#[utoipa::path(
    delete,
    path = "/api/v1/spaces/{space_id}/bots/triggers/{trigger_id}",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("trigger_id" = Uuid, Path, description = "Trigger ID")
    ),
    responses(
        (status = 204, description = "Bot trigger deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Trigger not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_bot_trigger(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, trigger_id)): Path<(SpaceId, Uuid)>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    services
        .bots
        .delete_trigger(&principal, space_id, trigger_id)
        .await?;

    let target_id = trigger_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "bots.triggers.delete",
            "bot_trigger",
            Some(&target_id),
            json!({ "trigger_id": trigger_id }),
            None,
        )
        .await;

    Ok(StatusCode::NO_CONTENT)
}

/// Immediately executes an autonomous duty trigger and posts output to its duty thread.
#[utoipa::path(
    post,
    path = "/api/v1/spaces/{space_id}/bots/triggers/{trigger_id}/run",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("trigger_id" = Uuid, Path, description = "Trigger ID")
    ),
    request_body = Option<RunBotTriggerRequest>,
    responses(
        (status = 200, description = "Bot trigger executed", body = RunBotTriggerResponse),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Trigger or bot not found, or plugin disabled", body = ErrorBody)
    )
)]
pub async fn run_bot_trigger(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, trigger_id)): Path<(SpaceId, Uuid)>,
    req: Option<Json<RunBotTriggerRequest>>,
) -> ApiResult<Json<RunBotTriggerResponse>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Editor).await?;
    let payload = req.map(|Json(v)| v).unwrap_or_default();
    let resp = match services
        .bots
        .run_trigger_now(&principal, space_id, trigger_id, payload)
        .await
    {
        Ok(resp) => resp,
        Err(err) => {
            services.core.events.publish(SystemEvent::BotActivity {
                org_id: principal.org_id,
                space_id,
                thread_id: None,
                bot_id: None,
                action: "trigger_failed".to_string(),
                summary: format!("值班触发器执行失败：{err}"),
                attention_dot: AttentionDot::Failed,
            });
            return Err(err.into());
        }
    };

    let is_passed = resp.run.status == "passed";
    if !is_passed {
        let has_pending_approval = resp
            .posted_messages
            .iter()
            .any(|m| m.content.contains("\"status\":\"pending_approval\""));
        let is_failed = resp.run.status == "failed" || resp.run.status == "setup_wait";
        let (action, attention_dot) = if is_failed {
            ("trigger_failed", AttentionDot::Failed)
        } else if has_pending_approval {
            ("trigger_completed", AttentionDot::PendingApproval)
        } else {
            ("trigger_completed", AttentionDot::Unread)
        };
        services.core.events.publish(SystemEvent::BotActivity {
            org_id: principal.org_id,
            space_id,
            thread_id: resp.run.thread_id,
            bot_id: Some(resp.run.bot_id),
            action: action.to_string(),
            summary: format!("值班触发器「{}」执行完成", resp.trigger.name),
            attention_dot,
        });
    }

    let target_id = trigger_id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "bots.triggers.run",
            "bot_trigger",
            Some(&target_id),
            json!({
                "run_id": resp.run.id,
                "status": resp.run.status,
                "source": resp.run.trigger_source
            }),
            None,
        )
        .await;

    Ok(Json(resp))
}

/// Lists execution history records for an autonomous duty trigger.
#[utoipa::path(
    get,
    path = "/api/v1/spaces/{space_id}/bots/triggers/{trigger_id}/runs",
    tag = "Bots",
    security(("bearer_auth" = [])),
    params(
        ("space_id" = SpaceId, Path, description = "Space ID"),
        ("trigger_id" = Uuid, Path, description = "Trigger ID"),
        ListBotTriggerRunsQuery
    ),
    responses(
        (status = 200, description = "Bot trigger runs", body = [BotTriggerRunDto]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Trigger not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_bot_trigger_runs(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path((space_id, trigger_id)): Path<(SpaceId, Uuid)>,
    Query(query): Query<ListBotTriggerRunsQuery>,
) -> ApiResult<Json<Vec<BotTriggerRunDto>>> {
    let services = state.require_services()?;
    authorize_bots_space(services, &principal, space_id, SpaceRole::Viewer).await?;
    let runs = services
        .bots
        .list_trigger_runs(&principal, space_id, trigger_id, query.limit)
        .await?;
    Ok(Json(runs))
}

/// Validates a trigger's optional `sop_graph_json` against the owning bot's RBAC-authorized
/// tool set (rejecting cycles, isolated nodes, forbidden host tools, and unauthorized tool names
/// with HTTP 400).
async fn validate_trigger_sop_for_bot(
    services: &RuntimeServices,
    principal: &Principal,
    space_id: SpaceId,
    bot_id: Uuid,
    sop: &Value,
) -> ApiResult<()> {
    let bindings = services
        .bots
        .list_plugin_bindings(principal, space_id, bot_id)
        .await?;
    let enabled_bindings: Vec<_> = bindings.into_iter().filter(|b| b.enabled).collect();
    let descriptors = assemble_bot_tool_descriptors(&enabled_bindings, Some(&services.tools));
    let allowed_tools: HashSet<String> = descriptors.into_iter().map(|d| d.name).collect();
    validate_sop_graph_json(sop, Some(&allowed_tools))?;
    Ok(())
}
