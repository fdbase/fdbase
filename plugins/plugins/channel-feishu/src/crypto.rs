//! Cryptographic verification, AES-256-CBC decryption, replay protection, and token validation
//! for Feishu / Lark webhook callbacks.

use std::collections::{HashMap, VecDeque};

use aes::Aes256;
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use cbc::cipher::block_padding::NoPadding;
use cbc::cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::sync::Mutex;

/// AES block size in bytes (128 bits).
pub const AES_BLOCK_SIZE: usize = 16;

/// Default maximum allowed clock skew (`±300s`) for `X-Lark-Request-Timestamp`.
pub const DEFAULT_TIMESTAMP_SKEW_SECS: i64 = 300;

/// Strict maximum byte length for interactive card `callback_token`.
pub const MAX_CALLBACK_TOKEN_BYTES: usize = 32;

/// Default bounded capacity for the in-memory nonce replay cache.
pub const DEFAULT_NONCE_CACHE_CAPACITY: usize = 4096;

/// Default TTL in seconds for cached nonces (2x default skew window).
pub const DEFAULT_NONCE_TTL_SECS: i64 = 600;

type Aes256CbcEnc = cbc::Encryptor<Aes256>;
type Aes256CbcDec = cbc::Decryptor<Aes256>;

/// Security and cryptographic errors produced while verifying Feishu callbacks.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum CryptoError {
    #[error("encrypt_key is required for this operation")]
    MissingEncryptKey,

    #[error("missing required security header: {0}")]
    MissingHeader(&'static str),

    #[error("invalid X-Lark-Request-Timestamp: {0}")]
    InvalidTimestamp(String),

    #[error("timestamp skew {skew_secs}s exceeds allowed ±{max_skew_secs}s window")]
    TimestampExpired { skew_secs: u64, max_skew_secs: u64 },

    #[error("X-Lark-Signature verification failed")]
    SignatureMismatch,

    #[error("verification token mismatch")]
    VerificationTokenMismatch,

    #[error("nonce replay detected")]
    NonceReplayed,

    #[error("invalid base64 encrypted payload: {0}")]
    InvalidBase64(String),

    #[error("invalid encrypted payload length: {0} bytes")]
    InvalidCiphertextLength(usize),

    #[error("AES-256-CBC cipher operation failed")]
    CipherFailed,

    #[error("invalid PKCS#7 padding")]
    InvalidPadding,

    #[error("callback_token length {len} must be between 1 and {max} bytes without control chars")]
    InvalidCallbackToken { len: usize, max: usize },
}

impl CryptoError {
    /// Maps cryptographic / security failures to strict HTTP `401` or `403` status codes.
    #[must_use]
    pub const fn http_status(&self) -> u16 {
        match self {
            Self::NonceReplayed | Self::InvalidCallbackToken { .. } => 403,
            Self::MissingEncryptKey
            | Self::MissingHeader(_)
            | Self::InvalidTimestamp(_)
            | Self::TimestampExpired { .. }
            | Self::SignatureMismatch
            | Self::VerificationTokenMismatch
            | Self::InvalidBase64(_)
            | Self::InvalidCiphertextLength(_)
            | Self::CipherFailed
            | Self::InvalidPadding => 401,
        }
    }
}

/// Performs constant-time equality comparison of two byte slices.
#[must_use]
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&lhs, &rhs) in a.iter().zip(b.iter()) {
        diff |= lhs ^ rhs;
    }
    diff == 0
}

/// Derives the 32-byte AES-256 key as `SHA-256(encrypt_key)`.
#[must_use]
pub fn derive_aes_key(encrypt_key: &str) -> [u8; 32] {
    let digest = Sha256::digest(encrypt_key.as_bytes());
    let mut key = [0u8; 32];
    key.copy_from_slice(&digest);
    key
}

/// Computes Feishu `X-Lark-Signature`: lowercase hex `SHA-256(timestamp + nonce + encrypt_key + body)`.
#[must_use]
pub fn compute_signature(timestamp: &str, nonce: &str, encrypt_key: &str, body: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(timestamp.as_bytes());
    hasher.update(nonce.as_bytes());
    hasher.update(encrypt_key.as_bytes());
    hasher.update(body);
    hex::encode(hasher.finalize())
}

/// Verifies Feishu `X-Lark-Signature` in constant time.
pub fn verify_signature(
    timestamp: &str,
    nonce: &str,
    encrypt_key: &str,
    body: &[u8],
    provided_signature: &str,
) -> Result<(), CryptoError> {
    if encrypt_key.trim().is_empty() {
        return Err(CryptoError::MissingEncryptKey);
    }
    if timestamp.trim().is_empty() {
        return Err(CryptoError::MissingHeader("X-Lark-Request-Timestamp"));
    }
    if nonce.trim().is_empty() {
        return Err(CryptoError::MissingHeader("X-Lark-Request-Nonce"));
    }
    let normalized = provided_signature.trim().to_ascii_lowercase();
    if normalized.is_empty() {
        return Err(CryptoError::MissingHeader("X-Lark-Signature"));
    }
    let expected = compute_signature(timestamp, nonce, encrypt_key, body);
    if !constant_time_eq(normalized.as_bytes(), expected.as_bytes()) {
        return Err(CryptoError::SignatureMismatch);
    }
    Ok(())
}

/// Verifies a Feishu verification token in constant time.
pub fn verify_verification_token(expected: &str, provided: &str) -> Result<(), CryptoError> {
    if !constant_time_eq(expected.as_bytes(), provided.as_bytes()) {
        return Err(CryptoError::VerificationTokenMismatch);
    }
    Ok(())
}

/// Validates that `X-Lark-Request-Timestamp` is within `±max_skew_secs` of `now_unix`.
pub fn verify_timestamp_skew(
    timestamp: &str,
    now_unix: i64,
    max_skew_secs: i64,
) -> Result<i64, CryptoError> {
    let trimmed = timestamp.trim();
    if trimmed.is_empty() {
        return Err(CryptoError::MissingHeader("X-Lark-Request-Timestamp"));
    }
    let ts_unix = trimmed
        .parse::<i64>()
        .map_err(|_| CryptoError::InvalidTimestamp("must be a base-10 unix timestamp".into()))?;
    let Ok(max_skew) = u64::try_from(max_skew_secs) else {
        return Err(CryptoError::InvalidTimestamp(
            "negative replay window".into(),
        ));
    };
    let skew_secs = now_unix.abs_diff(ts_unix);
    if skew_secs > max_skew {
        return Err(CryptoError::TimestampExpired {
            skew_secs,
            max_skew_secs: max_skew,
        });
    }
    Ok(ts_unix)
}

/// Strictly validates an interactive card `callback_token` (non-empty, `<= 32` bytes, no control bytes).
pub fn validate_callback_token(token: &str) -> Result<(), CryptoError> {
    let len = token.len();
    let has_control = token.bytes().any(|b| b.is_ascii_control());
    if len == 0 || len > MAX_CALLBACK_TOKEN_BYTES || token.trim().is_empty() || has_control {
        return Err(CryptoError::InvalidCallbackToken {
            len,
            max: MAX_CALLBACK_TOKEN_BYTES,
        });
    }
    Ok(())
}

/// Decrypts a Feishu AES-256-CBC Base64-encoded event payload:
/// - Key = `SHA-256(encrypt_key)` (32 bytes)
/// - First 16 bytes of decoded ciphertext = IV
/// - Remainder = AES-256-CBC ciphertext with constant-time PKCS#7 unpadding
pub fn decrypt_event_payload(encrypt_key: &str, cipher_b64: &str) -> Result<Vec<u8>, CryptoError> {
    if encrypt_key.trim().is_empty() {
        return Err(CryptoError::MissingEncryptKey);
    }
    let raw = BASE64_STANDARD
        .decode(cipher_b64.trim())
        .map_err(|err| CryptoError::InvalidBase64(err.to_string()))?;

    if raw.len() < AES_BLOCK_SIZE * 2 || !raw.len().is_multiple_of(AES_BLOCK_SIZE) {
        return Err(CryptoError::InvalidCiphertextLength(raw.len()));
    }

    let key = derive_aes_key(encrypt_key);
    let (iv, ciphertext) = raw.split_at(AES_BLOCK_SIZE);
    let mut plain = ciphertext.to_vec();

    let decryptor =
        Aes256CbcDec::new_from_slices(&key, iv).map_err(|_| CryptoError::CipherFailed)?;
    decryptor
        .decrypt_padded_mut::<NoPadding>(&mut plain)
        .map_err(|_| CryptoError::CipherFailed)?;

    let unpadded_len = constant_time_pkcs7_unpad_len(&plain)?;
    plain.truncate(unpadded_len);
    Ok(plain)
}

/// Encrypts a plaintext payload using Feishu's AES-256-CBC format (`base64(iv || aes_cbc_pkcs7(plain))`).
///
/// Used by unit/integration tests and local simulation harnesses.
#[cfg_attr(not(test), allow(dead_code))]
pub fn encrypt_event_payload(
    encrypt_key: &str,
    iv: [u8; AES_BLOCK_SIZE],
    plaintext: &[u8],
) -> Result<String, CryptoError> {
    if encrypt_key.trim().is_empty() {
        return Err(CryptoError::MissingEncryptKey);
    }
    let key = derive_aes_key(encrypt_key);
    let pad_len = AES_BLOCK_SIZE - (plaintext.len() % AES_BLOCK_SIZE);
    let mut buf = Vec::with_capacity(plaintext.len() + pad_len);
    buf.extend_from_slice(plaintext);
    let pad_byte = u8::try_from(pad_len).map_err(|_| CryptoError::CipherFailed)?;
    buf.resize(plaintext.len() + pad_len, pad_byte);

    let encryptor =
        Aes256CbcEnc::new_from_slices(&key, &iv).map_err(|_| CryptoError::CipherFailed)?;
    let total_len = buf.len();
    let encrypted = encryptor
        .encrypt_padded_mut::<NoPadding>(&mut buf, total_len)
        .map_err(|_| CryptoError::CipherFailed)?;

    let mut out = Vec::with_capacity(AES_BLOCK_SIZE + encrypted.len());
    out.extend_from_slice(&iv);
    out.extend_from_slice(encrypted);
    Ok(BASE64_STANDARD.encode(out))
}

/// Constant-time PKCS#7 padding check across the final AES block to prevent padding oracle leaks.
fn constant_time_pkcs7_unpad_len(plain: &[u8]) -> Result<usize, CryptoError> {
    let len = plain.len();
    if len < AES_BLOCK_SIZE || !len.is_multiple_of(AES_BLOCK_SIZE) {
        return Err(CryptoError::InvalidPadding);
    }
    let pad_byte = plain[len - 1];
    let pad = usize::from(pad_byte);

    // Check 1 <= pad <= AES_BLOCK_SIZE in constant time.
    let ge_one = u8::from(pad >= 1);
    let le_block = u8::from(pad <= AES_BLOCK_SIZE);
    let mut valid = ge_one & le_block;

    let block_start = len - AES_BLOCK_SIZE;
    let pad_start = len.saturating_sub(pad);
    for (idx, &byte) in plain[block_start..].iter().enumerate() {
        let pos = block_start + idx;
        let in_pad = u8::from(pos >= pad_start);
        let matches = u8::from(byte == pad_byte);
        // If in_pad == 1, require matches == 1; if in_pad == 0, contribute 1.
        valid &= (1 - in_pad) | matches;
    }

    if valid != 1 {
        return Err(CryptoError::InvalidPadding);
    }
    Ok(len - pad)
}

#[derive(Debug)]
struct NonceCacheInner {
    max_entries: usize,
    ttl_secs: i64,
    order: VecDeque<(String, i64)>,
    entries: HashMap<String, i64>,
}

/// Thread-safe, memory-bounded TTL replay cache for `X-Lark-Request-Nonce` values.
#[derive(Debug)]
pub struct NonceReplayCache {
    inner: Mutex<NonceCacheInner>,
}

impl NonceReplayCache {
    /// Creates a new bounded nonce replay cache.
    #[must_use]
    pub fn new(max_entries: usize, ttl_secs: i64) -> Self {
        let max_entries = max_entries.max(1);
        let ttl_secs = ttl_secs.max(1);
        Self {
            inner: Mutex::new(NonceCacheInner {
                max_entries,
                ttl_secs,
                order: VecDeque::with_capacity(max_entries.min(256)),
                entries: HashMap::with_capacity(max_entries.min(256)),
            }),
        }
    }

    /// Checks whether `nonce` has already been seen within its TTL window; if fresh, inserts it.
    pub async fn check_and_insert(&self, nonce: &str, now_unix: i64) -> Result<(), CryptoError> {
        let trimmed = nonce.trim();
        if trimmed.is_empty() {
            return Err(CryptoError::MissingHeader("X-Lark-Request-Nonce"));
        }

        let mut guard = self.inner.lock().await;
        Self::evict_expired(&mut guard, now_unix);

        if let Some(&expires_at) = guard.entries.get(trimmed)
            && expires_at > now_unix
        {
            return Err(CryptoError::NonceReplayed);
        }

        while guard.entries.len() >= guard.max_entries {
            let Some((oldest_key, oldest_exp)) = guard.order.pop_front() else {
                break;
            };
            if guard.entries.get(&oldest_key) == Some(&oldest_exp) {
                guard.entries.remove(&oldest_key);
            }
        }

        let expires_at = now_unix.saturating_add(guard.ttl_secs);
        let key = trimmed.to_string();
        guard.entries.insert(key.clone(), expires_at);
        guard.order.push_back((key, expires_at));
        Ok(())
    }

    /// Returns the number of currently active (unexpired) nonces in the cache.
    pub async fn len(&self, now_unix: i64) -> usize {
        let mut guard = self.inner.lock().await;
        Self::evict_expired(&mut guard, now_unix);
        guard.entries.len()
    }

    fn evict_expired(guard: &mut NonceCacheInner, now_unix: i64) {
        while let Some((_, expires_at)) = guard.order.front() {
            if *expires_at > now_unix {
                break;
            }
            if let Some((key, exp)) = guard.order.pop_front()
                && guard.entries.get(&key) == Some(&exp)
            {
                guard.entries.remove(&key);
            }
        }
    }
}

impl Default for NonceReplayCache {
    fn default() -> Self {
        Self::new(DEFAULT_NONCE_CACHE_CAPACITY, DEFAULT_NONCE_TTL_SECS)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aes_256_cbc_encrypt_decrypt_roundtrip_multiple_lengths()
    -> Result<(), Box<dyn std::error::Error>> {
        let encrypt_key = "test-feishu-encrypt-key-secret";
        let iv = [
            0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef, 0xfe, 0xdc, 0xba, 0x98, 0x76, 0x54,
            0x32, 0x10,
        ];

        // Test short, exact 16-byte block boundary, and multi-block UTF-8 JSON payloads.
        let samples = [
            br#"{}"#.as_slice(),
            br#"0123456789abcdef"#.as_slice(),
            r#"{"type":"url_verification","challenge":"ch_abc123","note":"飞书回调"}"#.as_bytes(),
        ];

        for plaintext in samples {
            let cipher_b64 = encrypt_event_payload(encrypt_key, iv, plaintext)?;
            let decrypted = decrypt_event_payload(encrypt_key, &cipher_b64)?;
            assert_eq!(decrypted, plaintext);
        }

        // Wrong key must fail decryption/padding check.
        let cipher_b64 = encrypt_event_payload(encrypt_key, iv, b"{\"hello\":\"feishu\"}")?;
        let wrong_res = decrypt_event_payload("wrong-encrypt-key", &cipher_b64);
        assert!(wrong_res.is_err());
        Ok(())
    }

    #[test]
    fn signature_verification_accepts_valid_and_rejects_forged()
    -> Result<(), Box<dyn std::error::Error>> {
        let ts = "1735600000";
        let nonce = "nonce-xyz-001";
        let key = "secret-encrypt-key";
        let body = br#"{"encrypt":"opaque"}"#;

        let sig = compute_signature(ts, nonce, key, body);
        verify_signature(ts, nonce, key, body, &sig)?;
        verify_signature(ts, nonce, key, body, &sig.to_ascii_uppercase())?;

        let err = verify_signature(ts, nonce, key, body, "deadbeef");
        assert_eq!(err, Err(CryptoError::SignatureMismatch));
        assert_eq!(CryptoError::SignatureMismatch.http_status(), 401);
        Ok(())
    }

    #[test]
    fn timestamp_skew_enforces_300s_window() -> Result<(), Box<dyn std::error::Error>> {
        let now = 1_735_600_000;
        verify_timestamp_skew("1735600000", now, DEFAULT_TIMESTAMP_SKEW_SECS)?;
        verify_timestamp_skew("1735599700", now, DEFAULT_TIMESTAMP_SKEW_SECS)?;
        verify_timestamp_skew("1735600300", now, DEFAULT_TIMESTAMP_SKEW_SECS)?;

        let too_old = verify_timestamp_skew("1735599699", now, DEFAULT_TIMESTAMP_SKEW_SECS);
        assert!(matches!(too_old, Err(CryptoError::TimestampExpired { .. })));

        let too_future = verify_timestamp_skew("1735600301", now, DEFAULT_TIMESTAMP_SKEW_SECS);
        assert!(matches!(
            too_future,
            Err(CryptoError::TimestampExpired { .. })
        ));
        Ok(())
    }

    #[tokio::test]
    async fn nonce_replay_cache_blocks_replays_and_evicts_bounded_capacity()
    -> Result<(), Box<dyn std::error::Error>> {
        let cache = NonceReplayCache::new(2, 300);
        let now = 1_735_600_000;

        cache.check_and_insert("n1", now).await?;
        assert_eq!(
            cache.check_and_insert("n1", now + 10).await,
            Err(CryptoError::NonceReplayed)
        );
        assert_eq!(CryptoError::NonceReplayed.http_status(), 403);

        cache.check_and_insert("n2", now + 1).await?;
        assert_eq!(cache.len(now + 1).await, 2);

        // Inserting n3 evicts oldest entry (n1) to preserve bounded memory.
        cache.check_and_insert("n3", now + 2).await?;
        assert_eq!(cache.len(now + 2).await, 2);
        cache.check_and_insert("n1", now + 3).await?;

        // After TTL expiry, previous nonces are evicted.
        assert_eq!(cache.len(now + 400).await, 0);
        Ok(())
    }

    #[test]
    fn callback_token_validation_enforces_32_byte_limit() -> Result<(), Box<dyn std::error::Error>>
    {
        validate_callback_token("tok_1234567890")?;
        validate_callback_token(&"a".repeat(32))?;

        let too_long = "a".repeat(33);
        let err = validate_callback_token(&too_long);
        assert_eq!(
            err,
            Err(CryptoError::InvalidCallbackToken { len: 33, max: 32 })
        );
        assert_eq!(
            CryptoError::InvalidCallbackToken { len: 33, max: 32 }.http_status(),
            403
        );
        assert!(validate_callback_token("").is_err());
        assert!(validate_callback_token("   ").is_err());
        assert!(validate_callback_token("bad\ntoken").is_err());
        Ok(())
    }
}
