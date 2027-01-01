//! Channels (`core.channels`) HTTP routes: IM/webhook channel bindings, compact `imcard`
//! approval card dispatch, HMAC-verified replay-protected card callback resolution, and
//! vendor-agnostic bidirectional webhook & HITL approval notification handlers.
//!
//! Pending Wave 2 router mounts (do not edit `lib.rs` / `openapi.rs` in Wave 1):
//! - `POST /api/v1/channels/webhook/inbound` -> `routes::channels::inbound_webhook`
//! - `POST /api/v1/channels/approvals/callback` -> `routes::channels::approval_callback`
//! - `POST /api/v1/channels/approvals/dispatch` -> `routes::channels::dispatch_approval_notification`

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_mod_channels::{
    ApprovalActionKind, ApprovalCallbackRequest, ApprovalCallbackResponse,
    DispatchApprovalNotificationRequest, InboundWebhookRequest, InboundWebhookResponse,
    OutboundApprovalCard,
};
use fdbase_proto::dto::approvals::DecideApprovalRequest;
use fdbase_proto::dto::channels::{
    ChannelBindingSummary, ChannelImCardCallbackRequest, ChannelImCardCallbackResponse,
    ChannelImCardSummary, CreateChannelBindingRequest, SendChannelImCardRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_CHANNELS;
use fdbase_proto::{AppError, ChannelBindingId, ErrorBody, SpaceId, SpaceRole};
use serde::Deserialize;
use serde_json::json;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

/// Query parameters for `GET /api/v1/channels/bindings`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListChannelBindingsQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
}

/// Query parameters for `GET /api/v1/channels/cards`.
#[derive(Debug, Deserialize, IntoParams)]
pub struct ListChannelCardsQuery {
    /// Target workspace space ID.
    pub space_id: SpaceId,
    /// Optional channel binding ID filter (also accepts `channel_id` alias).
    #[serde(alias = "channel_id")]
    pub binding_id: Option<ChannelBindingId>,
    /// Maximum number of cards to return (1..=200, default 50).
    pub limit: Option<usize>,
}

/// Lists channel bindings in a space.
#[utoipa::path(
    get,
    path = "/api/v1/channels/bindings",
    tag = "Channels",
    security(("bearer_auth" = [])),
    params(ListChannelBindingsQuery),
    responses(
        (status = 200, description = "Channel bindings in space", body = [ChannelBindingSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_bindings(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListChannelBindingsQuery>,
) -> ApiResult<Json<Vec<ChannelBindingSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_CHANNELS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let items = services
        .channels
        .list_bindings(&principal, query.space_id)
        .await?;
    Ok(Json(items))
}

/// Creates a new IM/webhook channel binding (encrypting any `signing_secret` in Vault).
#[utoipa::path(
    post,
    path = "/api/v1/channels/bindings",
    tag = "Channels",
    security(("bearer_auth" = [])),
    request_body = CreateChannelBindingRequest,
    responses(
        (status = 201, description = "Channel binding created", body = ChannelBindingSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn create_binding(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateChannelBindingRequest>,
) -> ApiResult<(StatusCode, Json<ChannelBindingSummary>)> {
    let services = state.require_services()?;
    let space_id = req.space_id;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(space_id), CORE_PLUGIN_CHANNELS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, space_id, SpaceRole::Editor)
        .await?;

    let created = services.channels.create_binding(&principal, req).await?;
    let target_id = created.id.to_string();
    if let Err(err) = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(space_id),
            Some(principal.user_id),
            "channels.binding.create",
            "channel_binding",
            Some(&target_id),
            json!({
                "provider_kind": created.provider_kind,
                "display_name": created.display_name,
                "external_chat_id": created.external_chat_id,
                "has_signing_secret": created.has_signing_secret,
            }),
            None,
        )
        .await
    {
        tracing::warn!(
            space_id = %space_id,
            binding_id = %created.id,
            error = format!("{err:#}"),
            "failed to record channels.binding.create audit entry"
        );
    }

    Ok((StatusCode::CREATED, Json(created)))
}

/// Deletes a channel binding and its Vault signing secret.
#[utoipa::path(
    delete,
    path = "/api/v1/channels/bindings/{id}",
    tag = "Channels",
    security(("bearer_auth" = [])),
    params(("id" = ChannelBindingId, Path, description = "Channel binding ID")),
    responses(
        (status = 204, description = "Channel binding deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Channel binding not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn delete_binding(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<ChannelBindingId>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = services.channels.get_binding(&principal, id).await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(existing.space_id),
            CORE_PLUGIN_CHANNELS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, existing.space_id, SpaceRole::Editor)
        .await?;

    let _deleted = services.channels.delete_binding(&principal, id).await?;
    let target_id = id.to_string();
    if let Err(err) = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(existing.space_id),
            Some(principal.user_id),
            "channels.binding.delete",
            "channel_binding",
            Some(&target_id),
            json!({ "display_name": existing.display_name }),
            None,
        )
        .await
    {
        tracing::warn!(
            space_id = %existing.space_id,
            binding_id = %id,
            error = format!("{err:#}"),
            "failed to record channels.binding.delete audit entry"
        );
    }

    Ok(StatusCode::NO_CONTENT)
}

/// Lists interactive IM approval cards (`imcard`) in a space.
#[utoipa::path(
    get,
    path = "/api/v1/channels/cards",
    tag = "Channels",
    security(("bearer_auth" = [])),
    params(ListChannelCardsQuery),
    responses(
        (status = 200, description = "IM approval cards in space", body = [ChannelImCardSummary]),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn list_cards(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<ListChannelCardsQuery>,
) -> ApiResult<Json<Vec<ChannelImCardSummary>>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, Some(query.space_id), CORE_PLUGIN_CHANNELS)
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, query.space_id, SpaceRole::Viewer)
        .await?;

    let items = services
        .channels
        .list_cards(&principal, query.space_id, query.binding_id, query.limit)
        .await?;
    Ok(Json(items))
}

/// Issues an interactive IM approval card (`imcard`) with a compact `<= 32B` callback token.
#[utoipa::path(
    post,
    path = "/api/v1/channels/cards",
    tag = "Channels",
    security(("bearer_auth" = [])),
    request_body = SendChannelImCardRequest,
    responses(
        (status = 201, description = "IM approval card issued", body = ChannelImCardSummary),
        (status = 400, description = "Invalid input", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Binding not found or plugin disabled", body = ErrorBody),
        (status = 409, description = "Binding disabled", body = ErrorBody)
    )
)]
pub async fn issue_card(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<SendChannelImCardRequest>,
) -> ApiResult<(StatusCode, Json<ChannelImCardSummary>)> {
    let services = state.require_services()?;
    let binding = services
        .channels
        .get_binding(&principal, req.binding_id)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(binding.space_id),
            CORE_PLUGIN_CHANNELS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, binding.space_id, SpaceRole::Editor)
        .await?;

    let card = services.channels.issue_im_card(&principal, req).await?;
    let target_id = card.id.to_string();
    if let Err(err) = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(binding.space_id),
            Some(principal.user_id),
            "channels.card.issue",
            "channel_im_card",
            Some(&target_id),
            json!({
                "binding_id": card.binding_id,
                "approval_id": card.approval_id,
                "title": card.title,
            }),
            None,
        )
        .await
    {
        tracing::warn!(
            space_id = %binding.space_id,
            card_id = %card.id,
            error = format!("{err:#}"),
            "failed to record channels.card.issue audit entry"
        );
    }

    Ok((StatusCode::CREATED, Json(card)))
}

/// Verifies a signed interactive IM card callback (HMAC-SHA256 + timestamp skew + replay nonce)
/// and resolves the linked kernel L1 HITL approval.
#[utoipa::path(
    post,
    path = "/api/v1/channels/cards/callback",
    tag = "Channels",
    security(("bearer_auth" = [])),
    request_body = ChannelImCardCallbackRequest,
    responses(
        (status = 200, description = "Callback verified and resolved", body = ChannelImCardCallbackResponse),
        (status = 400, description = "Invalid callback payload or token", body = ErrorBody),
        (status = 401, description = "Invalid signature, expired card/timestamp, or replayed nonce", body = ErrorBody),
        (status = 403, description = "Channel binding disabled", body = ErrorBody),
        (status = 404, description = "Card not found or plugin disabled", body = ErrorBody),
        (status = 409, description = "Card already resolved", body = ErrorBody)
    )
)]
pub async fn handle_card_callback(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<ChannelImCardCallbackRequest>,
) -> ApiResult<Json<ChannelImCardCallbackResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHANNELS)
        .await?;

    let actor_external_id = req.actor_external_id.clone();
    let decision_note = req
        .note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            Some(format!(
                "resolved via IM card callback ({actor_external_id})"
            ))
        });

    let resolved = services
        .channels
        .verify_and_resolve_card_callback(principal.org_id, req)
        .await?;

    if resolved.verified
        && let Err(err) = services
            .core
            .approvals
            .decide_approval(
                &principal,
                resolved.approval_id,
                DecideApprovalRequest {
                    decision: resolved.decision,
                    note: decision_note,
                },
            )
            .await
    {
        tracing::warn!(
            approval_id = %resolved.approval_id,
            card_id = %resolved.card.id,
            error = format!("{err:#}"),
            "best-effort L1 approval resolution after verified IM card callback skipped"
        );
    }

    let target_id = resolved.card.id.to_string();
    if let Err(err) = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(resolved.card.space_id),
            Some(principal.user_id),
            "channels.card.callback",
            "channel_im_card",
            Some(&target_id),
            json!({
                "approval_id": resolved.approval_id,
                "decision": resolved.decision,
                "actor_external_id": actor_external_id,
                "verified": resolved.verified,
            }),
            None,
        )
        .await
    {
        tracing::warn!(
            space_id = %resolved.card.space_id,
            card_id = %resolved.card.id,
            error = format!("{err:#}"),
            "failed to record channels.card.callback audit entry"
        );
    }

    Ok(Json(resolved))
}

/// Receives and verifies a standardized vendor-agnostic inbound webhook message from an external
/// IM bridge or webhook plugin (HMAC-SHA256 + `±300s` timestamp skew + nonce replay guard).
#[utoipa::path(
    post,
    path = "/api/v1/channels/webhook/inbound",
    tag = "Channels",
    security(("bearer_auth" = [])),
    request_body = InboundWebhookRequest,
    responses(
        (status = 200, description = "Inbound webhook message verified and accepted", body = InboundWebhookResponse),
        (status = 400, description = "Invalid inbound message payload", body = ErrorBody),
        (status = 401, description = "Invalid signature, expired timestamp, chat mismatch, or replayed nonce", body = ErrorBody),
        (status = 403, description = "Channel binding disabled", body = ErrorBody),
        (status = 404, description = "Channel binding not found or plugin disabled", body = ErrorBody)
    )
)]
pub async fn inbound_webhook(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<InboundWebhookRequest>,
) -> ApiResult<Json<InboundWebhookResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHANNELS)
        .await?;

    let verified = services
        .channels
        .verify_inbound_webhook(principal.org_id, req)
        .await?;

    let target_id = verified.channel_id.to_string();
    if let Err(err) = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(verified.space_id),
            Some(principal.user_id),
            "channels.webhook.inbound",
            "channel_binding",
            Some(&target_id),
            json!({
                "external_message_id": verified.message.external_message_id,
                "external_chat_id": verified.message.external_chat_id,
                "actor_external_id": verified.message.actor_external_id,
                "verified": verified.verified,
            }),
            None,
        )
        .await
    {
        tracing::warn!(
            space_id = %verified.space_id,
            channel_id = %verified.channel_id,
            error = format!("{err:#}"),
            "failed to record channels.webhook.inbound audit entry"
        );
    }

    Ok(Json(verified))
}

/// Verifies a signed external HITL approval callback (`approve` / `reject` / `comment`),
/// bridges terminal actions to the L1 `approvals` service state machine, and records an audit log.
#[utoipa::path(
    post,
    path = "/api/v1/channels/approvals/callback",
    tag = "Channels",
    security(("bearer_auth" = [])),
    request_body = ApprovalCallbackRequest,
    responses(
        (status = 200, description = "Approval callback verified and bridged to L1 approvals", body = ApprovalCallbackResponse),
        (status = 400, description = "Invalid approval callback payload or token", body = ErrorBody),
        (status = 401, description = "Invalid signature, expired card/timestamp, or replayed nonce", body = ErrorBody),
        (status = 403, description = "Channel binding disabled", body = ErrorBody),
        (status = 404, description = "Card not found or plugin disabled", body = ErrorBody),
        (status = 409, description = "Card already resolved", body = ErrorBody)
    )
)]
pub async fn approval_callback(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<ApprovalCallbackRequest>,
) -> ApiResult<Json<ApprovalCallbackResponse>> {
    let services = state.require_services()?;
    services
        .core
        .plugins
        .require_plugin_enabled(principal.org_id, None, CORE_PLUGIN_CHANNELS)
        .await?;

    let outcome = services
        .channels
        .verify_and_resolve_approval_callback(principal.org_id, req)
        .await?;

    let actor_external_id = outcome.action.actor_external_id.clone();
    let decision_note = outcome.action.comment.clone().or_else(|| {
        Some(format!(
            "resolved via external channel callback ({actor_external_id})"
        ))
    });

    let (approval_bridged, approval_status, bridge_error) = match outcome.resolved_decision {
        Some(decision) => match services
            .core
            .approvals
            .decide_approval(
                &principal,
                outcome.action.approval_id,
                DecideApprovalRequest {
                    decision,
                    note: decision_note,
                },
            )
            .await
        {
            Ok(updated) => (true, Some(updated.status), None),
            Err(err) => {
                tracing::warn!(
                    space_id = %outcome.card.space_id,
                    approval_id = %outcome.action.approval_id,
                    card_id = %outcome.card.id,
                    error = format!("{err:#}"),
                    "L1 approval transition after verified channel callback failed"
                );
                (false, None, Some(err.to_string()))
            }
        },
        None => match services
            .core
            .approvals
            .get_approval(&principal, outcome.action.approval_id)
            .await
        {
            Ok(current) => (true, Some(current.status), None),
            Err(err) => {
                tracing::warn!(
                    space_id = %outcome.card.space_id,
                    approval_id = %outcome.action.approval_id,
                    card_id = %outcome.card.id,
                    error = format!("{err:#}"),
                    "L1 approval lookup during channel comment callback failed"
                );
                (false, None, Some(err.to_string()))
            }
        },
    };

    let audit_action = match outcome.action.action {
        ApprovalActionKind::Approve => "channels.approval.approve",
        ApprovalActionKind::Reject => "channels.approval.reject",
        ApprovalActionKind::Comment => "channels.approval.comment",
    };
    let target_id = outcome.action.approval_id.to_string();
    if let Err(err) = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(outcome.card.space_id),
            Some(principal.user_id),
            audit_action,
            "approval",
            Some(&target_id),
            json!({
                "channel_id": outcome.action.channel_id,
                "card_id": outcome.card.id,
                "action": outcome.action.action,
                "actor_external_id": outcome.action.actor_external_id,
                "comment": outcome.action.comment,
                "verified": outcome.verified,
                "approval_bridged": approval_bridged,
                "approval_status": approval_status,
                "bridge_error": bridge_error,
            }),
            None,
        )
        .await
    {
        tracing::warn!(
            space_id = %outcome.card.space_id,
            approval_id = %outcome.action.approval_id,
            error = format!("{err:#}"),
            "failed to record channel approval callback audit entry"
        );
    }

    Ok(Json(ApprovalCallbackResponse {
        card: outcome.card,
        action: outcome.action,
        verified: outcome.verified,
        approval_bridged,
        approval_status,
        bridge_error,
    }))
}

/// Dispatches a signed vendor-agnostic [`OutboundApprovalCard`] for a pending L1 HITL approval.
#[utoipa::path(
    post,
    path = "/api/v1/channels/approvals/dispatch",
    tag = "Channels",
    security(("bearer_auth" = [])),
    request_body = DispatchApprovalNotificationRequest,
    responses(
        (status = 201, description = "Signed outbound approval notification card generated", body = OutboundApprovalCard),
        (status = 400, description = "Invalid dispatch request", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Channel binding, approval, or plugin not found", body = ErrorBody),
        (status = 409, description = "Channel binding disabled or missing signing secret", body = ErrorBody)
    )
)]
pub async fn dispatch_approval_notification(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<DispatchApprovalNotificationRequest>,
) -> ApiResult<(StatusCode, Json<OutboundApprovalCard>)> {
    let services = state.require_services()?;
    let binding = services
        .channels
        .get_binding(&principal, req.channel_id)
        .await?;
    services
        .core
        .plugins
        .require_plugin_enabled(
            principal.org_id,
            Some(binding.space_id),
            CORE_PLUGIN_CHANNELS,
        )
        .await?;
    services
        .core
        .spaces
        .require_space_access(&principal, binding.space_id, SpaceRole::Editor)
        .await?;

    let approval = services
        .core
        .approvals
        .get_approval(&principal, req.approval_id)
        .await?;
    if approval.space_id != binding.space_id {
        return Err(AppError::Forbidden(
            "approval does not belong to the channel binding space".into(),
        )
        .into());
    }

    let card = services
        .channels
        .dispatch_approval_notification(&principal, req, &approval.title, &approval.summary)
        .await?;

    let target_id = card.card_id.to_string();
    if let Err(err) = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(binding.space_id),
            Some(principal.user_id),
            "channels.approval.dispatch",
            "channel_im_card",
            Some(&target_id),
            json!({
                "channel_id": card.channel_id,
                "approval_id": card.approval_id,
                "provider_kind": card.provider_kind,
                "expires_at": card.expires_at,
            }),
            None,
        )
        .await
    {
        tracing::warn!(
            space_id = %binding.space_id,
            card_id = %card.card_id,
            error = format!("{err:#}"),
            "failed to record channels.approval.dispatch audit entry"
        );
    }

    Ok((StatusCode::CREATED, Json(card)))
}
