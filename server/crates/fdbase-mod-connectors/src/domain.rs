//! Pure domain validation and antiloop helpers for `fdbase-mod-connectors`.

use fdbase_proto::{AppError, ConnectorId};
use sha2::{Digest, Sha256};

/// Canonical self-origin marker emitted on FDBase outbound writebacks.
pub const ANTILOOP_ORIGIN_FDBASE: &str = "fdbase";

/// Minimum allowed rate limit in requests per minute.
pub const MIN_RATE_LIMIT_RPM: i32 = 1;

/// Maximum allowed rate limit in requests per minute.
pub const MAX_RATE_LIMIT_RPM: i32 = 6000;

/// Default connector rate limit in requests per minute.
pub const DEFAULT_RATE_LIMIT_RPM: i32 = 60;

/// Maximum allowed connector name length in characters.
pub const MAX_NAME_LEN: usize = 128;

/// Maximum allowed connector kind length in characters.
pub const MAX_CONNECTOR_KIND_LEN: usize = 64;

/// Maximum allowed plugin ID length in characters.
pub const MAX_PLUGIN_ID_LEN: usize = 128;

/// Maximum allowed idempotency key length in bytes.
pub const MAX_IDEMPOTENCY_KEY_LEN: usize = 128;

/// Maximum allowed target external ID length in bytes.
pub const MAX_TARGET_EXTERNAL_ID_LEN: usize = 256;

/// Validates and trims a connector display name.
pub fn validate_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "connector name must not be empty".into(),
        ));
    }
    if trimmed.chars().count() > MAX_NAME_LEN {
        return Err(AppError::BadRequest(format!(
            "connector name exceeds {MAX_NAME_LEN} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and normalizes a connector kind identifier.
pub fn validate_connector_kind(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "connector_kind must not be empty".into(),
        ));
    }
    if trimmed.chars().count() > MAX_CONNECTOR_KIND_LEN {
        return Err(AppError::BadRequest(format!(
            "connector_kind exceeds {MAX_CONNECTOR_KIND_LEN} characters"
        )));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return Err(AppError::BadRequest(
            "connector_kind may only contain ASCII letters, digits, '_', '-', or '.'".into(),
        ));
    }
    Ok(trimmed.to_ascii_lowercase())
}

/// Validates and trims a connector plugin identifier.
pub fn validate_plugin_id(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("plugin_id must not be empty".into()));
    }
    if trimmed.chars().count() > MAX_PLUGIN_ID_LEN {
        return Err(AppError::BadRequest(format!(
            "plugin_id exceeds {MAX_PLUGIN_ID_LEN} characters"
        )));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        return Err(AppError::BadRequest(
            "plugin_id may only contain ASCII letters, digits, '_', '-', or '.'".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims a sync or writeback idempotency key.
pub fn validate_idempotency_key(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "idempotency_key must not be empty".into(),
        ));
    }
    if trimmed.len() > MAX_IDEMPOTENCY_KEY_LEN {
        return Err(AppError::BadRequest(format!(
            "idempotency_key exceeds {MAX_IDEMPOTENCY_KEY_LEN} bytes"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and trims a target external entity identifier for writebacks.
pub fn validate_target_external_id(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "target_external_id must not be empty".into(),
        ));
    }
    if trimmed.len() > MAX_TARGET_EXTERNAL_ID_LEN {
        return Err(AppError::BadRequest(format!(
            "target_external_id exceeds {MAX_TARGET_EXTERNAL_ID_LEN} bytes"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates `rate_limit_rpm` is within `1..=6000`.
pub fn validate_rate_limit_rpm(rpm: i32) -> Result<i32, AppError> {
    if !(MIN_RATE_LIMIT_RPM..=MAX_RATE_LIMIT_RPM).contains(&rpm) {
        return Err(AppError::BadRequest(format!(
            "rate_limit_rpm must be between {MIN_RATE_LIMIT_RPM} and {MAX_RATE_LIMIT_RPM}"
        )));
    }
    Ok(rpm)
}

/// Returns `true` when `origin_echo` identifies an FDBase-originated writeback echo.
///
/// Matches `"fdbase"`, `"origin_echo"`, or any `"fdbase:*"` prefixed token
/// (case-insensitive, trimmed).
#[must_use]
pub fn is_self_origin_echo(origin_echo: Option<&str>) -> bool {
    let Some(raw) = origin_echo else {
        return false;
    };
    let normalized = raw.trim().to_ascii_lowercase();
    normalized == ANTILOOP_ORIGIN_FDBASE
        || normalized == "origin_echo"
        || normalized.starts_with("fdbase:")
}

/// Computes a deterministic, FDBase-prefixed antiloop echo token for an outbound writeback.
#[must_use]
pub fn compute_echo_token(
    connector_id: ConnectorId,
    idempotency_key: &str,
    target_external_id: &str,
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"fdbase-connector-echo-v1:");
    hasher.update(connector_id.as_uuid().as_bytes());
    hasher.update([0u8]);
    hasher.update(idempotency_key.trim().as_bytes());
    hasher.update([0u8]);
    hasher.update(target_external_id.trim().as_bytes());
    let digest = hex::encode(hasher.finalize());
    let short = &digest[..32];
    format!("{ANTILOOP_ORIGIN_FDBASE}:{short}")
}
