//! `OutboundApprovalCard` model and `core.channels`-compatible HMAC-SHA256 callback signing.

use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;
use thiserror::Error;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

/// Strict upper bound on `callback_token` byte length matching `core.channels` (32 bytes).
pub const MAX_CALLBACK_TOKEN_BYTES: usize = 32;

/// Errors raised when validating approval cards or signing/verifying callbacks.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum CardError {
    #[error("invalid callback_token: {0}")]
    InvalidCallbackToken(&'static str),

    #[error("invalid approval card field '{0}': {1}")]
    InvalidCardField(&'static str, &'static str),

    #[error("signing secret must not be empty")]
    EmptySigningSecret,

    #[error("failed to initialize HMAC-SHA256: {0}")]
    Crypto(String),
}

/// Binary HITL approval decision aligned with `fdbase_proto::ApprovalDecision`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecision {
    Approve,
    Reject,
}

impl ApprovalDecision {
    /// Canonical lowercase wire representation used in HMAC-SHA256 payloads.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::Reject => "reject",
        }
    }

    /// Parses a decision token from an IM button callback payload.
    pub fn parse(raw: &str) -> Result<Self, CardError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "approve" | "approved" | "ok" | "yes" => Ok(Self::Approve),
            "reject" | "rejected" | "deny" | "no" => Ok(Self::Reject),
            _ => Err(CardError::InvalidCardField(
                "decision",
                "expected 'approve' or 'reject'",
            )),
        }
    }
}

/// Outbound HITL approval card emitted by FDBase `core.channels`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OutboundApprovalCard {
    pub approval_id: String,
    pub callback_token: String,
    #[serde(default)]
    pub space_id: String,
    pub external_chat_id: String,
    pub title: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requester: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub risk_level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub metadata: Value,
}

impl OutboundApprovalCard {
    /// Validates required fields and the `<= 32B` `callback_token` constraint.
    pub fn validate(&self) -> Result<(), CardError> {
        validate_callback_token(&self.callback_token)?;
        if self.approval_id.trim().is_empty() {
            return Err(CardError::InvalidCardField(
                "approval_id",
                "must not be empty",
            ));
        }
        if self.external_chat_id.trim().is_empty() {
            return Err(CardError::InvalidCardField(
                "external_chat_id",
                "must not be empty",
            ));
        }
        if self.title.trim().is_empty() {
            return Err(CardError::InvalidCardField("title", "must not be empty"));
        }
        if self.summary.trim().is_empty() {
            return Err(CardError::InvalidCardField("summary", "must not be empty"));
        }
        Ok(())
    }
}

/// Signed callback payload sent back to FDBase `core.channels`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignedApprovalCallback {
    pub callback_token: String,
    pub decision: ApprovalDecision,
    pub timestamp: i64,
    pub nonce: String,
    pub signature: String,
    pub actor_external_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

/// Validates that a `callback_token` is non-empty and within the 32-byte IM button budget.
pub fn validate_callback_token(raw: &str) -> Result<String, CardError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(CardError::InvalidCallbackToken("must not be empty"));
    }
    if trimmed.len() > MAX_CALLBACK_TOKEN_BYTES {
        return Err(CardError::InvalidCallbackToken("exceeds 32 bytes"));
    }
    if trimmed.contains(':') || trimmed.chars().any(char::is_whitespace) {
        return Err(CardError::InvalidCallbackToken(
            "must not contain ':' or whitespace",
        ));
    }
    Ok(trimmed.to_string())
}

/// Constant-time byte-slice equality check.
#[cfg(test)]
#[must_use]
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Computes the canonical `core.channels` HMAC-SHA256 hex signature:
/// `v1:{callback_token}:{decision}:{timestamp}:{nonce}:{actor_external_id}`.
pub fn sign_card_callback(
    secret: &[u8],
    callback_token: &str,
    decision: ApprovalDecision,
    timestamp: i64,
    nonce: &str,
    actor_external_id: &str,
) -> Result<String, CardError> {
    if secret.is_empty() {
        return Err(CardError::EmptySigningSecret);
    }
    let token = validate_callback_token(callback_token)?;
    let mut mac =
        HmacSha256::new_from_slice(secret).map_err(|err| CardError::Crypto(err.to_string()))?;
    let payload = format!(
        "v1:{token}:{}:{timestamp}:{nonce}:{actor_external_id}",
        decision.as_str()
    );
    mac.update(payload.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

/// Verifies a signed callback digest in constant time (accepts raw hex or `sha256=<hex>`).
#[cfg(test)]
pub fn verify_card_callback_signature(
    secret: &[u8],
    callback_token: &str,
    decision: ApprovalDecision,
    timestamp: i64,
    nonce: &str,
    actor_external_id: &str,
    provided_signature: &str,
) -> Result<bool, CardError> {
    let expected = sign_card_callback(
        secret,
        callback_token,
        decision,
        timestamp,
        nonce,
        actor_external_id,
    )?;
    let trimmed = provided_signature.trim();
    let normalized = trimmed
        .strip_prefix("sha256=")
        .or_else(|| trimmed.strip_prefix("SHA256="))
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    Ok(constant_time_eq(expected.as_bytes(), normalized.as_bytes()))
}

/// Constructs a freshly signed [`SignedApprovalCallback`] ready to send back to FDBase.
pub fn build_signed_callback(
    secret: &[u8],
    callback_token: &str,
    decision: ApprovalDecision,
    actor_external_id: &str,
    note: Option<String>,
    timestamp: i64,
    nonce: Option<String>,
) -> Result<SignedApprovalCallback, CardError> {
    let token = validate_callback_token(callback_token)?;
    let actor = actor_external_id.trim();
    if actor.is_empty() {
        return Err(CardError::InvalidCardField(
            "actor_external_id",
            "must not be empty",
        ));
    }
    let nonce_val = nonce
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| Uuid::new_v4().simple().to_string());
    let signature = sign_card_callback(secret, &token, decision, timestamp, &nonce_val, actor)?;
    Ok(SignedApprovalCallback {
        callback_token: token,
        decision,
        timestamp,
        nonce: nonce_val,
        signature,
        actor_external_id: actor.to_string(),
        note,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_signature_roundtrip_matches_core_channels_contract() -> Result<(), CardError> {
        let secret = b"im-bridge-shared-secret";
        let cb = build_signed_callback(
            secret,
            "a1b2c3d4e5f60718293a4b5c",
            ApprovalDecision::Approve,
            "telegram:123456",
            Some("LGTM".to_string()),
            1_750_000_000,
            Some("nonce-42".to_string()),
        )?;

        assert!(verify_card_callback_signature(
            secret,
            &cb.callback_token,
            cb.decision,
            cb.timestamp,
            &cb.nonce,
            &cb.actor_external_id,
            &cb.signature,
        )?);
        assert!(verify_card_callback_signature(
            secret,
            &cb.callback_token,
            cb.decision,
            cb.timestamp,
            &cb.nonce,
            &cb.actor_external_id,
            &format!("sha256={}", cb.signature),
        )?);
        assert!(!verify_card_callback_signature(
            secret,
            &cb.callback_token,
            ApprovalDecision::Reject,
            cb.timestamp,
            &cb.nonce,
            &cb.actor_external_id,
            &cb.signature,
        )?);
        Ok(())
    }

    #[test]
    fn oversized_callback_token_is_rejected() {
        let oversized = "x".repeat(MAX_CALLBACK_TOKEN_BYTES + 1);
        assert!(matches!(
            validate_callback_token(&oversized),
            Err(CardError::InvalidCallbackToken(_))
        ));
    }
}
