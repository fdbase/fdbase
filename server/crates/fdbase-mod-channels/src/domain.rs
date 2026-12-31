//! Pure domain validation and HMAC-SHA256 signing helpers for `fdbase-mod-channels`.

use fdbase_proto::{AppError, ApprovalDecision};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

/// Strict upper bound on `callback_token` byte length (32 bytes).
pub const MAX_CALLBACK_TOKEN_BYTES: usize = 32;

/// Generated hex `callback_token` byte length (12 random bytes => 24 lowercase hex chars).
pub const GENERATED_CALLBACK_TOKEN_LEN: usize = 24;

/// Maximum allowed absolute clock skew for signed IM card callbacks (5 minutes).
pub const MAX_TIMESTAMP_SKEW_SECS: i64 = 300;

/// Default IM approval card TTL in seconds (1 hour).
pub const DEFAULT_CARD_TTL_SECS: i64 = 3600;

/// Maximum allowed IM approval card TTL in seconds (7 days).
pub const MAX_CARD_TTL_SECS: i64 = 7 * 86_400;

/// Maximum allowed channel binding display name length in characters.
pub const MAX_DISPLAY_NAME_LEN: usize = 128;

/// Maximum allowed external chat identifier length in bytes.
pub const MAX_EXTERNAL_CHAT_ID_LEN: usize = 256;

/// Maximum allowed IM card title length in characters.
pub const MAX_CARD_TITLE_LEN: usize = 200;

/// Maximum allowed IM card summary length in characters.
pub const MAX_CARD_SUMMARY_LEN: usize = 2000;

/// Maximum allowed callback nonce length in bytes.
pub const MAX_NONCE_LEN: usize = 128;

/// Maximum allowed external actor ID length in bytes.
pub const MAX_ACTOR_EXTERNAL_ID_LEN: usize = 256;

/// Validates and trims a channel binding display name.
pub fn validate_display_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "channel display_name must not be empty".into(),
        ));
    }
    if trimmed.chars().count() > MAX_DISPLAY_NAME_LEN {
        return Err(AppError::BadRequest(format!(
            "channel display_name exceeds {MAX_DISPLAY_NAME_LEN} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims an external chat identifier.
pub fn validate_external_chat_id(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "external_chat_id must not be empty".into(),
        ));
    }
    if trimmed.len() > MAX_EXTERNAL_CHAT_ID_LEN {
        return Err(AppError::BadRequest(format!(
            "external_chat_id exceeds {MAX_EXTERNAL_CHAT_ID_LEN} bytes"
        )));
    }
    Ok(trimmed.to_string())
}

/// Strictly validates a `callback_token`: must be non-empty and `<= 32` bytes.
pub fn validate_callback_token(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "callback_token must not be empty".into(),
        ));
    }
    if trimmed.len() > MAX_CALLBACK_TOKEN_BYTES {
        return Err(AppError::BadRequest(format!(
            "callback_token exceeds {MAX_CALLBACK_TOKEN_BYTES} bytes"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims a callback replay-protection nonce.
pub fn validate_nonce(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("nonce must not be empty".into()));
    }
    if trimmed.len() > MAX_NONCE_LEN {
        return Err(AppError::BadRequest(format!(
            "nonce exceeds {MAX_NONCE_LEN} bytes"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims an external actor identifier.
pub fn validate_actor_external_id(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "actor_external_id must not be empty".into(),
        ));
    }
    if trimmed.len() > MAX_ACTOR_EXTERNAL_ID_LEN {
        return Err(AppError::BadRequest(format!(
            "actor_external_id exceeds {MAX_ACTOR_EXTERNAL_ID_LEN} bytes"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims an IM card title.
pub fn validate_card_title(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("card title must not be empty".into()));
    }
    if trimmed.chars().count() > MAX_CARD_TITLE_LEN {
        return Err(AppError::BadRequest(format!(
            "card title exceeds {MAX_CARD_TITLE_LEN} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims an IM card summary.
pub fn validate_card_summary(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "card summary must not be empty".into(),
        ));
    }
    if trimmed.chars().count() > MAX_CARD_SUMMARY_LEN {
        return Err(AppError::BadRequest(format!(
            "card summary exceeds {MAX_CARD_SUMMARY_LEN} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates an optional IM card TTL in seconds (`1..=MAX_CARD_TTL_SECS`).
pub fn validate_card_ttl(ttl_secs: Option<i64>) -> Result<i64, AppError> {
    let ttl = ttl_secs.unwrap_or(DEFAULT_CARD_TTL_SECS);
    if !(1..=MAX_CARD_TTL_SECS).contains(&ttl) {
        return Err(AppError::BadRequest(format!(
            "ttl_secs must be between 1 and {MAX_CARD_TTL_SECS}"
        )));
    }
    Ok(ttl)
}

/// Generates a compact 24-character (`<= 32` bytes) lowercase hex callback token.
#[must_use]
pub fn generate_callback_token() -> String {
    let id = Uuid::new_v4();
    let bytes = id.as_bytes();
    hex::encode(&bytes[..12])
}

/// Constant-time byte-slice comparison to prevent signature timing side channels.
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

/// Computes the canonical HMAC-SHA256 hex signature for an interactive IM card callback.
pub fn sign_card_callback(
    secret: &[u8],
    callback_token: &str,
    decision: ApprovalDecision,
    timestamp: i64,
    nonce: &str,
    actor_external_id: &str,
) -> Result<String, AppError> {
    let mut mac = HmacSha256::new_from_slice(secret)
        .map_err(|err| AppError::Internal(format!("failed to initialize HMAC-SHA256: {err}")))?;
    let payload = format!(
        "v1:{callback_token}:{}:{timestamp}:{nonce}:{actor_external_id}",
        decision.as_str()
    );
    mac.update(payload.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

/// Verifies an interactive IM card callback signature in constant time.
///
/// Accepts either a raw 64-char hex digest or a `"sha256=<hex>"` prefixed value.
pub fn verify_card_callback_signature(
    secret: &[u8],
    callback_token: &str,
    decision: ApprovalDecision,
    timestamp: i64,
    nonce: &str,
    actor_external_id: &str,
    provided_signature: &str,
) -> Result<bool, AppError> {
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
