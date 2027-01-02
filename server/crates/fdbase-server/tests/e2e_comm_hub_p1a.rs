//! End-to-end tests for ADR-0012 P1a (Unified Communication Hub):
//! - Contact identities (`internal | external | agent`), channel bindings, `ai_profile_json`, merge
//! - Native 1v1 direct chat, group chat, `#topic` slug uniqueness, and `PATCH /conversations/{id}`
//! - Flat Threads with `visibility` (`public` vs `internal_only`) isolation & `TrustCeiling`

mod common;

use axum::http::{Method, StatusCode};
use fdbase_proto::dto::approvals::TrustCeiling;
use fdbase_proto::dto::chat::{ConversationSummary, MessageView, UpdateConversationRequest};
use fdbase_proto::dto::comm::{
    AddParticipantRequest, CommChannelBindingView, CommIdentityKind, CommIdentityView,
    CommMessageResponse, CommProtocol, CommSpaceKind, ConversationParticipantView,
    CreateCommIdentityRequest, MarkConversationReadRequest, MergeCommIdentitiesRequest,
    MessageVisibility, ParticipantRole, PostCommMessageRequest, ThreadViewResponse,
    UpdateCommIdentityRequest, UpsertChannelBindingRequest,
};
use serde_json::json;

use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};

#[test]
fn openapi_registers_all_p1a_communication_hub_routes() {
    let spec = fdbase_server::openapi_spec();
    let paths = &spec.paths.paths;
    for expected in [
        "/api/v1/spaces/{space_id}/comm/identities",
        "/api/v1/spaces/{space_id}/comm/identities/{identity_id}",
        "/api/v1/spaces/{space_id}/comm/identities/{identity_id}/merge",
        "/api/v1/spaces/{space_id}/comm/identities/{identity_id}/bindings",
        "/api/v1/spaces/{space_id}/comm/identities/{identity_id}/bindings/{binding_id}",
        "/api/v1/conversations/{id}/participants",
        "/api/v1/conversations/{id}/participants/read",
        "/api/v1/conversations/{id}/participants/{identity_id}",
        "/api/v1/conversations/{id}/threads/{root_message_id}",
    ] {
        assert!(
            paths.contains_key(expected),
            "OpenAPI spec missing ADR-0012 P1a route: {expected}"
        );
    }
}

#[tokio::test]
async fn pg17_comm_hub_identities_direct_group_topic_threads_and_visibility_isolation()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "p1a-comm").await?;
    let tok = Some(tenant.token.as_str());
    let base_id_url = format!("/api/v1/spaces/{}/comm/identities", tenant.space_id);

    // 1. Contact identities + channel bindings + ai_profile_json + merge
    let teammate: CommIdentityView = send_json(
        &app,
        Method::POST,
        &base_id_url,
        tok,
        Some(&CreateCommIdentityRequest {
            kind: CommIdentityKind::Internal,
            display_name: "Bob Teammate".to_string(),
            avatar_url: None,
            bio: Some("Backend Engineer".to_string()),
            user_id: None,
            bot_id: None,
            plugin_id: None,
            ai_profile_json: Some(json!({"style": "concise"})),
            channel_bindings: vec![UpsertChannelBindingRequest {
                protocol: CommProtocol::Native,
                adapter_id: None,
                external_handle: "bob.native".to_string(),
                display_label: Some("Native".to_string()),
                is_primary: Some(true),
                metadata_json: None,
            }],
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(teammate.channel_bindings.len(), 1);

    let ai_contact: CommIdentityView = send_json(
        &app,
        Method::POST,
        &base_id_url,
        tok,
        Some(&CreateCommIdentityRequest {
            kind: CommIdentityKind::Agent,
            display_name: "FDBase Copilot".to_string(),
            avatar_url: None,
            bio: Some("Workspace AI Contact".to_string()),
            user_id: None,
            bot_id: None,
            plugin_id: Some("core.chat".to_string()),
            ai_profile_json: Some(json!({"default_pinned": true})),
            channel_bindings: Vec::new(),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let ext_primary: CommIdentityView = send_json(
        &app,
        Method::POST,
        &base_id_url,
        tok,
        Some(&CreateCommIdentityRequest {
            kind: CommIdentityKind::External,
            display_name: "Carol Client".to_string(),
            avatar_url: None,
            bio: Some("Acme Corp".to_string()),
            user_id: None,
            bot_id: None,
            plugin_id: None,
            ai_profile_json: Some(json!({"tone": "formal"})),
            channel_bindings: vec![UpsertChannelBindingRequest {
                protocol: CommProtocol::Email,
                adapter_id: None,
                external_handle: "Carol@Acme.com".to_string(),
                display_label: Some("Work Email".to_string()),
                is_primary: Some(true),
                metadata_json: None,
            }],
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(
        ext_primary.channel_bindings[0].external_handle,
        "carol@acme.com"
    );

    // Duplicate handle in the same space returns 409 Conflict
    let (dup_status, _) = send_status(
        &app,
        Method::POST,
        &format!("{base_id_url}/{}/bindings", ext_primary.id),
        tok,
        Some(&UpsertChannelBindingRequest {
            protocol: CommProtocol::Email,
            adapter_id: None,
            external_handle: "carol@acme.com".to_string(),
            display_label: None,
            is_primary: None,
            metadata_json: None,
        }),
    )
    .await?;
    assert_eq!(dup_status, StatusCode::CONFLICT);

    // Create duplicate external identity with a plugin channel and merge into ext_primary
    let ext_dup: CommIdentityView = send_json(
        &app,
        Method::POST,
        &base_id_url,
        tok,
        Some(&CreateCommIdentityRequest {
            kind: CommIdentityKind::External,
            display_name: "Carol IM".to_string(),
            avatar_url: Some("https://cdn.example.com/carol.png".to_string()),
            bio: None,
            user_id: None,
            bot_id: None,
            plugin_id: None,
            ai_profile_json: Some(json!({"tone": "casual", "timezone": "UTC+8"})),
            channel_bindings: vec![UpsertChannelBindingRequest {
                protocol: CommProtocol::PluginChannel,
                adapter_id: Some("ext.channel.demo".to_string()),
                external_handle: "carol_im_01".to_string(),
                display_label: Some("IM".to_string()),
                is_primary: Some(false),
                metadata_json: None,
            }],
        }),
        StatusCode::CREATED,
    )
    .await?;

    let merged: CommIdentityView = send_json(
        &app,
        Method::POST,
        &format!("{base_id_url}/{}/merge", ext_primary.id),
        tok,
        Some(&MergeCommIdentitiesRequest {
            source_identity_id: ext_dup.id,
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(merged.channel_bindings.len(), 2);
    assert_eq!(merged.ai_profile_json["tone"], "formal");
    assert_eq!(merged.ai_profile_json["timezone"], "UTC+8");
    assert_eq!(
        merged.avatar_url.as_deref(),
        Some("https://cdn.example.com/carol.png")
    );

    // Update ai_profile_json + add/delete binding
    let updated_id: CommIdentityView = send_json(
        &app,
        Method::PATCH,
        &format!("{base_id_url}/{}", ext_primary.id),
        tok,
        Some(&UpdateCommIdentityRequest {
            ai_profile_json: Some(json!({"tone": "formal", "sla": "4h"})),
            ..UpdateCommIdentityRequest::default()
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(updated_id.ai_profile_json["sla"], "4h");

    let temp_binding: CommChannelBindingView = send_json(
        &app,
        Method::POST,
        &format!("{base_id_url}/{}/bindings", ext_primary.id),
        tok,
        Some(&UpsertChannelBindingRequest {
            protocol: CommProtocol::Email,
            adapter_id: None,
            external_handle: "carol.alt@acme.com".to_string(),
            display_label: Some("Alt".to_string()),
            is_primary: Some(false),
            metadata_json: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let (del_b_status, _) = send_status::<()>(
        &app,
        Method::DELETE,
        &format!(
            "{base_id_url}/{}/bindings/{}",
            ext_primary.id, temp_binding.id
        ),
        tok,
        None,
    )
    .await?;
    assert_eq!(del_b_status, StatusCode::NO_CONTENT);

    // 2. 1v1 Native Chat + Read Watermark + PATCH pinned/muted_folded
    let direct_conv: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        tok,
        Some(&json!({
            "space_id": tenant.space_id,
            "title": "Bob 1v1"
        })),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(direct_conv.space_kind, CommSpaceKind::Direct);
    assert!(!direct_conv.pinned);
    let _: ConversationParticipantView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/participants", direct_conv.id),
        tok,
        Some(&AddParticipantRequest {
            identity_id: teammate.id,
            member_role: Some(ParticipantRole::Member),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let dm_reply: CommMessageResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages", direct_conv.id),
        tok,
        Some(&PostCommMessageRequest {
            content: "Hey Bob, ready for the Q4 sync?".to_string(),
            sender_identity_id: None,
            reply_to_id: None,
            protocol: Some(CommProtocol::Native),
            adapter_id: None,
            visibility: Some(MessageVisibility::Public),
            external_message_id: None,
            metadata_json: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(dm_reply.effective_ceiling, TrustCeiling::Allow);
    assert!(!dm_reply.allow_always_stripped);

    let read_state: ConversationParticipantView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/participants/read", direct_conv.id),
        tok,
        Some(&MarkConversationReadRequest::default()),
        StatusCode::OK,
    )
    .await?;
    assert!(read_state.last_read_at.is_some());

    // 3. Group Chat with Teammate + External Contact + AI Assistant
    let group_conv_raw: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        tok,
        Some(&json!({
            "space_id": tenant.space_id,
            "title": "Acme Deal Room"
        })),
        StatusCode::CREATED,
    )
    .await?;
    let group_conv: ConversationSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/conversations/{}", group_conv_raw.id),
        tok,
        Some(&UpdateConversationRequest {
            space_kind: Some(CommSpaceKind::Group),
            pinned: Some(true),
            ..UpdateConversationRequest::default()
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(group_conv.space_kind, CommSpaceKind::Group);
    assert!(group_conv.pinned);

    for pid in [teammate.id, ext_primary.id] {
        let _: ConversationParticipantView = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/conversations/{}/participants", group_conv.id),
            tok,
            Some(&AddParticipantRequest {
                identity_id: pid,
                member_role: None,
            }),
            StatusCode::CREATED,
        )
        .await?;
    }

    let added_ai: ConversationParticipantView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/participants", group_conv.id),
        tok,
        Some(&AddParticipantRequest {
            identity_id: ai_contact.id,
            member_role: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(added_ai.member_role, ParticipantRole::Agent);
    assert_eq!(added_ai.identity_kind, CommIdentityKind::Agent);

    let participants: Vec<ConversationParticipantView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/participants", group_conv.id),
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(participants.len(), 3); // teammate + external + AI

    // 4. `#Topic` creation, slug normalization, uniqueness conflict, and PATCH extension
    let topic_conv_raw: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        tok,
        Some(&json!({
            "space_id": tenant.space_id,
            "title": "Q4 Launch"
        })),
        StatusCode::CREATED,
    )
    .await?;
    let topic_conv: ConversationSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/conversations/{}", topic_conv_raw.id),
        tok,
        Some(&UpdateConversationRequest {
            space_kind: Some(CommSpaceKind::Topic),
            topic_slug: Some("#Q4-Launch".to_string()),
            ..UpdateConversationRequest::default()
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(topic_conv.space_kind, CommSpaceKind::Topic);
    assert_eq!(topic_conv.topic_slug.as_deref(), Some("q4-launch"));

    let topic_dup_raw: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        tok,
        Some(&json!({
            "space_id": tenant.space_id,
            "title": "Q4 Launch Dup"
        })),
        StatusCode::CREATED,
    )
    .await?;
    let (dup_topic_status, _) = send_status(
        &app,
        Method::PATCH,
        &format!("/api/v1/conversations/{}", topic_dup_raw.id),
        tok,
        Some(&UpdateConversationRequest {
            space_kind: Some(CommSpaceKind::Topic),
            topic_slug: Some("q4-launch".to_string()),
            ..UpdateConversationRequest::default()
        }),
    )
    .await?;
    assert_eq!(dup_topic_status, StatusCode::CONFLICT);

    let patched_topic: ConversationSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/conversations/{}", topic_conv.id),
        tok,
        Some(&UpdateConversationRequest {
            pinned: Some(false),
            muted_folded: Some(true),
            topic_slug: Some("q4-launch-v2".to_string()),
            ..UpdateConversationRequest::default()
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(patched_topic.muted_folded);
    assert_eq!(patched_topic.topic_slug.as_deref(), Some("q4-launch-v2"));

    // Pinned group_conv must sort before non-pinned/folded conversations
    let convs: Vec<ConversationSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations?space_id={}", tenant.space_id),
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(convs[0].id, group_conv.id);

    // 5. External inbound message + Thread `internal_only` isolation & TrustCeiling enforcement
    let ext_root: CommMessageResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages", group_conv.id),
        tok,
        Some(&PostCommMessageRequest {
            content: "Can you offer a 20% discount on annual billing?".to_string(),
            sender_identity_id: Some(ext_primary.id),
            reply_to_id: None,
            protocol: Some(CommProtocol::Email),
            adapter_id: Some("email".to_string()),
            visibility: Some(MessageVisibility::Public),
            external_message_id: Some("email-msg-001".to_string()),
            metadata_json: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(ext_root.effective_ceiling, TrustCeiling::Ask);
    assert!(ext_root.allow_always_stripped);

    // Duplicate external_message_id deduplicated with 409 Conflict
    let (dedup_status, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages", group_conv.id),
        tok,
        Some(&PostCommMessageRequest {
            content: "Duplicate inbound delivery".to_string(),
            sender_identity_id: Some(ext_primary.id),
            reply_to_id: None,
            protocol: Some(CommProtocol::Email),
            adapter_id: Some("email".to_string()),
            visibility: Some(MessageVisibility::Public),
            external_message_id: Some("email-msg-001".to_string()),
            metadata_json: None,
        }),
    )
    .await?;
    assert_eq!(dedup_status, StatusCode::CONFLICT);

    // Internal teammate starts an internal_only discussion Thread on the external message
    let thread_url = format!(
        "/api/v1/conversations/{}/threads/{}",
        group_conv.id, ext_root.message.id
    );
    let internal_reply: CommMessageResponse = send_json(
        &app,
        Method::POST,
        &thread_url,
        tok,
        Some(&PostCommMessageRequest {
            reply_to_id: None,
            content: "@Copilot check margin floor before replying to Carol".to_string(),
            sender_identity_id: Some(teammate.id),
            protocol: Some(CommProtocol::Native),
            adapter_id: None,
            visibility: Some(MessageVisibility::InternalOnly),
            external_message_id: None,
            metadata_json: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(
        internal_reply.message.visibility,
        MessageVisibility::InternalOnly
    );
    assert_eq!(internal_reply.effective_ceiling, TrustCeiling::Ask);
    assert!(internal_reply.allow_always_stripped);

    // Also post a public reply on the same external root
    let public_reply: CommMessageResponse = send_json(
        &app,
        Method::POST,
        &thread_url,
        tok,
        Some(&PostCommMessageRequest {
            reply_to_id: None,
            content: "Thanks Carol, we are reviewing your request.".to_string(),
            sender_identity_id: Some(teammate.id),
            protocol: Some(CommProtocol::Native),
            adapter_id: None,
            visibility: Some(MessageVisibility::Public),
            external_message_id: None,
            metadata_json: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(public_reply.message.visibility, MessageVisibility::Public);

    // External sender attempting internal_only thread post is rejected with 403 Forbidden
    let (ext_internal_status, _) = send_status(
        &app,
        Method::POST,
        &thread_url,
        tok,
        Some(&PostCommMessageRequest {
            reply_to_id: None,
            content: "Trying to inject internal note".to_string(),
            sender_identity_id: Some(ext_primary.id),
            protocol: Some(CommProtocol::Native),
            adapter_id: None,
            visibility: Some(MessageVisibility::InternalOnly),
            external_message_id: None,
            metadata_json: None,
        }),
    )
    .await?;
    assert_eq!(ext_internal_status, StatusCode::FORBIDDEN);

    // Internal viewer sees both replies; external viewer sees ONLY the public reply!
    let internal_thread: ThreadViewResponse =
        send_json::<(), _>(&app, Method::GET, &thread_url, tok, None, StatusCode::OK).await?;
    assert_eq!(internal_thread.reply_count, 2);
    assert_eq!(internal_thread.effective_ceiling, TrustCeiling::Ask);

    let external_thread: ThreadViewResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("{thread_url}?viewer_identity_id={}", ext_primary.id),
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(external_thread.reply_count, 1);
    assert_eq!(external_thread.replies[0].id, public_reply.message.id);

    // Main timeline stays clean (excludes thread replies)
    let main_msgs: Vec<MessageView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/messages", group_conv.id),
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(main_msgs.len(), 1);
    assert_eq!(main_msgs[0].id, ext_root.message.id);

    // Internal-only root cannot receive public replies and is invisible (404) to external viewers
    let internal_root: CommMessageResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{}/messages", group_conv.id),
        tok,
        Some(&PostCommMessageRequest {
            content: "Internal-only deal strategy note".to_string(),
            sender_identity_id: Some(teammate.id),
            reply_to_id: None,
            protocol: Some(CommProtocol::Native),
            adapter_id: None,
            visibility: Some(MessageVisibility::InternalOnly),
            external_message_id: None,
            metadata_json: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    let (leak_status, _) = send_status(
        &app,
        Method::POST,
        &format!(
            "/api/v1/conversations/{}/threads/{}",
            group_conv.id, internal_root.message.id
        ),
        tok,
        Some(&PostCommMessageRequest {
            reply_to_id: None,
            content: "Attempting public reply inside internal thread".to_string(),
            sender_identity_id: Some(teammate.id),
            protocol: Some(CommProtocol::Native),
            adapter_id: None,
            visibility: Some(MessageVisibility::Public),
            external_message_id: None,
            metadata_json: None,
        }),
    )
    .await?;
    assert_eq!(leak_status, StatusCode::FORBIDDEN);

    let (hidden_root_status, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/conversations/{}/threads/{}?viewer_identity_id={}",
            group_conv.id, internal_root.message.id, ext_primary.id
        ),
        tok,
        None,
    )
    .await?;
    assert_eq!(hidden_root_status, StatusCode::NOT_FOUND);

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
