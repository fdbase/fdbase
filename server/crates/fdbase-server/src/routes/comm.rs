//! Unified Communication Hub HTTP routes (ADR-0012 P1a).

use std::sync::Arc;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_mod_chat::ChatEventBridge;
use fdbase_proto::dto::comm::*;
use fdbase_proto::dto::plugins::CORE_PLUGIN_CHAT;
use fdbase_proto::{AppError, ConversationId, ErrorBody, MessageId, Principal, SpaceId, SpaceRole};
use serde::Deserialize;
use utoipa::IntoParams;
use uuid::Uuid;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::chat::require_chat_conv_access;
use crate::state::{AppState, RuntimeServices};

#[path = "comm_fusion.rs"]
mod comm_fusion;
pub use comm_fusion::*;

pub(super) type St = State<AppState>;
pub(super) type Created<T> = ApiResult<(StatusCode, Json<T>)>;

pub(super) fn created<T>(v: T) -> Created<T> {
    Ok((StatusCode::CREATED, Json(v)))
}

#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct ListCommIdentitiesQuery {
    pub kind: Option<CommIdentityKind>,
    pub q: Option<String>,
}

#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct GetThreadQuery {
    pub viewer_identity_id: Option<Uuid>,
    pub limit: Option<i64>,
}

pub(super) async fn space_comm<'a>(
    st: &'a AppState,
    p: &Principal,
    sid: SpaceId,
    role: SpaceRole,
) -> Result<&'a Arc<RuntimeServices>, AppError> {
    let s = st.require_services()?;
    s.core
        .plugins
        .require_plugin_enabled(p.org_id, Some(sid), CORE_PLUGIN_CHAT)
        .await?;
    s.core.spaces.require_space_access(p, sid, role).await?;
    Ok(s)
}

async fn post_msg(
    st: &AppState,
    p: &Principal,
    id: ConversationId,
    root: Option<MessageId>,
    req: PostCommMessageRequest,
) -> Created<CommMessageResponse> {
    let (s, conv) = require_chat_conv_access(st, p, id, SpaceRole::Editor).await?;
    let role = s.core.spaces.effective_space_role(p, conv.space_id).await?;
    let bridge: Arc<dyn ChatEventBridge> = s.chat_bridge.clone();
    created(
        s.chat
            .post_comm_message(p, id, root, role, req, Some(bridge))
            .await?,
    )
}

#[utoipa::path(get, path = "/api/v1/spaces/{space_id}/comm/identities", tag = "Communication", security(("bearer_auth" = [])), params(("space_id" = SpaceId, Path, description = "Space ID"), ListCommIdentitiesQuery), responses((status = 200, body = [CommIdentityView]), (status = 403, body = ErrorBody)))]
pub async fn list_comm_identities(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path(sid): Path<SpaceId>,
    Query(q): Query<ListCommIdentitiesQuery>,
) -> ApiResult<Json<Vec<CommIdentityView>>> {
    let s = space_comm(&st, &p, sid, SpaceRole::Viewer).await?;
    Ok(Json(
        s.chat
            .list_comm_identities(&p, sid, q.kind, q.q.as_deref())
            .await?,
    ))
}

#[utoipa::path(post, path = "/api/v1/spaces/{space_id}/comm/identities", tag = "Communication", security(("bearer_auth" = [])), params(("space_id" = SpaceId, Path, description = "Space ID")), request_body = CreateCommIdentityRequest, responses((status = 201, body = CommIdentityView), (status = 409, body = ErrorBody)))]
pub async fn create_comm_identity(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path(sid): Path<SpaceId>,
    Json(req): Json<CreateCommIdentityRequest>,
) -> Created<CommIdentityView> {
    let s = space_comm(&st, &p, sid, SpaceRole::Editor).await?;
    created(s.chat.create_comm_identity(&p, sid, req).await?)
}

#[utoipa::path(patch, path = "/api/v1/spaces/{space_id}/comm/identities/{identity_id}", tag = "Communication", security(("bearer_auth" = [])), params(("space_id" = SpaceId, Path, description = "Space ID"), ("identity_id" = Uuid, Path, description = "Identity ID")), request_body = UpdateCommIdentityRequest, responses((status = 200, body = CommIdentityView), (status = 404, body = ErrorBody)))]
pub async fn update_comm_identity(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path((sid, id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<UpdateCommIdentityRequest>,
) -> ApiResult<Json<CommIdentityView>> {
    let s = space_comm(&st, &p, sid, SpaceRole::Editor).await?;
    Ok(Json(s.chat.update_comm_identity(&p, sid, id, req).await?))
}

#[utoipa::path(post, path = "/api/v1/spaces/{space_id}/comm/identities/{identity_id}/merge", tag = "Communication", security(("bearer_auth" = [])), params(("space_id" = SpaceId, Path, description = "Space ID"), ("identity_id" = Uuid, Path, description = "Target Identity ID")), request_body = MergeCommIdentitiesRequest, responses((status = 200, body = CommIdentityView), (status = 400, body = ErrorBody)))]
pub async fn merge_comm_identities(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path((sid, id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<MergeCommIdentitiesRequest>,
) -> ApiResult<Json<CommIdentityView>> {
    let s = space_comm(&st, &p, sid, SpaceRole::Editor).await?;
    let m = s
        .chat
        .merge_comm_identities(&p, sid, id, req.source_identity_id)
        .await?;
    Ok(Json(m))
}

#[utoipa::path(post, path = "/api/v1/spaces/{space_id}/comm/identities/{identity_id}/bindings", tag = "Communication", security(("bearer_auth" = [])), params(("space_id" = SpaceId, Path, description = "Space ID"), ("identity_id" = Uuid, Path, description = "Identity ID")), request_body = UpsertChannelBindingRequest, responses((status = 201, body = CommChannelBindingView), (status = 409, body = ErrorBody)))]
pub async fn add_channel_binding(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path((sid, id)): Path<(SpaceId, Uuid)>,
    Json(req): Json<UpsertChannelBindingRequest>,
) -> Created<CommChannelBindingView> {
    let s = space_comm(&st, &p, sid, SpaceRole::Editor).await?;
    created(s.chat.add_channel_binding(&p, sid, id, req).await?)
}

#[utoipa::path(delete, path = "/api/v1/spaces/{space_id}/comm/identities/{identity_id}/bindings/{binding_id}", tag = "Communication", security(("bearer_auth" = [])), params(("space_id" = SpaceId, Path, description = "Space ID"), ("identity_id" = Uuid, Path, description = "Identity ID"), ("binding_id" = Uuid, Path, description = "Binding ID")), responses((status = 204), (status = 404, body = ErrorBody)))]
pub async fn delete_channel_binding(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path((sid, id, bid)): Path<(SpaceId, Uuid, Uuid)>,
) -> ApiResult<StatusCode> {
    let s = space_comm(&st, &p, sid, SpaceRole::Editor).await?;
    s.chat.delete_channel_binding(&p, sid, id, bid).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/conversations/{id}/participants", tag = "Communication", security(("bearer_auth" = [])), params(("id" = ConversationId, Path, description = "Conversation ID")), responses((status = 200, body = [ConversationParticipantView]), (status = 404, body = ErrorBody)))]
pub async fn list_participants(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path(id): Path<ConversationId>,
) -> ApiResult<Json<Vec<ConversationParticipantView>>> {
    let (s, _) = require_chat_conv_access(&st, &p, id, SpaceRole::Viewer).await?;
    Ok(Json(s.chat.list_participants(&p, id).await?))
}

#[utoipa::path(post, path = "/api/v1/conversations/{id}/participants", tag = "Communication", security(("bearer_auth" = [])), params(("id" = ConversationId, Path, description = "Conversation ID")), request_body = AddParticipantRequest, responses((status = 201, body = ConversationParticipantView), (status = 404, body = ErrorBody)))]
pub async fn add_participant(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path(id): Path<ConversationId>,
    Json(req): Json<AddParticipantRequest>,
) -> Created<ConversationParticipantView> {
    let (s, _) = require_chat_conv_access(&st, &p, id, SpaceRole::Editor).await?;
    created(s.chat.add_participant(&p, id, req).await?)
}

#[utoipa::path(delete, path = "/api/v1/conversations/{id}/participants/{identity_id}", tag = "Communication", security(("bearer_auth" = [])), params(("id" = ConversationId, Path, description = "Conversation ID"), ("identity_id" = Uuid, Path, description = "Identity ID")), responses((status = 204), (status = 404, body = ErrorBody)))]
pub async fn remove_participant(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path((id, iid)): Path<(ConversationId, Uuid)>,
) -> ApiResult<StatusCode> {
    let (s, _) = require_chat_conv_access(&st, &p, id, SpaceRole::Editor).await?;
    s.chat.remove_participant(&p, id, iid).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post, path = "/api/v1/conversations/{id}/participants/read", tag = "Communication", security(("bearer_auth" = [])), params(("id" = ConversationId, Path, description = "Conversation ID")), request_body = MarkConversationReadRequest, responses((status = 200, body = ConversationParticipantView), (status = 404, body = ErrorBody)))]
pub async fn mark_conversation_read(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path(id): Path<ConversationId>,
    Json(req): Json<MarkConversationReadRequest>,
) -> ApiResult<Json<ConversationParticipantView>> {
    let (s, _) = require_chat_conv_access(&st, &p, id, SpaceRole::Viewer).await?;
    Ok(Json(s.chat.mark_conversation_read(&p, id, req).await?))
}

#[utoipa::path(post, path = "/api/v1/conversations/{id}/messages", tag = "Communication", security(("bearer_auth" = [])), params(("id" = ConversationId, Path, description = "Conversation ID")), request_body = PostCommMessageRequest, responses((status = 201, body = CommMessageResponse), (status = 403, body = ErrorBody), (status = 409, body = ErrorBody)))]
pub async fn post_native_message(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path(id): Path<ConversationId>,
    Json(req): Json<PostCommMessageRequest>,
) -> Created<CommMessageResponse> {
    post_msg(&st, &p, id, None, req).await
}

#[utoipa::path(get, path = "/api/v1/conversations/{id}/threads/{root_message_id}", tag = "Communication", security(("bearer_auth" = [])), params(("id" = ConversationId, Path, description = "Conversation ID"), ("root_message_id" = MessageId, Path, description = "Root Message ID"), GetThreadQuery), responses((status = 200, body = ThreadViewResponse), (status = 404, body = ErrorBody)))]
pub async fn get_thread(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path((id, root)): Path<(ConversationId, MessageId)>,
    Query(q): Query<GetThreadQuery>,
) -> ApiResult<Json<ThreadViewResponse>> {
    let (s, conv) = require_chat_conv_access(&st, &p, id, SpaceRole::Viewer).await?;
    let role = s
        .core
        .spaces
        .effective_space_role(&p, conv.space_id)
        .await?;
    let lim = q.limit.unwrap_or(100);
    let view = s
        .chat
        .get_thread(&p, id, root, role, q.viewer_identity_id, lim)
        .await?;
    Ok(Json(view))
}

#[utoipa::path(post, path = "/api/v1/conversations/{id}/threads/{root_message_id}", tag = "Communication", security(("bearer_auth" = [])), params(("id" = ConversationId, Path, description = "Conversation ID"), ("root_message_id" = MessageId, Path, description = "Root Message ID")), request_body = PostCommMessageRequest, responses((status = 201, body = CommMessageResponse), (status = 403, body = ErrorBody), (status = 409, body = ErrorBody)))]
pub async fn post_thread_message(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path((id, root)): Path<(ConversationId, MessageId)>,
    Json(req): Json<PostCommMessageRequest>,
) -> Created<CommMessageResponse> {
    post_msg(&st, &p, id, Some(root), req).await
}

pub fn router() -> axum::Router<AppState> {
    use axum::routing::{delete as del, get, patch, post};
    macro_rules! r { ($r:expr, $($p:literal => $h:expr),+ $(,)?) => { $r$(.route($p, $h))+ }; }
    r!(
        axum::Router::new(),
        "/api/v1/spaces/{space_id}/comm/identities" => get(list_comm_identities).post(create_comm_identity),
        "/api/v1/spaces/{space_id}/comm/identities/sync-agents" => post(sync_agent_identities),
        "/api/v1/spaces/{space_id}/comm/identities/{identity_id}" => patch(update_comm_identity),
        "/api/v1/spaces/{space_id}/comm/identities/{identity_id}/merge" => post(merge_comm_identities),
        "/api/v1/spaces/{space_id}/comm/identities/{identity_id}/bindings" => post(add_channel_binding),
        "/api/v1/spaces/{space_id}/comm/identities/{identity_id}/bindings/{binding_id}" => del(delete_channel_binding),
        "/api/v1/spaces/{space_id}/comm/ingest/email" => post(ingest_email),
        "/api/v1/spaces/{space_id}/comm/ingest/channel" => post(ingest_channel),
        "/api/v1/conversations/{id}/participants" => get(list_participants).post(add_participant),
        "/api/v1/conversations/{id}/participants/read" => post(mark_conversation_read),
        "/api/v1/conversations/{id}/participants/{identity_id}" => del(remove_participant),
        "/api/v1/conversations/{id}/messages/{message_id}/forward" => post(forward_message),
        "/api/v1/conversations/{id}/threads/{root_message_id}" => get(get_thread).post(post_thread_message),
        "/api/v1/conversations/{id}/threads/{root_message_id}/ai-draft" => post(draft_thread_reply),
    )
}
