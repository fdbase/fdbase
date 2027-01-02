//! End-to-end regression tests for ADR-0012 Wave 2 P2/P3 Backend Fusion:
//! - RFC 5322 email ingest cleaning (quote chain + signature stripping, CC -> group routing,
//!   In-Reply-To/References threading, contact matching/auto-creation, idempotent dedup,
//!   and `TrustCeiling::Ask` enforcement)
//! - Vendor-neutral `ChannelAdapter` narrow-waist ingest (`/comm/ingest/channel`)
//! - `internal_only` Thread AI drafting (contact `ai_profile_json` `<warm_patch>` without
//!   mutating frozen `<system>`, KB citations, invisible to external viewers, `TrustCeiling::Ask`)
//! - Provenance-preserving message forwarding to AI contacts with trust ceiling propagation
//! - L1 Agent identity sync (`kind='agent'`) and silent deactivation preserving history

mod common;

use axum::http::{Method, StatusCode};
use fdbase_core::prompt::PromptNonce;
use fdbase_mod_chat::{
    ContactAiProfileContext, LlmTurnMessage, format_contact_profiles_warm_patch,
};
use fdbase_proto::dto::approvals::TrustCeiling;
use fdbase_proto::dto::bots::{BotSummary, CreateBotRequest, UpdateBotRequest};
use fdbase_proto::dto::chat::{ConversationSummary, MessageView};
use fdbase_proto::dto::comm::{
    CommIdentityKind, CommIdentityView, CommIngestResponse, CommMessageResponse, CommProtocol,
    CommSpaceKind, CreateCommIdentityRequest, DraftThreadReplyRequest, DraftThreadReplyResponse,
    ForwardMessageRequest, ForwardMessageResponse, InboundParticipantDto,
    IngestChannelMessageRequest, IngestEmailRequest, MessageVisibility, PostCommMessageRequest,
    SyncAgentIdentitiesResponse, ThreadViewResponse, UpsertChannelBindingRequest,
};
use fdbase_proto::dto::gateway::{CreateProviderRequest, ProviderSummary};
use fdbase_proto::dto::kb::{CreateDocumentRequest, DocumentDetail};
use fdbase_proto::{MessageRole, ProviderKind, SpaceId};
use fdbase_server::chat_bridge::assemble_gateway_turn_messages;
use serde_json::json;

use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};

#[test]
fn openapi_registers_all_p2_p3_comm_fusion_routes() {
    let spec = fdbase_server::openapi_spec();
    let paths = &spec.paths.paths;
    for expected in [
        "/api/v1/spaces/{space_id}/comm/ingest/email",
        "/api/v1/spaces/{space_id}/comm/ingest/channel",
        "/api/v1/spaces/{space_id}/comm/identities/sync-agents",
        "/api/v1/conversations/{id}/messages/{message_id}/forward",
        "/api/v1/conversations/{id}/threads/{root_message_id}/ai-draft",
    ] {
        assert!(
            paths.contains_key(expected),
            "OpenAPI spec missing ADR-0012 P2/P3 fusion route: {expected}"
        );
    }
}

#[test]
fn contact_ai_profile_warm_patch_keeps_frozen_system_prefix_byte_identical() {
    let nonce = PromptNonce::generate();
    let space_id = SpaceId::new();
    let opening = "<memory_opening>Core workspace facts</memory_opening>";
    let base_turns = vec![LlmTurnMessage::text(
        MessageRole::User,
        "Please draft a reply to Carol.",
    )];

    let without_contact = assemble_gateway_turn_messages(
        &nonce,
        space_id,
        None,
        Some(opening),
        None,
        base_turns.clone(),
    );

    let contact_patch = format_contact_profiles_warm_patch(&[ContactAiProfileContext {
        identity_id: uuid::Uuid::new_v4(),
        display_name: "Carol Client".to_string(),
        kind: CommIdentityKind::External,
        bio: "Enterprise Account VP".to_string(),
        ai_profile_json: json!({"tone": "formal", "sla": "4h", "language": "zh-CN"}),
    }]);
    assert!(contact_patch.is_some());

    let with_contact = assemble_gateway_turn_messages(
        &nonce,
        space_id,
        None,
        Some(opening),
        contact_patch.as_deref(),
        base_turns,
    );

    // ADR-0006: leading `<system>` prompt MUST stay 100% byte-identical for Prompt Prefix Cache!
    assert_eq!(without_contact[0].role, "system");
    assert_eq!(with_contact[0].role, "system");
    assert_eq!(without_contact[0].content, with_contact[0].content);
    assert!(!with_contact[0].content.contains("Carol Client"));
    assert!(!with_contact[0].content.contains("contact_profiles"));

    // Dynamic contact `ai_profile_json` is injected inside `<context_data>` via `<warm_patch>`.
    assert!(
        contact_patch
            .as_deref()
            .is_some_and(|p| p.contains("<warm_patch kind=\"contact_profiles\">"))
    );
    assert!(with_contact.len() >= 3);
    let context_msg = &with_contact[1];
    assert_eq!(context_msg.role, "user");
    assert!(context_msg.content.contains(&format!(
        "<memory nonce=\"{}\" kind=\"warm_patch\">",
        nonce.as_str()
    )));
    assert!(context_msg.content.contains("contact_profiles"));
    assert!(context_msg.content.contains("Carol Client"));
    assert!(context_msg.content.contains("tone=formal"));
    assert!(context_msg.content.contains("sla=4h"));
}

#[tokio::test]
async fn pg17_comm_fusion_email_ingest_dedup_internal_ai_draft_forward_and_agent_sync()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "p3-fusion").await?;
    let tok = Some(tenant.token.as_str());
    let space_id = tenant.space_id;
    let id_url = format!("/api/v1/spaces/{space_id}/comm/identities");
    let email_ingest_url = format!("/api/v1/spaces/{space_id}/comm/ingest/email");
    let channel_ingest_url = format!("/api/v1/spaces/{space_id}/comm/ingest/channel");
    let sync_agents_url = format!("/api/v1/spaces/{space_id}/comm/identities/sync-agents");

    // Seed a pre-existing external contact with `ai_profile_json` to verify matching + AI context.
    let carol: CommIdentityView = send_json(
        &app,
        Method::POST,
        &id_url,
        tok,
        Some(&CreateCommIdentityRequest {
            kind: CommIdentityKind::External,
            display_name: "Carol Client".to_string(),
            avatar_url: None,
            bio: Some("Enterprise Procurement VP".to_string()),
            user_id: None,
            bot_id: None,
            plugin_id: None,
            ai_profile_json: Some(json!({"tone": "formal", "sla": "4h", "language": "zh-CN"})),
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

    // 1. Ingest Round 1 RFC 5322 email (with signature, disclaimer, and CC -> Group conversation).
    // Deliberately request `source_ceiling: Allow` to verify strict clamping to `TrustCeiling::Ask`.
    let raw_mail_1 = concat!(
        "From: Carol Client <carol@acme.com>\r\n",
        "To: Sales Team <sales@fdbase.local>\r\n",
        "Cc: Dave Legal <dave@acme.com>\r\n",
        "Subject: Q4 Enterprise Contract Renewal\r\n",
        "Message-ID: <contract-r1@acme.com>\r\n",
        "Date: Fri, 02 Jan 2027 09:00:00 +0000\r\n",
        "Content-Type: text/plain; charset=utf-8\r\n",
        "\r\n",
        "Hi team, please confirm our 4-hour SLA commitment for Q4 renewal.\r\n",
        "\r\n",
        "-- \r\n",
        "Carol Client | VP Procurement\r\n",
        "Confidentiality Notice: This email and any attachments are confidential.\r\n"
    );
    let ingest_1: CommIngestResponse = send_json(
        &app,
        Method::POST,
        &email_ingest_url,
        tok,
        Some(&IngestEmailRequest {
            raw_email: raw_mail_1.to_string(),
            adapter_id: None,
            conversation_id: None,
            source_ceiling: Some(TrustCeiling::Allow),
        }),
        StatusCode::OK,
    )
    .await?;

    assert!(!ingest_1.deduplicated);
    assert_eq!(ingest_1.effective_ceiling, TrustCeiling::Ask);
    assert!(ingest_1.allow_always_stripped);
    assert_eq!(ingest_1.sender_identity.id, carol.id);
    assert_eq!(ingest_1.conversation.space_kind, CommSpaceKind::Group);
    assert!(ingest_1.participant_identities.len() >= 3);
    assert_eq!(ingest_1.message.protocol, CommProtocol::Email);
    assert_eq!(ingest_1.message.visibility, MessageVisibility::Public);
    assert_eq!(
        ingest_1.message.external_message_id.as_deref(),
        Some("<contract-r1@acme.com>")
    );
    assert!(ingest_1.message.content.contains("4-hour SLA commitment"));
    assert!(!ingest_1.message.content.contains("Confidentiality Notice"));
    assert_eq!(ingest_1.message.metadata_json["stripped_signature"], true);
    assert_eq!(ingest_1.message.metadata_json["held_ceiling"], "ask");

    // 2. Ingest Round 2 reply email with `In-Reply-To`/`References` + quoted history + mobile sig.
    let raw_mail_2 = concat!(
        "From: Dave Legal <dave@acme.com>\r\n",
        "To: Carol Client <carol@acme.com>, Sales Team <sales@fdbase.local>\r\n",
        "Subject: Re: Q4 Enterprise Contract Renewal\r\n",
        "Message-ID: <contract-r2@acme.com>\r\n",
        "In-Reply-To: <contract-r1@acme.com>\r\n",
        "References: <contract-r1@acme.com>\r\n",
        "Date: Fri, 02 Jan 2027 09:30:00 +0000\r\n",
        "Content-Type: text/plain; charset=utf-8\r\n",
        "\r\n",
        "Legal also needs the updated security addendum attached.\r\n",
        "\r\n",
        "Sent from my iPhone\r\n",
        "\r\n",
        "On Fri, Jan 2, 2027 at 9:00 AM Carol Client wrote:\r\n",
        "> Hi team, please confirm our 4-hour SLA commitment for Q4 renewal.\r\n"
    );
    let ingest_2: CommIngestResponse = send_json(
        &app,
        Method::POST,
        &email_ingest_url,
        tok,
        Some(&IngestEmailRequest {
            raw_email: raw_mail_2.to_string(),
            adapter_id: None,
            conversation_id: None,
            source_ceiling: None,
        }),
        StatusCode::OK,
    )
    .await?;

    assert!(!ingest_2.deduplicated);
    assert_eq!(ingest_2.conversation.id, ingest_1.conversation.id);
    assert!(ingest_2.message.content.contains("security addendum"));
    assert!(!ingest_2.message.content.contains("Sent from my iPhone"));
    assert!(!ingest_2.message.content.contains("Carol Client wrote"));
    assert_eq!(ingest_2.message.metadata_json["stripped_quote_chain"], true);
    assert_eq!(ingest_2.message.metadata_json["stripped_signature"], true);

    // 3. Idempotent replay of Round 2 returns exact same message with `deduplicated = true`.
    let replay_2: CommIngestResponse = send_json(
        &app,
        Method::POST,
        &email_ingest_url,
        tok,
        Some(&IngestEmailRequest {
            raw_email: raw_mail_2.to_string(),
            adapter_id: None,
            conversation_id: None,
            source_ceiling: None,
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(replay_2.deduplicated);
    assert_eq!(replay_2.message.id, ingest_2.message.id);
    assert_eq!(replay_2.conversation.id, ingest_1.conversation.id);

    let conv_msgs: Vec<MessageView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/conversations/{}/messages",
            ingest_1.conversation.id
        ),
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(conv_msgs.len(), 2);

    // 4. Generic ChannelAdapter narrow-waist ingest (`/comm/ingest/channel`) + dedup + native reject.
    let chan_req = IngestChannelMessageRequest {
        adapter_id: "ext.webhook.im".to_string(),
        protocol: Some(CommProtocol::PluginChannel),
        external_message_id: "im-msg-9001".to_string(),
        conversation_key: "im:direct:partner-01".to_string(),
        thread_root_external_id: None,
        space_kind: Some(CommSpaceKind::Direct),
        sender: InboundParticipantDto {
            handle: "partner_01".to_string(),
            display_name: Some("Partner Ops".to_string()),
            role: Some("sender".to_string()),
        },
        participants: vec![InboundParticipantDto {
            handle: "partner_01".to_string(),
            display_name: Some("Partner Ops".to_string()),
            role: Some("member".to_string()),
        }],
        subject: None,
        text_body: "Can we schedule the onboarding call tomorrow?".to_string(),
        html_summary: None,
        is_folded_bulk: false,
        attachments: Vec::new(),
        sent_at: None,
        source_ceiling: Some(TrustCeiling::Allow),
        metadata_json: Some(json!({"channel_kind": "webhook"})),
    };
    let chan_1: CommIngestResponse = send_json(
        &app,
        Method::POST,
        &channel_ingest_url,
        tok,
        Some(&chan_req),
        StatusCode::OK,
    )
    .await?;
    assert!(!chan_1.deduplicated);
    assert_eq!(chan_1.effective_ceiling, TrustCeiling::Ask);
    assert!(chan_1.allow_always_stripped);
    assert_eq!(chan_1.message.protocol, CommProtocol::PluginChannel);
    assert_eq!(chan_1.message.adapter_id, "ext.webhook.im");

    let chan_replay: CommIngestResponse = send_json(
        &app,
        Method::POST,
        &channel_ingest_url,
        tok,
        Some(&chan_req),
        StatusCode::OK,
    )
    .await?;
    assert!(chan_replay.deduplicated);
    assert_eq!(chan_replay.message.id, chan_1.message.id);

    let (native_status, _) = send_status(
        &app,
        Method::POST,
        &channel_ingest_url,
        tok,
        Some(&IngestChannelMessageRequest {
            protocol: Some(CommProtocol::Native),
            ..chan_req
        }),
    )
    .await?;
    assert_eq!(native_status, StatusCode::BAD_REQUEST);

    // 5. Sync Agents projection (`POST /comm/identities/sync-agents`) + silent deactivation.
    let legal_bot: BotSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/spaces/{space_id}/bots"),
        tok,
        Some(&CreateBotRequest {
            slug: "legal-reviewer".to_string(),
            name: "Legal Reviewer".to_string(),
            description: Some("Reviews enterprise contract terms".to_string()),
            system_prompt: Some("Review SLA and security addenda carefully.".to_string()),
            avatar_emoji: None,
            model: None,
            enabled: Some(true),
            harness_engine: None,
            local_harness_binding: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let sync_1: SyncAgentIdentitiesResponse = send_json::<(), _>(
        &app,
        Method::POST,
        &sync_agents_url,
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(sync_1.created_count >= 2);
    assert_eq!(sync_1.deactivated_count, 0);
    let copilot = sync_1
        .identities
        .iter()
        .find(|i| i.plugin_id.as_deref() == Some("core.chat") && i.bot_id.is_none())
        .ok_or("default copilot agent identity missing")?
        .clone();
    let synced_legal = sync_1
        .identities
        .iter()
        .find(|i| i.bot_id == Some(legal_bot.id))
        .ok_or("synced legal bot identity missing")?
        .clone();
    assert_eq!(synced_legal.kind, CommIdentityKind::Agent);
    assert_eq!(synced_legal.ai_profile_json["active"], true);

    // Second sync is a no-op (idempotent).
    let sync_2: SyncAgentIdentitiesResponse = send_json::<(), _>(
        &app,
        Method::POST,
        &sync_agents_url,
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(sync_2.created_count, 0);
    assert_eq!(sync_2.updated_count, 0);
    assert_eq!(sync_2.deactivated_count, 0);

    // Disable bot -> sync marks identity inactive without deleting historical record.
    let _disabled: BotSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/spaces/{space_id}/bots/{}", legal_bot.id),
        tok,
        Some(&UpdateBotRequest {
            enabled: Some(false),
            ..UpdateBotRequest::default()
        }),
        StatusCode::OK,
    )
    .await?;
    let sync_3: SyncAgentIdentitiesResponse = send_json::<(), _>(
        &app,
        Method::POST,
        &sync_agents_url,
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(sync_3.deactivated_count, 1);
    let archived_legal = sync_3
        .identities
        .iter()
        .find(|i| i.id == synced_legal.id)
        .ok_or("deactivated bot identity should still exist for history")?;
    assert_eq!(archived_legal.ai_profile_json["active"], false);
    assert_eq!(archived_legal.ai_profile_json["archived"], true);

    // 6. Internal-only Thread AI Draft on external email (with KB doc + mock LLM provider).
    let _mock_provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        tok,
        Some(&CreateProviderRequest {
            name: "Mock Gateway".to_string(),
            kind: ProviderKind::OpenaiCompatible,
            base_url: "mock://local".to_string(),
            default_model: "mock-gpt".to_string(),
            models: Some(vec!["mock-gpt".to_string()]),
            api_key: Some("mock-key".to_string()),
            clone_secret_from_provider_id: None,
            is_default: Some(true),
            enabled: Some(true),
            extra_headers: None,
            extra_body: None,
            model_overrides: None,
            sort_order: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let sla_doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        tok,
        Some(&CreateDocumentRequest {
            space_id,
            folder_id: None,
            title: "Enterprise SLA Policy".to_string(),
            content_md: Some("Enterprise tier guarantees 4-hour P1 response SLA.".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let email_conv_id = ingest_1.conversation.id;
    let email_root_id = ingest_1.message.id;
    let preview_before_draft = ingest_2.conversation.last_message_preview.clone();

    // Post an internal teammate note in the thread first.
    let internal_note: CommMessageResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{email_conv_id}/threads/{email_root_id}"),
        tok,
        Some(&PostCommMessageRequest {
            content: "Let's check SLA doc and ask Copilot for a formal Chinese draft.".to_string(),
            visibility: Some(MessageVisibility::InternalOnly),
            ..PostCommMessageRequest::default()
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(
        internal_note.message.visibility,
        MessageVisibility::InternalOnly
    );

    // Invoke AI draft in the thread -> MUST be `internal_only` and `TrustCeiling::Ask`!
    let draft: DraftThreadReplyResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{email_conv_id}/threads/{email_root_id}/ai-draft"),
        tok,
        Some(&DraftThreadReplyRequest {
            instruction: "Draft a formal reply confirming the 4-hour SLA.".to_string(),
            agent_identity_id: Some(copilot.id),
            provider_id: None,
            model_override: None,
            referenced_doc_ids: vec![sla_doc.id],
        }),
        StatusCode::CREATED,
    )
    .await?;

    assert_eq!(draft.message.visibility, MessageVisibility::InternalOnly);
    assert_eq!(draft.message.thread_root_id, Some(email_root_id));
    assert_eq!(draft.message.sender_identity_id, Some(copilot.id));
    assert_eq!(draft.effective_ceiling, TrustCeiling::Ask);
    assert!(draft.allow_always_stripped);
    assert_eq!(draft.generation_mode, "llm");
    assert_eq!(draft.message.metadata_json["ai_draft"], true);
    assert_eq!(
        draft.message.metadata_json["contact_profiles_injected"],
        true
    );
    assert_eq!(draft.message.metadata_json["held_ceiling"], "ask");
    assert!(!draft.message.content.trim().is_empty());

    // Internal viewer sees both internal note + AI draft; external contact Carol sees ZERO replies!
    let internal_thread: ThreadViewResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{email_conv_id}/threads/{email_root_id}"),
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(internal_thread.reply_count, 2);

    let external_thread: ThreadViewResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/conversations/{email_conv_id}/threads/{email_root_id}?viewer_identity_id={}",
            carol.id
        ),
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(external_thread.reply_count, 0);

    // Public conversation preview must not leak internal draft text.
    let refreshed_email_conv: ConversationSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{email_conv_id}"),
        tok,
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        refreshed_email_conv.last_message_preview,
        preview_before_draft
    );

    // 7. Forward synced external email to AI Contact (`FDBase Copilot`) with provenance + ceiling.
    let forwarded: ForwardMessageResponse = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/conversations/{email_conv_id}/messages/{email_root_id}/forward"),
        tok,
        Some(&ForwardMessageRequest {
            target_conversation_id: None,
            target_identity_id: Some(copilot.id),
            comment: Some("Please extract contract obligations and risks.".to_string()),
            visibility: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    assert_eq!(forwarded.source_conversation_id, email_conv_id);
    assert_eq!(forwarded.source_message_id, email_root_id);
    assert_eq!(
        forwarded.target_conversation.space_kind,
        CommSpaceKind::Direct
    );
    assert_eq!(forwarded.effective_ceiling, TrustCeiling::Ask);
    assert!(forwarded.allow_always_stripped);
    assert!(
        forwarded
            .forwarded_message
            .content
            .contains("[Forwarded from Carol Client (email)]")
    );
    assert!(
        forwarded
            .forwarded_message
            .content
            .contains("Subject: Q4 Enterprise Contract Renewal")
    );
    assert_eq!(
        forwarded.forwarded_message.metadata_json["forwarded_from"]["external_message_id"],
        "<contract-r1@acme.com>"
    );
    assert_eq!(
        forwarded.forwarded_message.metadata_json["forwarded_from"]["protocol"],
        "email"
    );

    // Forwarding an `internal_only` draft as `public` into an external conversation is forbidden.
    let (leak_status, _) = send_status(
        &app,
        Method::POST,
        &format!(
            "/api/v1/conversations/{email_conv_id}/messages/{}/forward",
            draft.message.id
        ),
        tok,
        Some(&ForwardMessageRequest {
            target_conversation_id: Some(email_conv_id),
            target_identity_id: None,
            comment: None,
            visibility: Some(MessageVisibility::Public),
        }),
    )
    .await?;
    assert_eq!(leak_status, StatusCode::FORBIDDEN);

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
