//! L3 business module for IM & webhook Channels (`core.channels`).
//!
//! `fdbase-mod-channels` depends strictly on `fdbase-proto` and `fdbase-platform` — never
//! on other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
mod repo;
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

    use chrono::Utc;
    use fdbase_platform::db::DbPool;
    use fdbase_platform::vault::{MASTER_KEY_LEN, MasterVault, SecretStore};
    use fdbase_proto::{
        AppError, ApprovalDecision, ApprovalId, ChannelCardStatus, ChannelProviderKind, OrgId,
        Principal, Role, SessionId, SpaceId, UserId,
    };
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
        for aid in [approval_id_1, approval_id_2] {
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

        let signing_secret = "feishu-imcard-hmac-secret-v1";
        let binding = svc
            .create_binding(
                &principal,
                CreateChannelBindingRequest {
                    space_id,
                    provider_kind: ChannelProviderKind::Feishu,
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

        // 5. Replayed nonce on a second valid card under the same binding is rejected!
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

        let cards = svc
            .list_cards(&principal, space_id, Some(binding.id), Some(10))
            .await?;
        assert_eq!(cards.len(), 2);

        assert_eq!(svc.delete_space_channels(org_id, space_id).await?, 1);

        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;
        Ok(())
    }
}
