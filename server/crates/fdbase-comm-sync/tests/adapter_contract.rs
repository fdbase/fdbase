//! Contract unit tests for `fdbase-comm-sync::adapter` and routing/subject helpers.

use chrono::Utc;
use fdbase_comm_sync::{
    AdapterCaps, AdapterContext, ChannelAdapter, ChannelError, ChannelProtocol,
    ConversationSpaceKind, InboundMessage, MessageVisibility, OutboundDispatch, ParticipantRef,
    ParticipantRole, SourceCeiling, SyncCursor, normalize_subject, resolve_conversation_route,
};
use fdbase_proto::AppError;
use fdbase_proto::dto::approvals::TrustCeiling;
use serde_json::json;

struct MockReadOnlyAdapter;

impl ChannelAdapter for MockReadOnlyAdapter {
    fn adapter_id(&self) -> &str {
        "mock-readonly"
    }

    fn protocol(&self) -> ChannelProtocol {
        ChannelProtocol::PluginChannel
    }

    fn capabilities(&self) -> AdapterCaps {
        AdapterCaps::PUSH_WEBHOOK | AdapterCaps::THREADS
    }
}

#[test]
fn source_ceiling_clamps_high_trust_levels_to_ask() {
    assert_eq!(
        SourceCeiling::clamp(TrustCeiling::Deny),
        SourceCeiling::Deny
    );
    assert_eq!(
        SourceCeiling::clamp(TrustCeiling::Read),
        SourceCeiling::ReadOnly
    );
    assert_eq!(
        SourceCeiling::clamp(TrustCeiling::Ask),
        SourceCeiling::AskHitl
    );
    assert_eq!(
        SourceCeiling::clamp(TrustCeiling::Auto),
        SourceCeiling::AskHitl
    );
    assert_eq!(
        SourceCeiling::clamp(TrustCeiling::Allow),
        SourceCeiling::AskHitl
    );

    let external = SourceCeiling::AskHitl;
    assert_eq!(
        external.effective_with(TrustCeiling::Allow),
        TrustCeiling::Ask
    );
    assert_eq!(
        external.effective_with(TrustCeiling::Read),
        TrustCeiling::Read
    );
    assert!(external.strips_allow_always());
    assert!(SourceCeiling::ReadOnly.strips_allow_always());
    assert!(SourceCeiling::Deny.strips_allow_always());
}

#[test]
fn adapter_caps_bitwise_operations_and_truncation() {
    let mut caps = AdapterCaps::PULL_DELTA | AdapterCaps::ATTACHMENTS;
    caps |= AdapterCaps::THREADS;
    assert!(caps.contains(AdapterCaps::PULL_DELTA));
    assert!(caps.contains(AdapterCaps::THREADS));
    assert!(!caps.contains(AdapterCaps::SEND_OUTBOUND));
    assert_eq!(
        (caps & AdapterCaps::THREADS).bits(),
        AdapterCaps::THREADS.bits()
    );
    let truncated = AdapterCaps::from_bits_truncate(u32::MAX);
    assert!(truncated.contains(AdapterCaps::READ_RECEIPTS));
    assert_eq!(truncated.bits(), 0xFF);
}

#[test]
fn internal_only_outbound_dispatch_is_unconditionally_blocked() {
    let dispatch = OutboundDispatch {
        adapter_id: "email-imap-1".to_string(),
        protocol: ChannelProtocol::Email,
        idempotency_key: "idem-1".to_string(),
        conversation_key: "email:direct:abc".to_string(),
        reply_to_external_id: None,
        recipients: vec![ParticipantRef::new(
            "alice@example.com",
            Some("Alice".to_string()),
            ParticipantRole::To,
        )],
        subject: Some("Internal note".to_string()),
        text_body: "Let's double check pricing before replying.".to_string(),
        visibility: MessageVisibility::InternalOnly,
        attachments: Vec::new(),
        require_human_approval: true,
        metadata: json!({}),
    };

    assert_eq!(
        dispatch.validate_for_external_egress(),
        Err(ChannelError::InternalVisibilityBlocked)
    );
    let app_err: AppError = ChannelError::InternalVisibilityBlocked.into();
    assert_eq!(app_err.http_status(), 403);
}

#[test]
fn inbound_message_validation_and_sync_cursor_serde_roundtrip()
-> Result<(), Box<dyn std::error::Error>> {
    let msg = InboundMessage {
        adapter_id: "imap-work".to_string(),
        protocol: ChannelProtocol::Email,
        external_message_id: "<msg-1@example.com>".to_string(),
        conversation_key: "email:direct:1234".to_string(),
        thread_root_external_id: None,
        sender: ParticipantRef::new(
            "alice@example.com",
            Some("Alice".to_string()),
            ParticipantRole::Sender,
        ),
        participants: vec![ParticipantRef::new(
            "bob@example.com",
            None,
            ParticipantRole::To,
        )],
        subject: Some("Project update".to_string()),
        text_body: "Ready for review.".to_string(),
        html_summary: None,
        is_folded_bulk: false,
        attachments: Vec::new(),
        sent_at: Utc::now(),
        visibility: MessageVisibility::Public,
        source_ceiling: SourceCeiling::AskHitl,
        metadata: json!({"source": "imap"}),
    };
    msg.validate()?;

    let cursor = SyncCursor::ImapUidValidity {
        uid_validity: 42,
        last_uid: 108,
        modseq: Some(999),
    };
    let encoded = serde_json::to_string(&cursor)?;
    let decoded: SyncCursor = serde_json::from_str(&encoded)?;
    assert_eq!(decoded, cursor);

    let adapter = MockReadOnlyAdapter;
    let ctx = AdapterContext {
        space_id: "sp-1".to_string(),
        adapter_id: "mock-readonly".to_string(),
        vault_secret_ref: None,
        allowed_egress_domains: Vec::new(),
        timeout_secs: 15,
    };
    assert_eq!(
        adapter.parse_webhook(&ctx, &[], b"{}"),
        Err(ChannelError::UnsupportedCapability("parse_webhook"))
    );
    Ok(())
}

#[test]
fn normalize_subject_and_route_helpers() {
    assert_eq!(
        normalize_subject("Re: 回复：Fwd: [外部] Q1 预算评审", 120),
        Some("Q1 预算评审".to_string())
    );
    assert_eq!(normalize_subject("Re: FW: ", 120), None);

    let alice = ParticipantRef::new("alice@example.com", None, ParticipantRole::Sender);
    let bob = ParticipantRef::new("bob@example.com", None, ParticipantRole::To);
    let carol = ParticipantRef::new("carol@example.com", None, ParticipantRole::Cc);

    let r1 = resolve_conversation_route(&alice, std::slice::from_ref(&bob), &[], None, &[]);
    let r2 = resolve_conversation_route(
        &bob,
        std::slice::from_ref(&alice),
        &[],
        Some("<m1@example.com>"),
        &["<m1@example.com>".to_string()],
    );
    assert_eq!(r1.space_kind, ConversationSpaceKind::Direct);
    assert_eq!(r2.space_kind, ConversationSpaceKind::Direct);
    assert_eq!(r1.conversation_key, r2.conversation_key);
    assert_eq!(
        r2.thread_root_external_id.as_deref(),
        Some("<m1@example.com>")
    );

    let group = resolve_conversation_route(
        &alice,
        &[bob],
        &[carol],
        Some("<m1@example.com>"),
        &["<m1@example.com>".to_string()],
    );
    assert_eq!(group.space_kind, ConversationSpaceKind::Group);
    assert_ne!(group.conversation_key, r1.conversation_key);
}
