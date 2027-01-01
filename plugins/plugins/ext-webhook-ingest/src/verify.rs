//! Constant-time HMAC-SHA256 webhook signature verification, timestamp skew enforcement,
//! bounded nonce/delivery-id replay protection, and payload size capping.

use std::collections::{HashMap, VecDeque};

use hmac::{Hmac, Mac};
use sha2::Sha256;
use thiserror::Error;
use tokio::sync::Mutex;

type HmacSha256 = Hmac<Sha256>;

/// Maximum accepted inbound webhook body size (`2 MiB`).
pub const MAX_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;

/// Maximum permitted clock skew between `X-FDBase-Timestamp` and server UTC time (`±300s`).
pub const MAX_TIMESTAMP_SKEW_SECS: u64 = 300;

/// Default replay-cache retention window (`600s`, covering the full `±300s` skew window).
pub const DEFAULT_REPLAY_TTL_SECS: i64 = 600;

/// Default hard upper bound on entries retained in the replay-guard cache.
pub const DEFAULT_MAX_REPLAY_ENTRIES: usize = 10_000;

/// Canonical header names (matched case-insensitively).
pub const HEADER_SIGNATURE: &str = "x-fdbase-signature";
pub const HEADER_TIMESTAMP: &str = "x-fdbase-timestamp";
pub const HEADER_DELIVERY_ID: &str = "x-fdbase-delivery-id";
pub const HEADER_NONCE: &str = "x-fdbase-nonce";

const SIGNATURE_PREFIX: &str = "sha256=";
const MAX_DELIVERY_ID_LEN: usize = 128;

/// Failure reasons returned by [`WebhookVerifier`].
#[derive(Debug, Error, PartialEq, Eq)]
pub enum VerifyError {
    #[error("webhook signing secret is not configured")]
    MissingSecret,

    #[error("payload size {size} bytes exceeds limit of {max} bytes")]
    PayloadTooLarge { size: usize, max: usize },

    #[error("missing required webhook header '{0}'")]
    MissingHeader(&'static str),

    #[error("invalid webhook timestamp header '{0}': expected Unix epoch seconds")]
    InvalidTimestamp(String),

    #[error("webhook timestamp skew {skew_secs}s exceeds allowed ±{max_skew_secs}s window")]
    TimestampSkewExceeded { skew_secs: u64, max_skew_secs: u64 },

    #[error("invalid signature header format: expected 'sha256=<64-hex>'")]
    InvalidSignatureFormat,

    #[error("HMAC-SHA256 signature verification failed")]
    SignatureMismatch,

    #[error("invalid delivery-id/nonce '{0}'")]
    InvalidDeliveryId(String),

    #[error("replayed webhook delivery-id/nonce '{0}' rejected")]
    ReplayDetected(String),
}

impl VerifyError {
    /// Maps a verification failure to an appropriate HTTP status code.
    #[must_use]
    pub const fn http_status(&self) -> u16 {
        match self {
            Self::MissingSecret => 503,
            Self::PayloadTooLarge { .. } => 413,
            Self::MissingHeader(_)
            | Self::InvalidTimestamp(_)
            | Self::InvalidSignatureFormat
            | Self::InvalidDeliveryId(_) => 400,
            Self::TimestampSkewExceeded { .. } | Self::SignatureMismatch => 401,
            Self::ReplayDetected(_) => 409,
        }
    }
}

/// Verified webhook request metadata returned after all checks pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedMetadata {
    pub delivery_id: String,
    pub timestamp: i64,
    pub payload_bytes: usize,
}

#[derive(Debug, Default)]
struct ReplayState {
    /// Maps `delivery_id` -> expiration timestamp (Unix epoch seconds).
    entries: HashMap<String, i64>,
    /// FIFO insertion queue for bounded O(1) eviction.
    order: VecDeque<(String, i64)>,
}

/// Bounded, TTL-expiring, async-safe replay guard for webhook delivery IDs and nonces.
#[derive(Debug)]
pub struct ReplayGuard {
    state: Mutex<ReplayState>,
    max_entries: usize,
    ttl_secs: i64,
}

impl ReplayGuard {
    /// Creates a new replay guard with strict entry cap and TTL window.
    #[must_use]
    pub fn new(max_entries: usize, ttl_secs: i64) -> Self {
        Self {
            state: Mutex::new(ReplayState::default()),
            max_entries: max_entries.max(1),
            ttl_secs: ttl_secs.max(1),
        }
    }

    /// Checks whether `delivery_id` was already observed within the active window.
    /// If fresh, records it while evicting expired or oldest entries to stay strictly bounded.
    pub async fn check_and_record(
        &self,
        delivery_id: &str,
        now_secs: i64,
    ) -> Result<(), VerifyError> {
        let mut state = self.state.lock().await;

        // 1. Purge expired entries from the FIFO head.
        while let Some((_, exp)) = state.order.front() {
            if *exp <= now_secs {
                if let Some((old_id, old_exp)) = state.order.pop_front()
                    && state.entries.get(&old_id).copied() == Some(old_exp)
                {
                    state.entries.remove(&old_id);
                }
            } else {
                break;
            }
        }

        // 2. Reject active duplicate delivery IDs / nonces.
        if let Some(&exp) = state.entries.get(delivery_id)
            && exp > now_secs
        {
            return Err(VerifyError::ReplayDetected(delivery_id.to_string()));
        }

        // 3. Enforce strict bounded capacity by evicting oldest entries first.
        while state.entries.len() >= self.max_entries {
            let Some((oldest_id, oldest_exp)) = state.order.pop_front() else {
                state.entries.clear();
                break;
            };
            if state.entries.get(&oldest_id).copied() == Some(oldest_exp) {
                state.entries.remove(&oldest_id);
            }
        }

        // 4. Record the freshly verified delivery ID.
        let expires_at = now_secs.saturating_add(self.ttl_secs);
        state.entries.insert(delivery_id.to_string(), expires_at);
        state.order.push_back((delivery_id.to_string(), expires_at));
        Ok(())
    }

    /// Removes a previously recorded `delivery_id` so upstream retries are not rejected with
    /// `409 Conflict` when downstream host delivery fails transiently.
    pub async fn release(&self, delivery_id: &str) {
        let mut state = self.state.lock().await;
        state.entries.remove(delivery_id);
        state.order.retain(|(id, _)| id != delivery_id);
    }

    /// Returns the current number of active entries tracked in the replay cache.
    pub async fn len(&self) -> usize {
        self.state.lock().await.entries.len()
    }
}

/// Stateful webhook verifier combining payload cap, timestamp skew, constant-time HMAC-SHA256,
/// and bounded nonce/delivery-id replay protection.
#[derive(Debug)]
pub struct WebhookVerifier {
    secret: Vec<u8>,
    max_payload_bytes: usize,
    max_skew_secs: u64,
    replay_guard: ReplayGuard,
}

impl WebhookVerifier {
    /// Creates a verifier with production defaults (`<= 2 MiB`, `±300s` skew, `10_000` replay cap).
    #[must_use]
    pub fn new(secret: Vec<u8>) -> Self {
        Self::with_limits(
            secret,
            MAX_PAYLOAD_BYTES,
            MAX_TIMESTAMP_SKEW_SECS,
            DEFAULT_MAX_REPLAY_ENTRIES,
            DEFAULT_REPLAY_TTL_SECS,
        )
    }

    /// Creates a verifier with explicit limits (useful for custom deployments and tests).
    #[must_use]
    pub fn with_limits(
        secret: Vec<u8>,
        max_payload_bytes: usize,
        max_skew_secs: u64,
        max_replay_entries: usize,
        replay_ttl_secs: i64,
    ) -> Self {
        Self {
            secret,
            max_payload_bytes: max_payload_bytes.min(MAX_PAYLOAD_BYTES),
            max_skew_secs,
            replay_guard: ReplayGuard::new(max_replay_entries, replay_ttl_secs),
        }
    }

    /// Returns current active replay-cache entry count for health diagnostics.
    pub async fn replay_cache_len(&self) -> usize {
        self.replay_guard.len().await
    }

    /// Rolls back a recorded `delivery_id` after transient host RPC failure so retries succeed.
    pub async fn release_delivery_id(&self, delivery_id: &str) {
        self.replay_guard.release(delivery_id).await;
    }

    /// Verifies an inbound webhook request in fail-closed order:
    /// 1. Configured non-empty signing secret
    /// 2. Payload size cap (`<= 2 MiB`)
    /// 3. Timestamp parse & `±300s` skew check
    /// 4. Delivery-id/nonce format validation
    /// 5. Constant-time HMAC-SHA256 verification (`X-FDBase-Signature: sha256=<hex>`)
    /// 6. Bounded replay-guard check & recording (recorded only after valid signature)
    pub async fn verify_request(
        &self,
        headers: &HashMap<String, String>,
        payload: &[u8],
        now_secs: i64,
    ) -> Result<VerifiedMetadata, VerifyError> {
        if self.secret.is_empty() {
            return Err(VerifyError::MissingSecret);
        }

        if payload.len() > self.max_payload_bytes {
            return Err(VerifyError::PayloadTooLarge {
                size: payload.len(),
                max: self.max_payload_bytes,
            });
        }

        let ts_raw = get_header_ci(headers, HEADER_TIMESTAMP)
            .ok_or(VerifyError::MissingHeader(HEADER_TIMESTAMP))?;
        let timestamp = parse_timestamp(ts_raw)?;
        check_timestamp_skew(timestamp, now_secs, self.max_skew_secs)?;

        let delivery_id = get_header_ci(headers, HEADER_DELIVERY_ID)
            .or_else(|| get_header_ci(headers, HEADER_NONCE))
            .ok_or(VerifyError::MissingHeader(HEADER_DELIVERY_ID))?;
        validate_delivery_id(delivery_id)?;

        let sig_header = get_header_ci(headers, HEADER_SIGNATURE)
            .ok_or(VerifyError::MissingHeader(HEADER_SIGNATURE))?;
        verify_timestamped_hmac_sha256(&self.secret, timestamp, payload, sig_header)?;

        // Record only after cryptographic verification succeeds so unauthenticated traffic
        // cannot evict legitimate entries from the bounded replay cache.
        self.replay_guard
            .check_and_record(delivery_id, now_secs)
            .await?;

        Ok(VerifiedMetadata {
            delivery_id: delivery_id.to_string(),
            timestamp,
            payload_bytes: payload.len(),
        })
    }
}

/// Computes the canonical `X-FDBase-Signature` value (`sha256=<64-lowercase-hex>`) over
/// `<timestamp>.<payload>` using HMAC-SHA256.
#[cfg(test)]
pub fn compute_signature(
    secret: &[u8],
    timestamp: i64,
    payload: &[u8],
) -> Result<String, VerifyError> {
    if secret.is_empty() {
        return Err(VerifyError::MissingSecret);
    }
    let mut mac = HmacSha256::new_from_slice(secret).map_err(|_| VerifyError::MissingSecret)?;
    let ts_str = timestamp.to_string();
    mac.update(ts_str.as_bytes());
    mac.update(b".");
    mac.update(payload);
    let tag = mac.finalize().into_bytes();
    Ok(format!("{SIGNATURE_PREFIX}{}", hex::encode(tag)))
}

/// Verifies `X-FDBase-Signature: sha256=<hex>` over `<timestamp>.<payload>` in constant time.
pub fn verify_timestamped_hmac_sha256(
    secret: &[u8],
    timestamp: i64,
    payload: &[u8],
    sig_header: &str,
) -> Result<(), VerifyError> {
    if secret.is_empty() {
        return Err(VerifyError::MissingSecret);
    }
    let provided_digest = decode_signature_header(sig_header)?;
    let mut mac = HmacSha256::new_from_slice(secret).map_err(|_| VerifyError::MissingSecret)?;
    let ts_str = timestamp.to_string();
    mac.update(ts_str.as_bytes());
    mac.update(b".");
    mac.update(payload);
    mac.verify_slice(&provided_digest)
        .map_err(|_| VerifyError::SignatureMismatch)
}

/// Case-insensitive header lookup helper.
#[must_use]
pub fn get_header_ci<'a>(headers: &'a HashMap<String, String>, target: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(target))
        .map(|(_, v)| v.trim())
        .filter(|v| !v.is_empty())
}

fn decode_signature_header(raw: &str) -> Result<[u8; 32], VerifyError> {
    let trimmed = raw.trim();
    let hex_part = trimmed
        .strip_prefix(SIGNATURE_PREFIX)
        .ok_or(VerifyError::InvalidSignatureFormat)?;
    if hex_part.len() != 64 {
        return Err(VerifyError::InvalidSignatureFormat);
    }
    let mut digest = [0u8; 32];
    hex::decode_to_slice(hex_part, &mut digest).map_err(|_| VerifyError::InvalidSignatureFormat)?;
    Ok(digest)
}

fn parse_timestamp(raw: &str) -> Result<i64, VerifyError> {
    let trimmed = raw.trim();
    let parsed = trimmed
        .parse::<i64>()
        .map_err(|_| VerifyError::InvalidTimestamp(trimmed.to_string()))?;
    if parsed <= 0 {
        return Err(VerifyError::InvalidTimestamp(trimmed.to_string()));
    }
    Ok(parsed)
}

fn check_timestamp_skew(
    timestamp: i64,
    now_secs: i64,
    max_skew_secs: u64,
) -> Result<(), VerifyError> {
    let skew_secs = timestamp.abs_diff(now_secs);
    if skew_secs > max_skew_secs {
        return Err(VerifyError::TimestampSkewExceeded {
            skew_secs,
            max_skew_secs,
        });
    }
    Ok(())
}

fn validate_delivery_id(id: &str) -> Result<(), VerifyError> {
    let bytes = id.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_DELIVERY_ID_LEN
        || !bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
    {
        return Err(VerifyError::InvalidDeliveryId(id.to_string()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signed_headers(
        secret: &[u8],
        ts: i64,
        delivery_id: &str,
        body: &[u8],
    ) -> Result<HashMap<String, String>, VerifyError> {
        let sig = compute_signature(secret, ts, body)?;
        let mut headers = HashMap::new();
        headers.insert("X-FDBase-Signature".to_string(), sig);
        headers.insert("X-FDBase-Timestamp".to_string(), ts.to_string());
        headers.insert("X-FDBase-Delivery-Id".to_string(), delivery_id.to_string());
        Ok(headers)
    }

    #[tokio::test]
    async fn accepts_valid_signed_request_and_blocks_replay() -> Result<(), VerifyError> {
        let secret = b"super-secret-signing-key";
        let verifier = WebhookVerifier::new(secret.to_vec());
        let now = 1_750_000_000;
        let body = br#"{"event":"deal.won","amount":42000}"#;
        let headers = signed_headers(secret, now - 10, "deliv-001", body)?;

        let meta = verifier.verify_request(&headers, body, now).await?;
        assert_eq!(meta.delivery_id, "deliv-001");
        assert_eq!(meta.timestamp, now - 10);
        assert_eq!(meta.payload_bytes, body.len());

        let replay = verifier.verify_request(&headers, body, now + 5).await;
        assert_eq!(
            replay,
            Err(VerifyError::ReplayDetected("deliv-001".to_string()))
        );
        Ok(())
    }

    #[tokio::test]
    async fn rejects_tampered_payload_or_bad_signature_format() -> Result<(), VerifyError> {
        let secret = b"signing-secret";
        let verifier = WebhookVerifier::new(secret.to_vec());
        let now = 1_750_000_000;
        let body = br#"{"amount":100}"#;
        let mut headers = signed_headers(secret, now, "deliv-002", body)?;

        let tampered = br#"{"amount":999}"#;
        assert_eq!(
            verifier.verify_request(&headers, tampered, now).await,
            Err(VerifyError::SignatureMismatch)
        );
        // Failed signature must NOT pollute the replay cache.
        assert_eq!(verifier.replay_cache_len().await, 0);

        headers.insert("X-FDBase-Signature".to_string(), "md5=deadbeef".to_string());
        assert_eq!(
            verifier.verify_request(&headers, body, now).await,
            Err(VerifyError::InvalidSignatureFormat)
        );
        Ok(())
    }

    #[tokio::test]
    async fn enforces_timestamp_skew_window() -> Result<(), VerifyError> {
        let secret = b"signing-secret";
        let verifier = WebhookVerifier::new(secret.to_vec());
        let now = 1_750_000_000;
        let body = br#"{"ok":true}"#;

        // Exact boundary ±300s is allowed.
        let edge_past = signed_headers(secret, now - 300, "deliv-past-ok", body)?;
        verifier.verify_request(&edge_past, body, now).await?;
        let edge_future = signed_headers(secret, now + 300, "deliv-future-ok", body)?;
        verifier.verify_request(&edge_future, body, now).await?;

        // 301s past or future must fail.
        let too_old = signed_headers(secret, now - 301, "deliv-old", body)?;
        assert_eq!(
            verifier.verify_request(&too_old, body, now).await,
            Err(VerifyError::TimestampSkewExceeded {
                skew_secs: 301,
                max_skew_secs: 300,
            })
        );

        let too_new = signed_headers(secret, now + 301, "deliv-new", body)?;
        assert_eq!(
            verifier.verify_request(&too_new, body, now).await,
            Err(VerifyError::TimestampSkewExceeded {
                skew_secs: 301,
                max_skew_secs: 300,
            })
        );
        Ok(())
    }

    #[tokio::test]
    async fn enforces_two_mib_payload_cap() -> Result<(), VerifyError> {
        let secret = b"signing-secret";
        let verifier = WebhookVerifier::new(secret.to_vec());
        let now = 1_750_000_000;
        let oversized = vec![b'a'; MAX_PAYLOAD_BYTES + 1];
        let headers = signed_headers(secret, now, "deliv-big", &oversized)?;

        assert_eq!(
            verifier.verify_request(&headers, &oversized, now).await,
            Err(VerifyError::PayloadTooLarge {
                size: MAX_PAYLOAD_BYTES + 1,
                max: MAX_PAYLOAD_BYTES,
            })
        );
        Ok(())
    }

    #[tokio::test]
    async fn replay_guard_is_strictly_bounded_and_expires_old_entries() -> Result<(), VerifyError> {
        let guard = ReplayGuard::new(2, 60);
        guard.check_and_record("id-1", 1000).await?;
        guard.check_and_record("id-2", 1001).await?;
        assert_eq!(guard.len().await, 2);

        // Inserting a 3rd entry evicts the oldest ("id-1") so size remains bounded at 2.
        guard.check_and_record("id-3", 1002).await?;
        assert_eq!(guard.len().await, 2);
        assert_eq!(
            guard.check_and_record("id-2", 1003).await,
            Err(VerifyError::ReplayDetected("id-2".to_string()))
        );

        // After TTL expires, previously seen IDs can be accepted again.
        guard.check_and_record("id-2", 1070).await?;
        assert_eq!(guard.len().await, 1);
        Ok(())
    }

    #[tokio::test]
    async fn fails_closed_when_secret_is_empty() {
        let verifier = WebhookVerifier::new(Vec::new());
        let headers = HashMap::new();
        assert_eq!(
            verifier
                .verify_request(&headers, b"{}", 1_750_000_000)
                .await,
            Err(VerifyError::MissingSecret)
        );
    }
}
