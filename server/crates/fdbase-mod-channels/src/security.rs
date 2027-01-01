//! Cryptographic signing, constant-time HMAC-SHA256 verification, timestamp skew windowing,
//! and replay-nonce guardrails for external IM webhooks and HITL approval callbacks.

use std::collections::HashMap;
use std::sync::Mutex;

use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, ApprovalId, ChannelBindingId};
use hmac::{Hmac, Mac};
use sha2::Sha256;

use crate::domain::{MAX_TIMESTAMP_SKEW_SECS, constant_time_eq, validate_nonce};
use crate::protocol::{ApprovalActionKind, ApprovalCallbackAction, InboundMessage};

type HmacSha256 = Hmac<Sha256>;

/// Computes a lowercase hex HMAC-SHA256 digest over arbitrary payload bytes.
pub fn sign_hmac_sha256_hex(secret: &[u8], payload: &[u8]) -> Result<String, AppError> {
    if secret.is_empty() {
        return Err(AppError::Unauthorized(
            "signing secret must not be empty".into(),
        ));
    }
    let mut mac = HmacSha256::new_from_slice(secret)
        .map_err(|err| AppError::Internal(format!("failed to initialize HMAC-SHA256: {err}")))?;
    mac.update(payload);
    Ok(hex::encode(mac.finalize().into_bytes()))
}

/// Verifies a hex HMAC-SHA256 digest in constant time.
///
/// Accepts either a raw 64-char hex digest or a `"sha256=<hex>"` / `"SHA256=<hex>"` prefixed value.
pub fn verify_hmac_sha256_hex(
    secret: &[u8],
    payload: &[u8],
    provided_signature: &str,
) -> Result<bool, AppError> {
    let expected = sign_hmac_sha256_hex(secret, payload)?;
    let trimmed = provided_signature.trim();
    let normalized = trimmed
        .strip_prefix("sha256=")
        .or_else(|| trimmed.strip_prefix("SHA256="))
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    Ok(constant_time_eq(expected.as_bytes(), normalized.as_bytes()))
}

/// Validates that `timestamp` falls within `±max_skew_secs` of `now_timestamp`.
pub fn verify_timestamp_window(
    timestamp: i64,
    now_timestamp: i64,
    max_skew_secs: i64,
) -> Result<(), AppError> {
    let skew = now_timestamp.abs_diff(timestamp);
    let max_skew = u64::try_from(max_skew_secs.max(0)).unwrap_or(0);
    if skew > max_skew {
        return Err(AppError::Unauthorized(format!(
            "callback timestamp skew ({skew}s) exceeds ±{max_skew}s"
        )));
    }
    Ok(())
}

/// Canonical signing payload for an [`InboundMessage`] webhook delivery.
#[must_use]
pub fn canonical_inbound_payload(message: &InboundMessage, timestamp: i64, nonce: &str) -> String {
    format!(
        "v1:inbound:{}:{}:{}:{}:{timestamp}:{nonce}:{}",
        message.channel_id,
        message.external_chat_id.trim(),
        message.external_message_id.trim(),
        message.actor_external_id.trim(),
        message.text.trim(),
    )
}

/// Signs an [`InboundMessage`] webhook request using HMAC-SHA256.
pub fn sign_inbound_message(
    secret: &[u8],
    message: &InboundMessage,
    timestamp: i64,
    nonce: &str,
) -> Result<String, AppError> {
    let payload = canonical_inbound_payload(message, timestamp, nonce);
    sign_hmac_sha256_hex(secret, payload.as_bytes())
}

/// Verifies an [`InboundMessage`] webhook signature in constant time.
pub fn verify_inbound_message_signature(
    secret: &[u8],
    message: &InboundMessage,
    timestamp: i64,
    nonce: &str,
    provided_signature: &str,
) -> Result<bool, AppError> {
    let payload = canonical_inbound_payload(message, timestamp, nonce);
    verify_hmac_sha256_hex(secret, payload.as_bytes(), provided_signature)
}

/// Canonical signing payload for an [`ApprovalCallbackAction`] callback.
#[must_use]
pub fn canonical_approval_callback_payload(
    action: &ApprovalCallbackAction,
    timestamp: i64,
    nonce: &str,
) -> String {
    let comment = action.comment.as_deref().map(str::trim).unwrap_or("");
    format!(
        "v1:approval_callback:{}:{}:{}:{}:{}:{timestamp}:{nonce}:{comment}",
        action.channel_id,
        action.approval_id,
        action.callback_token.trim(),
        action.action.as_str(),
        action.actor_external_id.trim(),
    )
}

/// Signs an [`ApprovalCallbackAction`] payload using HMAC-SHA256.
pub fn sign_approval_callback_action(
    secret: &[u8],
    action: &ApprovalCallbackAction,
    timestamp: i64,
    nonce: &str,
) -> Result<String, AppError> {
    let payload = canonical_approval_callback_payload(action, timestamp, nonce);
    sign_hmac_sha256_hex(secret, payload.as_bytes())
}

/// Verifies an [`ApprovalCallbackAction`] signature in constant time.
pub fn verify_approval_callback_action_signature(
    secret: &[u8],
    action: &ApprovalCallbackAction,
    timestamp: i64,
    nonce: &str,
    provided_signature: &str,
) -> Result<bool, AppError> {
    let payload = canonical_approval_callback_payload(action, timestamp, nonce);
    verify_hmac_sha256_hex(secret, payload.as_bytes(), provided_signature)
}

/// Canonical signing payload for an outbound approval notification card.
#[must_use]
pub fn canonical_outbound_card_payload(
    channel_id: ChannelBindingId,
    approval_id: ApprovalId,
    action_token: &str,
    expires_at_ts: i64,
    signed_timestamp: i64,
) -> String {
    format!(
        "v1:outbound_card:{channel_id}:{approval_id}:{action_token}:{expires_at_ts}:{signed_timestamp}"
    )
}

/// Signs an outbound approval notification card so external bridges can verify kernel origin.
pub fn sign_outbound_approval_card(
    secret: &[u8],
    channel_id: ChannelBindingId,
    approval_id: ApprovalId,
    action_token: &str,
    expires_at_ts: i64,
    signed_timestamp: i64,
) -> Result<String, AppError> {
    let payload = canonical_outbound_card_payload(
        channel_id,
        approval_id,
        action_token,
        expires_at_ts,
        signed_timestamp,
    );
    sign_hmac_sha256_hex(secret, payload.as_bytes())
}

/// Verifies an outbound approval notification card signature in constant time.
pub fn verify_outbound_approval_card_signature(
    secret: &[u8],
    channel_id: ChannelBindingId,
    approval_id: ApprovalId,
    action_token: &str,
    expires_at_ts: i64,
    signed_timestamp: i64,
    provided_signature: &str,
) -> Result<bool, AppError> {
    let payload = canonical_outbound_card_payload(
        channel_id,
        approval_id,
        action_token,
        expires_at_ts,
        signed_timestamp,
    );
    verify_hmac_sha256_hex(secret, payload.as_bytes(), provided_signature)
}

/// Thread-safe in-memory nonce replay guard with automatic TTL eviction.
///
/// Complements PostgreSQL `channel_callback_nonces` persistence for fast local verification and
/// unit-testable anti-replay guarantees.
#[derive(Debug)]
pub struct ReplayNonceGuard {
    window_secs: i64,
    entries: Mutex<HashMap<(ChannelBindingId, String), i64>>,
}

impl Default for ReplayNonceGuard {
    fn default() -> Self {
        Self::new(MAX_TIMESTAMP_SKEW_SECS)
    }
}

impl ReplayNonceGuard {
    /// Creates a replay guard retaining seen nonces for at least `window_secs` seconds.
    #[must_use]
    pub fn new(window_secs: i64) -> Self {
        Self {
            window_secs: window_secs.max(1),
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Checks and records `(channel_id, nonce)` atomically.
    ///
    /// Evicts entries older than `window_secs` relative to `now_timestamp` and rejects duplicates
    /// with [`AppError::Unauthorized`].
    pub fn check_and_record(
        &self,
        channel_id: ChannelBindingId,
        raw_nonce: &str,
        now_timestamp: i64,
    ) -> Result<(), AppError> {
        let nonce = validate_nonce(raw_nonce)?;
        let mut guard = self.entries.locked();

        let cutoff = now_timestamp.saturating_sub(self.window_secs);
        guard.retain(|_, seen_at| *seen_at >= cutoff);

        let key = (channel_id, nonce);
        if guard.contains_key(&key) {
            return Err(AppError::Unauthorized("replayed callback nonce".into()));
        }
        guard.insert(key, now_timestamp);
        Ok(())
    }

    /// Performs full verification for an [`ApprovalCallbackAction`]: timestamp window,
    /// constant-time HMAC-SHA256 signature, and nonce replay check.
    pub fn verify_approval_callback(
        &self,
        secret: &[u8],
        action: &ApprovalCallbackAction,
        timestamp: i64,
        nonce: &str,
        signature: &str,
        now_timestamp: i64,
    ) -> Result<(), AppError> {
        verify_timestamp_window(timestamp, now_timestamp, self.window_secs)?;
        let sig_ok =
            verify_approval_callback_action_signature(secret, action, timestamp, nonce, signature)?;
        if !sig_ok {
            return Err(AppError::Unauthorized("invalid callback signature".into()));
        }
        self.check_and_record(action.channel_id, nonce, now_timestamp)?;
        Ok(())
    }

    /// Performs full verification for an [`InboundMessage`]: timestamp window,
    /// constant-time HMAC-SHA256 signature, and nonce replay check.
    pub fn verify_inbound_message(
        &self,
        secret: &[u8],
        message: &InboundMessage,
        timestamp: i64,
        nonce: &str,
        signature: &str,
        now_timestamp: i64,
    ) -> Result<(), AppError> {
        verify_timestamp_window(timestamp, now_timestamp, self.window_secs)?;
        let sig_ok =
            verify_inbound_message_signature(secret, message, timestamp, nonce, signature)?;
        if !sig_ok {
            return Err(AppError::Unauthorized("invalid webhook signature".into()));
        }
        self.check_and_record(message.channel_id, nonce, now_timestamp)?;
        Ok(())
    }
}

/// Helper returning all standard interactive actions exposed on an outbound approval card.
#[must_use]
pub fn default_outbound_approval_actions() -> Vec<ApprovalActionKind> {
    vec![
        ApprovalActionKind::Approve,
        ApprovalActionKind::Reject,
        ApprovalActionKind::Comment,
    ]
}
