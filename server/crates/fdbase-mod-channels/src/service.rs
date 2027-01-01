//! L3 Channels service (`ChannelsService`): IM/webhook bindings with Vault-encrypted signing
//! secrets, compact `imcard` approval dispatch, and HMAC-verified replay-protected callbacks.

use chrono::{Duration, Utc};
use fdbase_platform::db::DbPool;
use fdbase_platform::vault::SecretStore;
use fdbase_proto::dto::channels::{
    ChannelBindingSummary, ChannelImCardCallbackRequest, ChannelImCardCallbackResponse,
    ChannelImCardSummary, CreateChannelBindingRequest, SendChannelImCardRequest,
};
use fdbase_proto::{
    AppError, ApprovalDecision, ChannelBindingId, ChannelCardId, ChannelCardStatus, OrgId,
    Principal, Role, SecretScopeType, SpaceId,
};

use crate::domain::{
    MAX_TIMESTAMP_SKEW_SECS, generate_callback_token, validate_actor_external_id,
    validate_callback_token, validate_card_summary, validate_card_title, validate_card_ttl,
    validate_display_name, validate_external_chat_id, validate_nonce,
    verify_card_callback_signature,
};
use crate::protocol::{
    ApprovalActionKind, ApprovalCallbackOutcome, ApprovalCallbackRequest,
    DispatchApprovalNotificationRequest, InboundWebhookRequest, InboundWebhookResponse,
    OutboundApprovalCard, render_outbound_approval_markdown, validate_callback_comment,
    validate_inbound_message,
};
use crate::repo::{
    AccessScope, ChannelsRepo, InsertBindingParams, InsertCardParams, MAX_LIST_LIMIT,
};
use crate::security::{
    default_outbound_approval_actions, sign_outbound_approval_card,
    verify_approval_callback_action_signature, verify_inbound_message_signature,
    verify_timestamp_window,
};

const DEFAULT_CARDS_LIMIT: i64 = 50;

/// L3 Channels service backed strictly by PG17 (`channel_*` tables) and `SecretStore`.
#[derive(Debug, Clone)]
pub struct ChannelsService {
    repo: ChannelsRepo,
    secrets: SecretStore,
}

impl ChannelsService {
    #[must_use]
    pub const fn new(db: DbPool, secrets: SecretStore) -> Self {
        Self {
            repo: ChannelsRepo::new(db),
            secrets,
        }
    }

    fn scope_for(principal: &Principal) -> AccessScope {
        AccessScope {
            org_id: principal.org_id,
            user_id: principal.user_id,
            is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
        }
    }

    fn signing_secret_name(binding_id: ChannelBindingId) -> String {
        format!("channel_signing_secret_{binding_id}")
    }

    /// Lists channel bindings in a space (bounded to `<= 200`).
    pub async fn list_bindings(
        &self,
        principal: &Principal,
        space_id: SpaceId,
    ) -> Result<Vec<ChannelBindingSummary>, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        self.repo
            .list_bindings(principal.org_id, space_id, MAX_LIST_LIMIT)
            .await
    }

    /// Fetches a single channel binding by ID after enforcing space membership.
    pub async fn get_binding(
        &self,
        principal: &Principal,
        id: ChannelBindingId,
    ) -> Result<ChannelBindingSummary, AppError> {
        let rec = self
            .repo
            .get_binding(principal.org_id, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("channel binding '{id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), rec.summary.space_id)
            .await?;
        Ok(rec.summary)
    }

    /// Creates a new channel binding, encrypting any provided `signing_secret` into Vault
    /// with `SecretScopeType::Space` (never persisted in plaintext).
    pub async fn create_binding(
        &self,
        principal: &Principal,
        req: CreateChannelBindingRequest,
    ) -> Result<ChannelBindingSummary, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), req.space_id)
            .await?;

        let display_name = validate_display_name(&req.display_name)?;
        let external_chat_id = validate_external_chat_id(&req.external_chat_id)?;
        let binding_id = ChannelBindingId::new();

        let signing_secret_id = match req
            .signing_secret
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(secret_str) => {
                let sid = self
                    .secrets
                    .upsert_secret(
                        principal.org_id,
                        SecretScopeType::Space,
                        Some(req.space_id.as_uuid()),
                        &Self::signing_secret_name(binding_id),
                        secret_str.as_bytes(),
                        Some(principal.user_id),
                    )
                    .await?;
                Some(sid)
            }
            None => None,
        };

        let rec = self
            .repo
            .insert_binding(InsertBindingParams {
                id: binding_id,
                org_id: principal.org_id,
                space_id: req.space_id,
                provider_kind: req.provider_kind,
                display_name: &display_name,
                external_chat_id: &external_chat_id,
                conversation_id: req.conversation_id,
                signing_secret_id,
                created_by: Some(principal.user_id),
            })
            .await?;
        Ok(rec.summary)
    }

    /// Deletes a channel binding and any associated Vault signing secret.
    pub async fn delete_binding(
        &self,
        principal: &Principal,
        id: ChannelBindingId,
    ) -> Result<bool, AppError> {
        let rec = self
            .repo
            .get_binding(principal.org_id, id)
            .await?
            .ok_or_else(|| AppError::NotFound(format!("channel binding '{id}' not found")))?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), rec.summary.space_id)
            .await?;

        let deleted = self.repo.delete_binding(principal.org_id, id).await?;
        if deleted && let Some(secret_id) = rec.signing_secret_id {
            let _ = self
                .secrets
                .delete_secret(principal.org_id, secret_id)
                .await?;
        }
        Ok(deleted)
    }

    /// Lists interactive IM approval cards in a space (bounded to `<= 200`).
    pub async fn list_cards(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        binding_id: Option<ChannelBindingId>,
        limit: Option<usize>,
    ) -> Result<Vec<ChannelImCardSummary>, AppError> {
        self.repo
            .ensure_space_access(Self::scope_for(principal), space_id)
            .await?;
        let bounded = limit
            .and_then(|v| i64::try_from(v).ok())
            .unwrap_or(DEFAULT_CARDS_LIMIT)
            .clamp(1, MAX_LIST_LIMIT);
        self.repo
            .list_cards(principal.org_id, space_id, binding_id, bounded)
            .await
    }

    /// Purges all channel bindings (and cascaded cards/nonces) owned by a space.
    pub async fn delete_space_channels(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        self.repo.delete_space_channels(org_id, space_id).await
    }

    /// Issues an interactive IM approval card (`imcard`) with a compact 24-char (`<= 32` bytes)
    /// `callback_token` in `Sent` status.
    pub async fn issue_im_card(
        &self,
        principal: &Principal,
        req: SendChannelImCardRequest,
    ) -> Result<ChannelImCardSummary, AppError> {
        let binding = self
            .repo
            .get_binding(principal.org_id, req.binding_id)
            .await?
            .ok_or_else(|| {
                AppError::NotFound(format!("channel binding '{}' not found", req.binding_id))
            })?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), binding.summary.space_id)
            .await?;

        if !binding.summary.enabled {
            return Err(AppError::Conflict(format!(
                "channel binding '{}' is disabled",
                req.binding_id
            )));
        }

        let title = validate_card_title(&req.title)?;
        let summary = validate_card_summary(&req.summary)?;
        let ttl_secs = validate_card_ttl(req.ttl_secs)?;
        let callback_token = generate_callback_token();
        let expires_at = Utc::now() + Duration::seconds(ttl_secs);

        self.repo
            .insert_card(InsertCardParams {
                id: ChannelCardId::new(),
                org_id: principal.org_id,
                space_id: binding.summary.space_id,
                binding_id: binding.summary.id,
                approval_id: req.approval_id,
                callback_token: &callback_token,
                title: &title,
                summary: &summary,
                expires_at,
            })
            .await
    }

    /// Verifies and resolves a signed interactive IM card callback.
    ///
    /// Enforces `callback_token <= 32B`, card existence and `Sent` state, card expiration,
    /// `±300s` timestamp skew, constant-time HMAC-SHA256 verification against the Vault-stored
    /// signing secret, and atomic `(binding_id, nonce)` replay protection.
    pub async fn verify_and_resolve_card_callback(
        &self,
        org_id: OrgId,
        req: ChannelImCardCallbackRequest,
    ) -> Result<ChannelImCardCallbackResponse, AppError> {
        let callback_token = validate_callback_token(&req.callback_token)?;
        let nonce = validate_nonce(&req.nonce)?;
        let actor_external_id = validate_actor_external_id(&req.actor_external_id)?;

        let card = self
            .repo
            .get_card_by_token(org_id, &callback_token)
            .await?
            .ok_or_else(|| AppError::NotFound("channel IM card not found".into()))?;

        let binding = self
            .repo
            .get_binding(org_id, card.binding_id)
            .await?
            .ok_or_else(|| AppError::NotFound("channel binding not found".into()))?;

        if !binding.summary.enabled {
            return Err(AppError::Forbidden("channel binding is disabled".into()));
        }

        if card.status != ChannelCardStatus::Sent {
            return Err(AppError::Conflict(format!(
                "channel IM card is already in '{}' state",
                card.status
            )));
        }

        let now = Utc::now();
        if now > card.expires_at {
            let _ = self.repo.mark_card_expired(org_id, card.id).await;
            return Err(AppError::Unauthorized("channel IM card has expired".into()));
        }

        let skew = (now.timestamp() - req.timestamp).abs();
        if skew > MAX_TIMESTAMP_SKEW_SECS {
            return Err(AppError::Unauthorized(format!(
                "callback timestamp skew ({skew}s) exceeds ±{MAX_TIMESTAMP_SKEW_SECS}s"
            )));
        }

        let secret_id = binding.signing_secret_id.ok_or_else(|| {
            AppError::Unauthorized("channel binding has no signing secret configured".into())
        })?;
        let secret_bytes = self.secrets.get_secret_plaintext(org_id, secret_id).await?;

        let sig_ok = verify_card_callback_signature(
            &secret_bytes,
            &callback_token,
            req.decision,
            req.timestamp,
            &nonce,
            &actor_external_id,
            &req.signature,
        )?;
        if !sig_ok {
            return Err(AppError::Unauthorized("invalid callback signature".into()));
        }

        let fresh_nonce = self
            .repo
            .record_callback_nonce(binding.summary.id, org_id, card.space_id, &nonce)
            .await?;
        if !fresh_nonce {
            return Err(AppError::Unauthorized("replayed callback nonce".into()));
        }

        let next_status = match req.decision {
            ApprovalDecision::Approve => ChannelCardStatus::Approved,
            ApprovalDecision::Reject => ChannelCardStatus::Rejected,
        };
        let resolved_card = self
            .repo
            .resolve_card(org_id, card.id, next_status)
            .await?
            .ok_or_else(|| {
                AppError::Conflict("channel IM card was already resolved concurrently".into())
            })?;

        Ok(ChannelImCardCallbackResponse {
            approval_id: resolved_card.approval_id,
            card: resolved_card,
            decision: req.decision,
            verified: true,
        })
    }

    /// Verifies a signed vendor-agnostic inbound webhook message from an external IM bridge.
    ///
    /// Enforces binding existence and enabled state, `±300s` timestamp skew, constant-time
    /// HMAC-SHA256 signature verification against the Vault-stored signing secret, and atomic
    /// `(binding_id, nonce)` replay protection.
    pub async fn verify_inbound_webhook(
        &self,
        org_id: OrgId,
        req: InboundWebhookRequest,
    ) -> Result<InboundWebhookResponse, AppError> {
        let nonce = validate_nonce(&req.nonce)?;
        let message = validate_inbound_message(req.message)?;

        let binding = self
            .repo
            .get_binding(org_id, message.channel_id)
            .await?
            .ok_or_else(|| {
                AppError::NotFound(format!(
                    "channel binding '{}' not found",
                    message.channel_id
                ))
            })?;

        if !binding.summary.enabled {
            return Err(AppError::Forbidden("channel binding is disabled".into()));
        }

        if message.external_chat_id != binding.summary.external_chat_id {
            return Err(AppError::Unauthorized(
                "inbound message external_chat_id does not match channel binding".into(),
            ));
        }

        let now_ts = Utc::now().timestamp();
        verify_timestamp_window(req.timestamp, now_ts, MAX_TIMESTAMP_SKEW_SECS)?;

        let secret_id = binding.signing_secret_id.ok_or_else(|| {
            AppError::Unauthorized("channel binding has no signing secret configured".into())
        })?;
        let secret_bytes = self.secrets.get_secret_plaintext(org_id, secret_id).await?;

        let sig_ok = verify_inbound_message_signature(
            &secret_bytes,
            &message,
            req.timestamp,
            &nonce,
            &req.signature,
        )?;
        if !sig_ok {
            return Err(AppError::Unauthorized("invalid webhook signature".into()));
        }

        let fresh_nonce = self
            .repo
            .record_callback_nonce(binding.summary.id, org_id, binding.summary.space_id, &nonce)
            .await?;
        if !fresh_nonce {
            return Err(AppError::Unauthorized("replayed webhook nonce".into()));
        }

        Ok(InboundWebhookResponse {
            accepted: true,
            verified: true,
            channel_id: binding.summary.id,
            space_id: binding.summary.space_id,
            conversation_id: binding.summary.conversation_id,
            message,
        })
    }

    /// Issues and signs a standardized [`OutboundApprovalCard`] for external IM delivery.
    ///
    /// Requires the target channel binding to be enabled and have a Vault-encrypted
    /// `signing_secret` configured so downstream bridges can verify kernel authenticity.
    pub async fn dispatch_approval_notification(
        &self,
        principal: &Principal,
        req: DispatchApprovalNotificationRequest,
        fallback_title: &str,
        fallback_summary: &str,
    ) -> Result<OutboundApprovalCard, AppError> {
        let binding = self
            .repo
            .get_binding(principal.org_id, req.channel_id)
            .await?
            .ok_or_else(|| {
                AppError::NotFound(format!("channel binding '{}' not found", req.channel_id))
            })?;
        self.repo
            .ensure_space_access(Self::scope_for(principal), binding.summary.space_id)
            .await?;

        if !binding.summary.enabled {
            return Err(AppError::Conflict(format!(
                "channel binding '{}' is disabled",
                req.channel_id
            )));
        }

        let secret_id = binding.signing_secret_id.ok_or_else(|| {
            AppError::Conflict(
                "channel binding must configure a signing_secret before dispatching signed approval notifications"
                    .into(),
            )
        })?;
        let secret_bytes = self
            .secrets
            .get_secret_plaintext(principal.org_id, secret_id)
            .await?;

        let raw_title = req.title.as_deref().unwrap_or(fallback_title);
        let raw_summary = req.summary.as_deref().unwrap_or(fallback_summary);
        let title = validate_card_title(raw_title)?;
        let summary = validate_card_summary(raw_summary)?;
        let ttl_secs = validate_card_ttl(req.ttl_secs)?;
        let callback_token = generate_callback_token();
        let now = Utc::now();
        let expires_at = now + Duration::seconds(ttl_secs);

        let card = self
            .repo
            .insert_card(InsertCardParams {
                id: ChannelCardId::new(),
                org_id: principal.org_id,
                space_id: binding.summary.space_id,
                binding_id: binding.summary.id,
                approval_id: req.approval_id,
                callback_token: &callback_token,
                title: &title,
                summary: &summary,
                expires_at,
            })
            .await?;

        let signed_timestamp = now.timestamp();
        let callback_signature = sign_outbound_approval_card(
            &secret_bytes,
            binding.summary.id,
            card.approval_id,
            &card.callback_token,
            card.expires_at.timestamp(),
            signed_timestamp,
        )?;
        let rendered_markdown = render_outbound_approval_markdown(
            &card.title,
            &card.summary,
            card.approval_id,
            card.expires_at,
        );

        Ok(OutboundApprovalCard {
            card_id: card.id,
            channel_id: binding.summary.id,
            space_id: binding.summary.space_id,
            approval_id: card.approval_id,
            provider_kind: binding.summary.provider_kind,
            external_chat_id: binding.summary.external_chat_id,
            title: card.title,
            summary: card.summary,
            rendered_markdown,
            action_token: card.callback_token,
            available_actions: default_outbound_approval_actions(),
            expires_at: card.expires_at,
            signed_timestamp,
            callback_signature,
        })
    }

    /// Verifies and applies a standardized [`ApprovalCallbackRequest`] (`approve` / `reject` /
    /// `comment`) with constant-time HMAC-SHA256 verification, `±300s` timestamp skew check,
    /// cross-channel/cross-approval binding checks, and atomic nonce replay protection.
    pub async fn verify_and_resolve_approval_callback(
        &self,
        org_id: OrgId,
        req: ApprovalCallbackRequest,
    ) -> Result<ApprovalCallbackOutcome, AppError> {
        let nonce = validate_nonce(&req.nonce)?;
        let mut action = req.action;
        action.callback_token = validate_callback_token(&action.callback_token)?;
        action.actor_external_id = validate_actor_external_id(&action.actor_external_id)?;
        action.comment = validate_callback_comment(action.action, action.comment.as_deref())?;

        let card = self
            .repo
            .get_card_by_token(org_id, &action.callback_token)
            .await?
            .ok_or_else(|| AppError::NotFound("channel IM card not found".into()))?;

        if card.binding_id != action.channel_id {
            return Err(AppError::Unauthorized(
                "approval callback channel_id does not match issued card".into(),
            ));
        }
        if card.approval_id != action.approval_id {
            return Err(AppError::Unauthorized(
                "approval callback approval_id does not match issued card".into(),
            ));
        }

        let binding = self
            .repo
            .get_binding(org_id, card.binding_id)
            .await?
            .ok_or_else(|| AppError::NotFound("channel binding not found".into()))?;

        if !binding.summary.enabled {
            return Err(AppError::Forbidden("channel binding is disabled".into()));
        }

        if card.status != ChannelCardStatus::Sent {
            return Err(AppError::Conflict(format!(
                "channel IM card is already in '{}' state",
                card.status
            )));
        }

        let now = Utc::now();
        if now > card.expires_at {
            let _ = self.repo.mark_card_expired(org_id, card.id).await;
            return Err(AppError::Unauthorized("channel IM card has expired".into()));
        }

        verify_timestamp_window(req.timestamp, now.timestamp(), MAX_TIMESTAMP_SKEW_SECS)?;

        let secret_id = binding.signing_secret_id.ok_or_else(|| {
            AppError::Unauthorized("channel binding has no signing secret configured".into())
        })?;
        let secret_bytes = self.secrets.get_secret_plaintext(org_id, secret_id).await?;

        let sig_ok = verify_approval_callback_action_signature(
            &secret_bytes,
            &action,
            req.timestamp,
            &nonce,
            &req.signature,
        )?;
        if !sig_ok {
            return Err(AppError::Unauthorized("invalid callback signature".into()));
        }

        let fresh_nonce = self
            .repo
            .record_callback_nonce(binding.summary.id, org_id, card.space_id, &nonce)
            .await?;
        if !fresh_nonce {
            return Err(AppError::Unauthorized("replayed callback nonce".into()));
        }

        let (updated_card, resolved_decision) = match action.action {
            ApprovalActionKind::Approve => {
                let resolved = self
                    .repo
                    .resolve_card(org_id, card.id, ChannelCardStatus::Approved)
                    .await?
                    .ok_or_else(|| {
                        AppError::Conflict(
                            "channel IM card was already resolved concurrently".into(),
                        )
                    })?;
                (resolved, Some(ApprovalDecision::Approve))
            }
            ApprovalActionKind::Reject => {
                let resolved = self
                    .repo
                    .resolve_card(org_id, card.id, ChannelCardStatus::Rejected)
                    .await?
                    .ok_or_else(|| {
                        AppError::Conflict(
                            "channel IM card was already resolved concurrently".into(),
                        )
                    })?;
                (resolved, Some(ApprovalDecision::Reject))
            }
            ApprovalActionKind::Comment => (card, None),
        };

        Ok(ApprovalCallbackOutcome {
            card: updated_card,
            action,
            verified: true,
            resolved_decision,
        })
    }
}
