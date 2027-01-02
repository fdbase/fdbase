//! ADR-0012 Wave 2 P2/P3 HTTP routes: email & external channel ingest, agent sync, forward,
//! and `internal_only` Thread AI drafting.

use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use fdbase_ext::PluginCapabilitySlot;
use fdbase_mod_chat::{
    AgentProjectionSpec, ChatEventBridge, ChatHistoryMessage, ChatLlmBridge,
    build_heuristic_thread_draft, format_contact_profiles_warm_patch, validate_message_content,
};
use fdbase_proto::dto::comm::*;
use fdbase_proto::dto::plugins::{CORE_PLUGIN_BOTS, CORE_PLUGIN_CHAT};
use fdbase_proto::{
    AppError, ConversationId, ErrorBody, MessageId, MessageRole, SpaceId, SpaceRole,
};
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::routes::chat::require_chat_conv_access;
use crate::routes::comm::{Created, St, created, space_comm};
use crate::state::AppState;

const AI_DRAFT_TIMEOUT: Duration = Duration::from_secs(45);

async fn comm_ctx<'a>(
    st: &'a AppState,
    p: &fdbase_proto::Principal,
    sid: SpaceId,
) -> Result<
    (
        &'a Arc<crate::state::RuntimeServices>,
        SpaceRole,
        Arc<dyn ChatEventBridge>,
    ),
    AppError,
> {
    let s = space_comm(st, p, sid, SpaceRole::Editor).await?;
    let role = s.core.spaces.effective_space_role(p, sid).await?;
    Ok((s, role, s.chat_bridge.clone()))
}

#[utoipa::path(post, path = "/api/v1/spaces/{space_id}/comm/ingest/email", tag = "Communication", security(("bearer_auth" = [])), params(("space_id" = SpaceId, Path, description = "Space ID")), request_body = IngestEmailRequest, responses((status = 200, body = CommIngestResponse), (status = 400, body = ErrorBody), (status = 403, body = ErrorBody)))]
pub async fn ingest_email(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path(sid): Path<SpaceId>,
    Json(req): Json<IngestEmailRequest>,
) -> ApiResult<Json<CommIngestResponse>> {
    let (s, role, b) = comm_ctx(&st, &p, sid).await?;
    Ok(Json(
        s.chat.ingest_email(&p, sid, role, req, Some(b)).await?,
    ))
}

#[utoipa::path(post, path = "/api/v1/spaces/{space_id}/comm/ingest/channel", tag = "Communication", security(("bearer_auth" = [])), params(("space_id" = SpaceId, Path, description = "Space ID")), request_body = IngestChannelMessageRequest, responses((status = 200, body = CommIngestResponse), (status = 400, body = ErrorBody), (status = 403, body = ErrorBody)))]
pub async fn ingest_channel(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path(sid): Path<SpaceId>,
    Json(req): Json<IngestChannelMessageRequest>,
) -> ApiResult<Json<CommIngestResponse>> {
    let (s, role, b) = comm_ctx(&st, &p, sid).await?;
    Ok(Json(
        s.chat
            .ingest_channel_message(&p, sid, role, req, Some(b))
            .await?,
    ))
}

#[utoipa::path(post, path = "/api/v1/spaces/{space_id}/comm/identities/sync-agents", tag = "Communication", security(("bearer_auth" = [])), params(("space_id" = SpaceId, Path, description = "Space ID")), responses((status = 200, body = SyncAgentIdentitiesResponse), (status = 403, body = ErrorBody)))]
pub async fn sync_agent_identities(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path(sid): Path<SpaceId>,
) -> ApiResult<Json<SyncAgentIdentitiesResponse>> {
    let s = space_comm(&st, &p, sid, SpaceRole::Editor).await?;
    let mk = |display_name, bio, bot_id, pid: String, ai_profile_patch| AgentProjectionSpec {
        display_name,
        bio,
        avatar_url: None,
        bot_id,
        plugin_id: Some(pid),
        ai_profile_patch,
    };
    let mut specs = vec![mk(
        "FDBase Copilot".into(),
        "Workspace AI Assistant".into(),
        None,
        CORE_PLUGIN_CHAT.into(),
        json!({"agent_source": "default_copilot", "active": true, "archived": false, "default_pinned": true}),
    )];
    if s.core
        .plugins
        .is_plugin_enabled(p.org_id, Some(sid), CORE_PLUGIN_BOTS)
        .await?
    {
        for b in s
            .bots
            .list_bots(&p, sid, false)
            .await?
            .into_iter()
            .filter(|b| b.enabled)
        {
            specs.push(mk(b.name, b.description, Some(b.id), CORE_PLUGIN_BOTS.into(), json!({"agent_source": "bot", "bot_slug": b.slug, "active": true, "archived": false})));
        }
    }
    let pick_lang = |map: &std::collections::HashMap<String, String>| {
        map.get("en").or_else(|| map.values().next()).cloned()
    };
    for (info, m) in s.wire.list_plugins_with_manifests().await {
        let is_agent = info.healthy
            && m.as_ref().map_or_else(
                || {
                    info.capabilities
                        .iter()
                        .any(|c| c.eq_ignore_ascii_case("agent"))
                },
                |x| x.capability_slots.contains(&PluginCapabilitySlot::Agent),
            );
        if !is_agent {
            continue;
        }
        let name = m
            .as_ref()
            .and_then(|x| pick_lang(&x.name))
            .unwrap_or_else(|| info.plugin_id.clone());
        let bio = m
            .as_ref()
            .and_then(|x| x.description.as_ref())
            .and_then(pick_lang)
            .unwrap_or_else(|| format!("Plugin Agent ({})", info.version));
        specs.push(mk(
            name,
            bio,
            None,
            info.plugin_id,
            json!({"agent_source": "plugin", "active": true, "archived": false}),
        ));
    }
    Ok(Json(s.chat.sync_agent_identities(&p, sid, specs).await?))
}

#[utoipa::path(post, path = "/api/v1/conversations/{id}/messages/{message_id}/forward", tag = "Communication", security(("bearer_auth" = [])), params(("id" = ConversationId, Path, description = "Source Conversation ID"), ("message_id" = MessageId, Path, description = "Source Message ID")), request_body = ForwardMessageRequest, responses((status = 201, body = ForwardMessageResponse), (status = 400, body = ErrorBody), (status = 403, body = ErrorBody), (status = 404, body = ErrorBody)))]
pub async fn forward_message(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path((src_cid, mid)): Path<(ConversationId, MessageId)>,
    Json(req): Json<ForwardMessageRequest>,
) -> Created<ForwardMessageResponse> {
    let (s, src_conv) = require_chat_conv_access(&st, &p, src_cid, SpaceRole::Viewer).await?;
    let tsid = match req.target_conversation_id {
        Some(tcid) => {
            require_chat_conv_access(&st, &p, tcid, SpaceRole::Editor)
                .await?
                .1
                .space_id
        }
        None => {
            s.core
                .spaces
                .require_space_access(&p, src_conv.space_id, SpaceRole::Editor)
                .await?;
            src_conv.space_id
        }
    };
    let role = s.core.spaces.effective_space_role(&p, tsid).await?;
    let b: Arc<dyn ChatEventBridge> = s.chat_bridge.clone();
    created(
        s.chat
            .forward_message(&p, src_cid, mid, role, req, Some(b))
            .await?,
    )
}

#[utoipa::path(post, path = "/api/v1/conversations/{id}/threads/{root_message_id}/ai-draft", tag = "Communication", security(("bearer_auth" = [])), params(("id" = ConversationId, Path, description = "Conversation ID"), ("root_message_id" = MessageId, Path, description = "Thread Root Message ID")), request_body = DraftThreadReplyRequest, responses((status = 201, body = DraftThreadReplyResponse), (status = 400, body = ErrorBody), (status = 403, body = ErrorBody), (status = 404, body = ErrorBody)))]
pub async fn draft_thread_reply(
    State(st): St,
    AuthPrincipal(p): AuthPrincipal,
    Path((cid, root_id)): Path<(ConversationId, MessageId)>,
    Json(req): Json<DraftThreadReplyRequest>,
) -> Created<DraftThreadReplyResponse> {
    validate_message_content(&req.instruction)?;
    let (s, conv) = require_chat_conv_access(&st, &p, cid, SpaceRole::Editor).await?;
    let role = s
        .core
        .spaces
        .effective_space_role(&p, conv.space_id)
        .await?;
    let thread = s.chat.get_thread(&p, cid, root_id, role, None, 50).await?;
    let agent = s
        .chat
        .resolve_draft_agent_identity(&p, conv.space_id, cid, req.agent_identity_id)
        .await?;
    let profiles = s
        .chat
        .load_conversation_contact_profiles(p.org_id, cid)
        .await?;
    let has_profiles = format_contact_profiles_warm_patch(&profiles).is_some();
    let citations = if req.referenced_doc_ids.is_empty() {
        Vec::new()
    } else {
        s.kb.resolve_citations_with_context(&p, conv.space_id, &req.referenced_doc_ids)
            .await?
    };
    let mut turns = Vec::new();
    if !citations.is_empty() {
        let kb: String = citations
            .iter()
            .map(|r| format!("### {}\n{}\n\n", r.citation.title, r.prompt_content))
            .collect();
        turns.push(ChatHistoryMessage {
            role: MessageRole::System,
            content: format!("[Referenced Knowledge Base Documents]\n{kb}"),
        });
    }
    let replies: String = thread
        .replies
        .iter()
        .take(20)
        .map(|r| format!("- {}: {}\n", r.author_name, r.content))
        .collect();
    let prompt = format!(
        "Draft an internal reply proposal for team review ONLY (do NOT claim it was sent externally).\n\nSource ({}, {}):\n{}\n{}\nDrafting instruction: {}",
        thread.root_message.protocol.as_str(),
        thread.root_message.author_name,
        thread.root_message.content,
        replies,
        req.instruction.trim()
    );
    turns.push(ChatHistoryMessage {
        role: MessageRole::User,
        content: prompt,
    });

    let (dtx, mut drx) = tokio::sync::mpsc::channel::<String>(64);
    let drain = tokio::spawn(async move {
        let mut acc = String::new();
        while let Some(c) = drx.recv().await {
            acc.push_str(&c);
        }
        acc
    });
    let llm_fut = s.chat_bridge.stream_reply(
        &p,
        conv.space_id,
        cid,
        req.provider_id.or(conv.provider_id),
        req.model_override
            .as_deref()
            .or(conv.model_override.as_deref()),
        turns,
        CancellationToken::new(),
        dtx,
    );
    let llm_res = tokio::time::timeout(AI_DRAFT_TIMEOUT, llm_fut).await;
    let streamed = drain.await.unwrap_or_default();
    let (draft_text, mode) = match llm_res {
        Ok(Ok(_)) if !streamed.trim().is_empty() => (streamed.trim().to_string(), "llm"),
        res => {
            if let Ok(Err(err)) = res
                && !matches!(err, AppError::NotFound(_) | AppError::Config(_))
            {
                tracing::warn!(%cid, %root_id, error = format!("{err:#}"), "LLM draft failed; fallback");
            }
            (
                build_heuristic_thread_draft(&thread.root_message, &req.instruction, &profiles),
                "heuristic",
            )
        }
    };
    let cite_dtos: Vec<_> = citations.into_iter().map(|c| c.citation).collect();
    let meta = json!({"instruction": req.instruction.trim(), "contact_profiles_injected": has_profiles, "citations": cite_dtos});
    let resp = s
        .chat
        .persist_internal_thread_ai_draft(
            &p,
            cid,
            root_id,
            role,
            agent.as_ref(),
            &draft_text,
            mode,
            meta,
        )
        .await?;
    Ok((StatusCode::CREATED, Json(resp)))
}
