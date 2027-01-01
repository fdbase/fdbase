//! L3 business module for IM & webhook Channels (`core.channels`).
//!
//! `fdbase-mod-channels` depends strictly on `fdbase-proto` and `fdbase-platform` — never
//! on other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
pub mod protocol;
mod repo;
pub mod security;
pub mod service;

pub use domain::{
    DEFAULT_CARD_TTL_SECS, GENERATED_CALLBACK_TOKEN_LEN, MAX_CALLBACK_TOKEN_BYTES,
    MAX_CARD_TTL_SECS, MAX_TIMESTAMP_SKEW_SECS, constant_time_eq, generate_callback_token,
    sign_card_callback, validate_actor_external_id, validate_callback_token, validate_card_summary,
    validate_card_title, validate_card_ttl, validate_display_name, validate_external_chat_id,
    validate_nonce, verify_card_callback_signature,
};
pub use fdbase_proto::dto::channels::{
    ChannelBindingSummary, ChannelImCardCallbackRequest, ChannelImCardCallbackResponse,
    ChannelImCardSummary, CreateChannelBindingRequest, SendChannelImCardRequest,
};
pub use protocol::{
    ApprovalActionKind, ApprovalCallbackAction, ApprovalCallbackOutcome, ApprovalCallbackRequest,
    ApprovalCallbackResponse, DispatchApprovalNotificationRequest, InboundMessage,
    InboundWebhookRequest, InboundWebhookResponse, MAX_CALLBACK_COMMENT_LEN,
    MAX_EXTERNAL_MESSAGE_ID_LEN, MAX_INBOUND_TEXT_LEN, OutboundApprovalCard,
    render_outbound_approval_markdown, validate_callback_comment, validate_inbound_message,
};
pub use security::{
    ReplayNonceGuard, canonical_approval_callback_payload, canonical_inbound_payload,
    canonical_outbound_card_payload, default_outbound_approval_actions,
    sign_approval_callback_action, sign_hmac_sha256_hex, sign_inbound_message,
    sign_outbound_approval_card, verify_approval_callback_action_signature, verify_hmac_sha256_hex,
    verify_inbound_message_signature, verify_outbound_approval_card_signature,
    verify_timestamp_window,
};
pub use service::ChannelsService;

use fdbase_proto::{FdbModule, ModuleMeta};

/// Static metadata for the Channels module.
pub const CHANNELS_MODULE_META: ModuleMeta = ModuleMeta {
    id: "channels",
    name: "Channels",
    version: env!("CARGO_PKG_VERSION"),
};

/// L3 module handle for Channels (`imcard`).
#[derive(Debug, Default, Clone, Copy)]
pub struct ChannelsModule;

impl ChannelsModule {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for ChannelsModule {
    fn meta(&self) -> ModuleMeta {
        CHANNELS_MODULE_META
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use chrono::{Duration, Utc};
    use fdbase_platform::db::DbPool;
    use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault, SecretStore};
    use fdbase_proto::{
        AppError, ApprovalDecision, ApprovalId, ChannelBindingId, ChannelCardStatus,
        ChannelProviderKind, OrgId, Principal, Role, SessionId, SpaceId, UserId,
    };
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    #[test]
    fn channels_module_meta_is_stable() {
        let module = ChannelsModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "channels");
        assert_eq!(
            fdbase_proto::dto::plugins::plugin_id_for_module(meta.id),
            Some(fdbase_proto::dto::plugins::CORE_PLUGIN_CHANNELS)
        );
        assert!(module.on_shutdown().is_ok());
    }

    #[test]
    fn callback_token_limit_and_hmac_verification() -> Result<(), Box<dyn std::error::Error>> {
        let token = generate_callback_token();
        assert_eq!(token.len(), GENERATED_CALLBACK_TOKEN_LEN);
        assert!(token.len() <= MAX_CALLBACK_TOKEN_BYTES);
        assert_eq!(validate_callback_token(&token)?, token);

        // > 32B token must be rejected.
        let oversized = "a".repeat(MAX_CALLBACK_TOKEN_BYTES + 1);
        assert!(matches!(
            validate_callback_token(&oversized),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_callback_token("   "),
            Err(AppError::BadRequest(_))
        ));

        let secret = b"super-secret-imcard-key";
        let ts = 1_750_000_000;
        let sig = sign_card_callback(
            secret,
            &token,
            ApprovalDecision::Approve,
            ts,
            "nonce-1",
            "feishu:ou_123",
        )?;
        assert!(verify_card_callback_signature(
            secret,
            &token,
            ApprovalDecision::Approve,
            ts,
            "nonce-1",
            "feishu:ou_123",
            &sig,
        )?);
        assert!(verify_card_callback_signature(
            secret,
            &token,
            ApprovalDecision::Approve,
            ts,
            "nonce-1",
            "feishu:ou_123",
            &format!("sha256={sig}"),
        )?);
        // Tampered decision or wrong secret must fail.
        assert!(!verify_card_callback_signature(
            secret,
            &token,
            ApprovalDecision::Reject,
            ts,
            "nonce-1",
            "feishu:ou_123",
            &sig,
        )?);
        assert!(!verify_card_callback_signature(
            b"wrong-secret",
            &token,
            ApprovalDecision::Approve,
            ts,
            "nonce-1",
            "feishu:ou_123",
            &sig,
        )?);
        Ok(())
    }

    #[test]
    fn hmac_verification_timestamp_window_and_replay_guard()
    -> Result<(), Box<dyn std::error::Error>> {
        let secret = b"webhook-hmac-secret-2027";
        let channel_id = ChannelBindingId::new();
        let other_channel_id = ChannelBindingId::new();
        let approval_id = ApprovalId::new();
        let token = generate_callback_token();
        let now_ts = 1_800_000_000_i64;

        // 1. Timestamp window boundaries (±300s).
        verify_timestamp_window(now_ts, now_ts, MAX_TIMESTAMP_SKEW_SECS)?;
        verify_timestamp_window(now_ts - 300, now_ts, MAX_TIMESTAMP_SKEW_SECS)?;
        verify_timestamp_window(now_ts + 300, now_ts, MAX_TIMESTAMP_SKEW_SECS)?;
        assert!(matches!(
            verify_timestamp_window(now_ts - 301, now_ts, MAX_TIMESTAMP_SKEW_SECS),
            Err(AppError::Unauthorized(_))
        ));
        assert!(matches!(
            verify_timestamp_window(now_ts + 301, now_ts, MAX_TIMESTAMP_SKEW_SECS),
            Err(AppError::Unauthorized(_))
        ));

        // 2. Empty secret is rejected.
        assert!(matches!(
            sign_hmac_sha256_hex(b"", b"payload"),
            Err(AppError::Unauthorized(_))
        ));

        // 3. Approval callback action signing & verification (approve / reject / comment).
        let action = ApprovalCallbackAction {
            action: ApprovalActionKind::Approve,
            approval_id,
            actor_external_id: "ext:user_42".into(),
            channel_id,
            callback_token: token.clone(),
            comment: Some("Ship it".into()),
        };
        let sig = sign_approval_callback_action(secret, &action, now_ts, "nonce-approve-1")?;
        assert!(verify_approval_callback_action_signature(
            secret,
            &action,
            now_ts,
            "nonce-approve-1",
            &sig,
        )?);
        assert!(verify_approval_callback_action_signature(
            secret,
            &action,
            now_ts,
            "nonce-approve-1",
            &format!("SHA256={}", sig.to_ascii_uppercase()),
        )?);

        // Tampered action kind, comment, or approval_id must fail.
        let mut tampered_action = action.clone();
        tampered_action.action = ApprovalActionKind::Reject;
        assert!(!verify_approval_callback_action_signature(
            secret,
            &tampered_action,
            now_ts,
            "nonce-approve-1",
            &sig,
        )?);
        let mut tampered_comment = action.clone();
        tampered_comment.comment = Some("Tampered".into());
        assert!(!verify_approval_callback_action_signature(
            secret,
            &tampered_comment,
            now_ts,
            "nonce-approve-1",
            &sig,
        )?);

        // 4. Replay guard: first pass succeeds, immediate replay is blocked,
        //    different channel with same nonce succeeds, expired nonce can be reused.
        let guard = ReplayNonceGuard::new(MAX_TIMESTAMP_SKEW_SECS);
        guard.verify_approval_callback(secret, &action, now_ts, "nonce-approve-1", &sig, now_ts)?;
        let replay_err = guard.verify_approval_callback(
            secret,
            &action,
            now_ts,
            "nonce-approve-1",
            &sig,
            now_ts + 5,
        );
        assert!(matches!(replay_err, Err(AppError::Unauthorized(_))));

        // Forged signature rejected before recording nonce.
        let forged_err = guard.verify_approval_callback(
            secret,
            &action,
            now_ts,
            "nonce-forged",
            &"f".repeat(64),
            now_ts,
        );
        assert!(matches!(forged_err, Err(AppError::Unauthorized(_))));

        // Different channel is isolated in replay tracking.
        guard.check_and_record(other_channel_id, "nonce-approve-1", now_ts)?;

        // After TTL window elapses, old nonce is evicted.
        guard.check_and_record(
            channel_id,
            "nonce-approve-1",
            now_ts + MAX_TIMESTAMP_SKEW_SECS + 1,
        )?;

        // 5. Inbound message signing & replay guard verification.
        let inbound = InboundMessage {
            channel_id,
            external_message_id: "msg-001".into(),
            external_chat_id: "chat-ops".into(),
            actor_external_id: "ext:user_42".into(),
            actor_display_name: Some("Alice".into()),
            text: "status check".into(),
            reply_to_external_id: None,
            received_at: Utc::now(),
            metadata: json!({ "source": "webhook-bridge" }),
        };
        let inbound_sig = sign_inbound_message(secret, &inbound, now_ts, "nonce-in-1")?;
        guard.verify_inbound_message(
            secret,
            &inbound,
            now_ts,
            "nonce-in-1",
            &inbound_sig,
            now_ts,
        )?;
        assert!(matches!(
            guard.verify_inbound_message(
                secret,
                &inbound,
                now_ts,
                "nonce-in-1",
                &inbound_sig,
                now_ts + 1,
            ),
            Err(AppError::Unauthorized(_))
        ));

        // 6. Outbound approval card signing & markdown rendering.
        let expires_at = Utc::now() + Duration::seconds(600);
        let out_sig = sign_outbound_approval_card(
            secret,
            channel_id,
            approval_id,
            &token,
            expires_at.timestamp(),
            now_ts,
        )?;
        assert!(verify_outbound_approval_card_signature(
            secret,
            channel_id,
            approval_id,
            &token,
            expires_at.timestamp(),
            now_ts,
            &out_sig,
        )?);
        assert!(!verify_outbound_approval_card_signature(
            b"other-secret",
            channel_id,
            approval_id,
            &token,
            expires_at.timestamp(),
            now_ts,
            &out_sig,
        )?);
        let md = render_outbound_approval_markdown(
            "Deploy Prod",
            "Release v2.1.0",
            approval_id,
            expires_at,
        );
        assert!(md.contains("Deploy Prod"));
        assert!(md.contains("Release v2.1.0"));
        assert!(md.contains(&approval_id.to_string()));
        Ok(())
    }

    #[test]
    fn protocol_validation_and_action_kind_rules() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            "approve".parse::<ApprovalActionKind>()?,
            ApprovalActionKind::Approve
        );
        assert_eq!(
            "REJECT".parse::<ApprovalActionKind>()?,
            ApprovalActionKind::Reject
        );
        assert_eq!(
            "comment".parse::<ApprovalActionKind>()?,
            ApprovalActionKind::Comment
        );
        assert!(matches!(
            "cancel".parse::<ApprovalActionKind>(),
            Err(AppError::BadRequest(_))
        ));

        assert_eq!(
            ApprovalActionKind::Approve.to_approval_decision(),
            Some(ApprovalDecision::Approve)
        );
        assert_eq!(
            ApprovalActionKind::Reject.to_approval_decision(),
            Some(ApprovalDecision::Reject)
        );
        assert_eq!(ApprovalActionKind::Comment.to_approval_decision(), None);

        // Comment action requires non-empty comment.
        assert!(matches!(
            validate_callback_comment(ApprovalActionKind::Comment, None),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_callback_comment(ApprovalActionKind::Comment, Some("   ")),
            Err(AppError::BadRequest(_))
        ));
        assert_eq!(
            validate_callback_comment(ApprovalActionKind::Comment, Some("  need more context "))?,
            Some("need more context".to_string())
        );
        assert_eq!(
            validate_callback_comment(ApprovalActionKind::Approve, None)?,
            None
        );

        // Empty inbound text must be rejected.
        let invalid_msg = InboundMessage {
            channel_id: ChannelBindingId::new(),
            external_message_id: "m1".into(),
            external_chat_id: "c1".into(),
            actor_external_id: "u1".into(),
            actor_display_name: None,
            text: "   ".into(),
            reply_to_external_id: None,
            received_at: Utc::now(),
            metadata: json!({}),
        };
        assert!(matches!(
            validate_inbound_message(invalid_msg),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[tokio::test]
    async fn pg17_channels_vault_secret_and_imcard_callback_security()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        db.run_migrations(&migrations_dir, "0.1.0").await?;

        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let slug = format!("test-chan-{}", Uuid::new_v4().simple());

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(&slug)
            .bind("Channels Test Org")
            .execute(db.pool())
            .await?;
        sqlx::query(
            "INSERT INTO users (id, org_id, email, password_hash, display_name, role, status) \
             VALUES ($1, $2, $3, 'hash', 'Tester', 'owner', 'active')",
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("{slug}@fdbase.local"))
        .execute(db.pool())
        .await?;
        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("sp-{slug}"))
        .bind("Channels Space")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        let approval_id_1 = ApprovalId::new();
        let approval_id_2 = ApprovalId::new();
        let approval_id_3 = ApprovalId::new();
        for aid in [approval_id_1, approval_id_2, approval_id_3] {
            sqlx::query(
                "INSERT INTO approvals (id, org_id, space_id, requested_by, action_kind, title, summary) \
                 VALUES ($1, $2, $3, $4, 'workflow.step', 'Approve action', 'Needs review')",
            )
            .bind(aid.as_uuid())
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(user_id.as_uuid())
            .execute(db.pool())
            .await?;
        }

        let principal = Principal {
            user_id,
            org_id,
            role: Role::Owner,
            email: format!("{slug}@fdbase.local"),
            display_name: "Tester".into(),
            session_id: SessionId::new(),
        };
        let secrets = SecretStore::new(db.clone(), MasterVault::from_bytes([0x5a; MASTER_KEY_LEN]));
        let svc = ChannelsService::new(db.clone(), secrets);

        let signing_secret = "webhook-imcard-hmac-secret-v1";
        let binding = svc
            .create_binding(
                &principal,
                CreateChannelBindingRequest {
                    space_id,
                    provider_kind: ChannelProviderKind::Webhook,
                    display_name: "Ops Approval Group".into(),
                    external_chat_id: "oc_ops_001".into(),
                    conversation_id: None,
                    signing_secret: Some(signing_secret.into()),
                },
            )
            .await?;
        assert!(binding.has_signing_secret);

        let card1 = svc
            .issue_im_card(
                &principal,
                SendChannelImCardRequest {
                    binding_id: binding.id,
                    approval_id: approval_id_1,
                    title: "Deploy Prod".into(),
                    summary: "Approve production deploy".into(),
                    ttl_secs: Some(600),
                },
            )
            .await?;
        assert_eq!(card1.status, ChannelCardStatus::Sent);
        assert!(card1.callback_token.len() <= MAX_CALLBACK_TOKEN_BYTES);

        let now_ts = Utc::now().timestamp();

        // 1. >32B callback_token rejected.
        let oversized_err = svc
            .verify_and_resolve_card_callback(
                org_id,
                ChannelImCardCallbackRequest {
                    callback_token: "x".repeat(33),
                    decision: ApprovalDecision::Approve,
                    timestamp: now_ts,
                    nonce: "n-oversized".into(),
                    signature: "deadbeef".into(),
                    actor_external_id: "ou_1".into(),
                    note: None,
                },
            )
            .await;
        assert!(matches!(oversized_err, Err(AppError::BadRequest(_))));

        // 2. Expired timestamp (> 300s skew) rejected.
        let old_ts = now_ts - 600;
        let old_sig = sign_card_callback(
            signing_secret.as_bytes(),
            &card1.callback_token,
            ApprovalDecision::Approve,
            old_ts,
            "n-old",
            "ou_1",
        )?;
        let skew_err = svc
            .verify_and_resolve_card_callback(
                org_id,
                ChannelImCardCallbackRequest {
                    callback_token: card1.callback_token.clone(),
                    decision: ApprovalDecision::Approve,
                    timestamp: old_ts,
                    nonce: "n-old".into(),
                    signature: old_sig,
                    actor_external_id: "ou_1".into(),
                    note: None,
                },
            )
            .await;
        assert!(matches!(skew_err, Err(AppError::Unauthorized(_))));

        // 3. Forged signature rejected.
        let forged_err = svc
            .verify_and_resolve_card_callback(
                org_id,
                ChannelImCardCallbackRequest {
                    callback_token: card1.callback_token.clone(),
                    decision: ApprovalDecision::Approve,
                    timestamp: now_ts,
                    nonce: "n-forged".into(),
                    signature: "0".repeat(64),
                    actor_external_id: "ou_1".into(),
                    note: None,
                },
            )
            .await;
        assert!(matches!(forged_err, Err(AppError::Unauthorized(_))));

        // 4. Valid signed callback succeeds.
        let valid_sig = sign_card_callback(
            signing_secret.as_bytes(),
            &card1.callback_token,
            ApprovalDecision::Approve,
            now_ts,
            "n-shared-1",
            "ou_1",
        )?;
        let resolved = svc
            .verify_and_resolve_card_callback(
                org_id,
                ChannelImCardCallbackRequest {
                    callback_token: card1.callback_token.clone(),
                    decision: ApprovalDecision::Approve,
                    timestamp: now_ts,
                    nonce: "n-shared-1".into(),
                    signature: valid_sig,
                    actor_external_id: "ou_1".into(),
                    note: Some("LGTM".into()),
                },
            )
            .await?;
        assert!(resolved.verified);
        assert_eq!(resolved.approval_id, approval_id_1);
        assert_eq!(resolved.card.status, ChannelCardStatus::Approved);

        // 5. Replayed nonce on a second valid card under the same binding is rejected.
        let card2 = svc
            .issue_im_card(
                &principal,
                SendChannelImCardRequest {
                    binding_id: binding.id,
                    approval_id: approval_id_2,
                    title: "Deploy Staging".into(),
                    summary: "Approve staging deploy".into(),
                    ttl_secs: Some(600),
                },
            )
            .await?;
        let replay_sig = sign_card_callback(
            signing_secret.as_bytes(),
            &card2.callback_token,
            ApprovalDecision::Reject,
            now_ts,
            "n-shared-1",
            "ou_1",
        )?;
        let replay_err = svc
            .verify_and_resolve_card_callback(
                org_id,
                ChannelImCardCallbackRequest {
                    callback_token: card2.callback_token.clone(),
                    decision: ApprovalDecision::Reject,
                    timestamp: now_ts,
                    nonce: "n-shared-1".into(),
                    signature: replay_sig,
                    actor_external_id: "ou_1".into(),
                    note: None,
                },
            )
            .await;
        assert!(matches!(replay_err, Err(AppError::Unauthorized(_))));

        // 6. Dispatch standardized outbound approval card and verify signature.
        let outbound = svc
            .dispatch_approval_notification(
                &principal,
                DispatchApprovalNotificationRequest {
                    channel_id: binding.id,
                    approval_id: approval_id_3,
                    title: None,
                    summary: None,
                    ttl_secs: Some(900),
                },
                "Approve DB Migration",
                "Run migration 0042 on staging",
            )
            .await?;
        assert!(verify_outbound_approval_card_signature(
            signing_secret.as_bytes(),
            outbound.channel_id,
            outbound.approval_id,
            &outbound.action_token,
            outbound.expires_at.timestamp(),
            outbound.signed_timestamp,
            &outbound.callback_signature,
        )?);

        // 7. Comment action keeps card in Sent state; subsequent Approve transitions to Approved.
        let comment_action = ApprovalCallbackAction {
            action: ApprovalActionKind::Comment,
            approval_id: approval_id_3,
            actor_external_id: "ou_reviewer".into(),
            channel_id: binding.id,
            callback_token: outbound.action_token.clone(),
            comment: Some("Checking rollback plan".into()),
        };
        let comment_sig = sign_approval_callback_action(
            signing_secret.as_bytes(),
            &comment_action,
            now_ts,
            "n-comment-1",
        )?;
        let comment_res = svc
            .verify_and_resolve_approval_callback(
                org_id,
                ApprovalCallbackRequest {
                    action: comment_action,
                    timestamp: now_ts,
                    nonce: "n-comment-1".into(),
                    signature: comment_sig,
                },
            )
            .await?;
        assert!(comment_res.verified);
        assert_eq!(comment_res.resolved_decision, None);
        assert_eq!(comment_res.card.status, ChannelCardStatus::Sent);

        let approve_action = ApprovalCallbackAction {
            action: ApprovalActionKind::Approve,
            approval_id: approval_id_3,
            actor_external_id: "ou_reviewer".into(),
            channel_id: binding.id,
            callback_token: outbound.action_token.clone(),
            comment: Some("Verified rollback plan".into()),
        };
        let approve_sig = sign_approval_callback_action(
            signing_secret.as_bytes(),
            &approve_action,
            now_ts,
            "n-approve-3",
        )?;
        let approve_res = svc
            .verify_and_resolve_approval_callback(
                org_id,
                ApprovalCallbackRequest {
                    action: approve_action,
                    timestamp: now_ts,
                    nonce: "n-approve-3".into(),
                    signature: approve_sig,
                },
            )
            .await?;
        assert!(approve_res.verified);
        assert_eq!(
            approve_res.resolved_decision,
            Some(ApprovalDecision::Approve)
        );
        assert_eq!(approve_res.card.status, ChannelCardStatus::Approved);

        // 8. Standardized inbound webhook verification + replay rejection.
        let inbound_msg = InboundMessage {
            channel_id: binding.id,
            external_message_id: "ext-msg-100".into(),
            external_chat_id: "oc_ops_001".into(),
            actor_external_id: "ou_reviewer".into(),
            actor_display_name: Some("Ops Reviewer".into()),
            text: "status?".into(),
            reply_to_external_id: None,
            received_at: Utc::now(),
            metadata: json!({ "bridge": "generic-webhook" }),
        };
        let inbound_sig = sign_inbound_message(
            signing_secret.as_bytes(),
            &inbound_msg,
            now_ts,
            "n-inbound-1",
        )?;
        let inbound_ack = svc
            .verify_inbound_webhook(
                org_id,
                InboundWebhookRequest {
                    message: inbound_msg.clone(),
                    timestamp: now_ts,
                    nonce: "n-inbound-1".into(),
                    signature: inbound_sig.clone(),
                },
            )
            .await?;
        assert!(inbound_ack.accepted && inbound_ack.verified);

        let inbound_replay = svc
            .verify_inbound_webhook(
                org_id,
                InboundWebhookRequest {
                    message: inbound_msg,
                    timestamp: now_ts,
                    nonce: "n-inbound-1".into(),
                    signature: inbound_sig,
                },
            )
            .await;
        assert!(matches!(inbound_replay, Err(AppError::Unauthorized(_))));

        let cards = svc
            .list_cards(&principal, space_id, Some(binding.id), Some(10))
            .await?;
        assert_eq!(cards.len(), 3);

        assert_eq!(svc.delete_space_channels(org_id, space_id).await?, 1);

        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;
        Ok(())
    }
}
