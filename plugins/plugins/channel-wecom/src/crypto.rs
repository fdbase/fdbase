//! Official WeCom (Enterprise WeChat) callback cryptography, signature verification,
//! timestamp skew checking, bounded replay nonce cache, and strict callback token enforcement.

use std::collections::{HashMap, VecDeque};
use std::fmt;

use aes::Aes256;
use base64::engine::general_purpose::{
    GeneralPurpose, GeneralPurposeConfig, STANDARD as BASE64_STANDARD,
};
use base64::{Engine, alphabet};
use cbc::cipher::block_padding::NoPadding;
use cbc::cipher::{BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use sha1::{Digest, Sha1};
use thiserror::Error;
use uuid::Uuid;

/// Official WeCom `EncodingAESKey` Base64 engine: WeCom generates 43 random alphanumeric chars
/// whose final character can carry non-zero trailing bits when padded with `"="`.
const WECOM_AES_KEY_B64: GeneralPurpose = GeneralPurpose::new(
    &alphabet::STANDARD,
    GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true),
);

#[allow(dead_code)]
type Aes256CbcEnc = cbc::Encryptor<Aes256>;
type Aes256CbcDec = cbc::Decryptor<Aes256>;

/// Required character length of WeCom `EncodingAESKey` (before appending `"="`).
pub const ENCODING_AES_KEY_LEN: usize = 43;

/// AES-256 key length in bytes.
pub const AES_KEY_BYTES: usize = 32;

/// AES block / IV length in bytes.
pub const AES_BLOCK_BYTES: usize = 16;

/// Official WeCom PKCS#7 padding block size (32 bytes).
pub const WECOM_PKCS7_BLOCK_SIZE: usize = 32;

/// Maximum allowed clock skew between callback timestamp and local clock (`±300s`).
pub const MAX_TIMESTAMP_SKEW_SECS: i64 = 300;

/// Strict maximum byte length for `callback_token` / WeCom callback `Token`.
pub const MAX_CALLBACK_TOKEN_BYTES: usize = 32;

/// Maximum nonce length accepted into the replay cache.
pub const MAX_NONCE_BYTES: usize = 256;

/// Default maximum number of entries held in [`NonceReplayGuard`].
pub const DEFAULT_NONCE_CACHE_CAPACITY: usize = 10_000;

/// Default TTL in seconds for cached nonces (covers the full `±300s` window).
pub const DEFAULT_NONCE_TTL_SECS: i64 = MAX_TIMESTAMP_SKEW_SECS * 2;

/// Upper bound on plaintext length allowed during encryption (`10 MiB`).
#[allow(dead_code)]
const MAX_PLAINTEXT_BYTES: usize = 10 * 1024 * 1024;

/// Cryptographic and security validation errors for WeCom callbacks.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum WeComCryptoError {
    #[error("corp_id must not be empty")]
    EmptyCorpId,

    #[error("callback_token must not be empty")]
    EmptyCallbackToken,

    #[error("callback_token exceeds maximum length of {max} bytes (got {len} bytes)")]
    CallbackTokenTooLong { len: usize, max: usize },

    #[error("callback_token contains forbidden control characters")]
    InvalidCallbackTokenChars,

    #[error("invalid EncodingAESKey: expected {ENCODING_AES_KEY_LEN} base64 characters")]
    InvalidEncodingAesKeyLength,

    #[error("failed to base64-decode EncodingAESKey")]
    InvalidEncodingAesKeyBase64,

    #[error("decoded AES key must be {AES_KEY_BYTES} bytes (got {0})")]
    InvalidAesKeySize(usize),

    #[allow(dead_code)]
    #[error("plaintext exceeds maximum allowed size")]
    PlaintextTooLarge,

    #[error("invalid base64 ciphertext")]
    InvalidCiphertextBase64,

    #[error("ciphertext length must be a non-empty multiple of {AES_BLOCK_BYTES} bytes")]
    InvalidCiphertextLength,

    #[error("AES-256-CBC operation failed")]
    CipherFailure,

    #[error("invalid PKCS#7 padding")]
    InvalidPadding,

    #[error("decrypted payload framing is malformed")]
    MalformedPayload,

    #[error("decrypted CorpID does not match configured CorpID")]
    CorpIdMismatch,

    #[error("decrypted message is not valid UTF-8")]
    InvalidUtf8,

    #[error("invalid or missing timestamp")]
    InvalidTimestamp,

    #[error("timestamp skew of {skew_secs}s exceeds ±{max_skew_secs}s")]
    TimestampExpired { skew_secs: i64, max_skew_secs: i64 },

    #[error("signature verification failed")]
    InvalidSignature,

    #[error("invalid or empty nonce")]
    InvalidNonce,

    #[error("replayed nonce rejected")]
    ReplayedNonce,
}

/// Constant-time byte slice equality check.
#[must_use]
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Enforces strict `<= 32` byte `callback_token` rules (non-empty, no control characters).
pub fn validate_callback_token(token: &str) -> Result<(), WeComCryptoError> {
    if token.is_empty() {
        return Err(WeComCryptoError::EmptyCallbackToken);
    }
    if token.len() > MAX_CALLBACK_TOKEN_BYTES {
        return Err(WeComCryptoError::CallbackTokenTooLong {
            len: token.len(),
            max: MAX_CALLBACK_TOKEN_BYTES,
        });
    }
    if token.bytes().any(|b| b.is_ascii_control()) {
        return Err(WeComCryptoError::InvalidCallbackTokenChars);
    }
    Ok(())
}

/// Computes the official WeCom SHA-1 `msg_signature`:
/// `hex(sha1(concat(sort([token, timestamp, nonce, encrypt]))))`.
#[must_use]
pub fn compute_signature(token: &str, timestamp: &str, nonce: &str, encrypt: &str) -> String {
    let mut parts = [token, timestamp, nonce, encrypt];
    parts.sort_unstable();

    let mut hasher = Sha1::new();
    for part in parts {
        hasher.update(part.as_bytes());
    }
    hex::encode(hasher.finalize())
}

/// Verifies a WeCom SHA-1 `msg_signature` in constant time.
pub fn verify_signature(
    token: &str,
    timestamp: &str,
    nonce: &str,
    encrypt: &str,
    provided_signature: &str,
) -> Result<(), WeComCryptoError> {
    let expected = compute_signature(token, timestamp, nonce, encrypt);
    if provided_signature.len() != expected.len()
        || !provided_signature.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(WeComCryptoError::InvalidSignature);
    }
    let normalized = provided_signature.to_ascii_lowercase();
    if constant_time_eq(expected.as_bytes(), normalized.as_bytes()) {
        Ok(())
    } else {
        Err(WeComCryptoError::InvalidSignature)
    }
}

/// Validates that `timestamp` parses as Unix seconds and lies within `±300s` of `now_unix_secs`.
pub fn validate_timestamp_skew(
    timestamp: &str,
    now_unix_secs: i64,
) -> Result<i64, WeComCryptoError> {
    let trimmed = timestamp.trim();
    if trimmed.is_empty() {
        return Err(WeComCryptoError::InvalidTimestamp);
    }
    let ts: i64 = trimmed
        .parse()
        .map_err(|_| WeComCryptoError::InvalidTimestamp)?;
    let skew = now_unix_secs
        .checked_sub(ts)
        .and_then(i64::checked_abs)
        .ok_or(WeComCryptoError::InvalidTimestamp)?;
    if skew > MAX_TIMESTAMP_SKEW_SECS {
        return Err(WeComCryptoError::TimestampExpired {
            skew_secs: skew,
            max_skew_secs: MAX_TIMESTAMP_SKEW_SECS,
        });
    }
    Ok(ts)
}

/// Bounded in-memory replay nonce guard with TTL expiration and LRU/FIFO capacity cap.
#[derive(Debug)]
pub struct NonceReplayGuard {
    max_entries: usize,
    ttl_secs: i64,
    seen: HashMap<String, i64>,
    order: VecDeque<(i64, String)>,
}

impl Default for NonceReplayGuard {
    fn default() -> Self {
        Self::new(DEFAULT_NONCE_CACHE_CAPACITY, DEFAULT_NONCE_TTL_SECS)
    }
}

impl NonceReplayGuard {
    /// Creates a bounded replay guard with the given capacity and TTL in seconds.
    #[must_use]
    pub fn new(max_entries: usize, ttl_secs: i64) -> Self {
        let cap = max_entries.max(1);
        let ttl = ttl_secs.max(1);
        Self {
            max_entries: cap,
            ttl_secs: ttl,
            seen: HashMap::with_capacity(cap.min(1024)),
            order: VecDeque::with_capacity(cap.min(1024)),
        }
    }

    /// Checks whether `nonce` has been seen within TTL; inserts it if fresh, or rejects replays.
    pub fn check_and_record(
        &mut self,
        nonce: &str,
        now_unix_secs: i64,
    ) -> Result<(), WeComCryptoError> {
        let trimmed = nonce.trim();
        if trimmed.is_empty()
            || trimmed.len() > MAX_NONCE_BYTES
            || trimmed.bytes().any(|b| b.is_ascii_control())
        {
            return Err(WeComCryptoError::InvalidNonce);
        }

        self.evict_expired(now_unix_secs);

        if self.seen.contains_key(trimmed) {
            return Err(WeComCryptoError::ReplayedNonce);
        }

        while self.seen.len() >= self.max_entries {
            let Some((oldest_ts, oldest_nonce)) = self.order.pop_front() else {
                self.seen.clear();
                break;
            };
            if self.seen.get(&oldest_nonce).copied() == Some(oldest_ts) {
                self.seen.remove(&oldest_nonce);
            }
        }

        let owned = trimmed.to_string();
        self.seen.insert(owned.clone(), now_unix_secs);
        self.order.push_back((now_unix_secs, owned));
        Ok(())
    }

    /// Returns the number of active nonces currently stored.
    #[must_use]
    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.seen.len()
    }

    /// Returns `true` when no nonces are stored.
    #[must_use]
    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.seen.is_empty()
    }

    fn evict_expired(&mut self, now_unix_secs: i64) {
        while let Some((ts, _)) = self.order.front() {
            let age = now_unix_secs.saturating_sub(*ts);
            if age > self.ttl_secs {
                if let Some((expired_ts, expired_nonce)) = self.order.pop_front()
                    && self.seen.get(&expired_nonce).copied() == Some(expired_ts)
                {
                    self.seen.remove(&expired_nonce);
                }
            } else {
                break;
            }
        }
    }
}

/// Official WeCom AES-256-CBC PKCS#7 cipher and callback verifier.
#[derive(Clone)]
pub struct WeComCipher {
    corp_id: String,
    token: String,
    key: [u8; AES_KEY_BYTES],
    iv: [u8; AES_BLOCK_BYTES],
}

impl fmt::Debug for WeComCipher {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("WeComCipher")
            .field("corp_id", &self.corp_id)
            .field("token", &"[REDACTED]")
            .field("key", &"[REDACTED]")
            .field("iv", &"[REDACTED]")
            .finish()
    }
}

impl WeComCipher {
    /// Constructs a [`WeComCipher`] from `corp_id`, `token` (`<= 32` bytes), and
    /// 43-character Base64 `encoding_aes_key`.
    pub fn new(
        corp_id: impl Into<String>,
        token: impl Into<String>,
        encoding_aes_key: &str,
    ) -> Result<Self, WeComCryptoError> {
        let corp_id = corp_id.into();
        if corp_id.trim().is_empty() {
            return Err(WeComCryptoError::EmptyCorpId);
        }

        let token = token.into();
        validate_callback_token(&token)?;

        let trimmed_key = encoding_aes_key.trim();
        if trimmed_key.len() != ENCODING_AES_KEY_LEN {
            return Err(WeComCryptoError::InvalidEncodingAesKeyLength);
        }

        let mut padded_b64 = String::with_capacity(ENCODING_AES_KEY_LEN + 1);
        padded_b64.push_str(trimmed_key);
        padded_b64.push('=');

        let decoded = WECOM_AES_KEY_B64
            .decode(padded_b64.as_bytes())
            .map_err(|_| WeComCryptoError::InvalidEncodingAesKeyBase64)?;
        if decoded.len() != AES_KEY_BYTES {
            return Err(WeComCryptoError::InvalidAesKeySize(decoded.len()));
        }

        let mut key = [0u8; AES_KEY_BYTES];
        key.copy_from_slice(&decoded);

        let mut iv = [0u8; AES_BLOCK_BYTES];
        iv.copy_from_slice(&decoded[..AES_BLOCK_BYTES]);

        Ok(Self {
            corp_id,
            token,
            key,
            iv,
        })
    }

    /// Returns the configured WeCom CorpID.
    #[must_use]
    #[allow(dead_code)]
    pub fn corp_id(&self) -> &str {
        &self.corp_id
    }

    /// Returns the configured WeCom callback token.
    #[must_use]
    #[allow(dead_code)]
    pub fn token(&self) -> &str {
        &self.token
    }

    /// Computes SHA-1 `msg_signature` using this cipher's configured token.
    #[must_use]
    #[allow(dead_code)]
    pub fn sign(&self, timestamp: &str, nonce: &str, encrypt: &str) -> String {
        compute_signature(&self.token, timestamp, nonce, encrypt)
    }

    /// Verifies SHA-1 `msg_signature` using this cipher's configured token.
    pub fn verify_signature(
        &self,
        timestamp: &str,
        nonce: &str,
        encrypt: &str,
        provided_signature: &str,
    ) -> Result<(), WeComCryptoError> {
        verify_signature(&self.token, timestamp, nonce, encrypt, provided_signature)
    }

    /// Encrypts `plaintext` into Base64 ciphertext using official WeCom AES-256-CBC PKCS#7 framing:
    /// `16B random || 4B big-endian msg_len || msg_bytes || corp_id` padded to a 32-byte multiple.
    #[allow(dead_code)]
    pub fn encrypt(&self, plaintext: &str) -> Result<String, WeComCryptoError> {
        let random_bytes = *Uuid::new_v4().as_bytes();
        self.encrypt_with_random(plaintext, random_bytes)
    }

    /// Deterministic encryption variant accepting explicit 16 random bytes (useful for testing).
    #[allow(dead_code)]
    pub fn encrypt_with_random(
        &self,
        plaintext: &str,
        random_bytes: [u8; AES_BLOCK_BYTES],
    ) -> Result<String, WeComCryptoError> {
        let msg_bytes = plaintext.as_bytes();
        if msg_bytes.len() > MAX_PLAINTEXT_BYTES {
            return Err(WeComCryptoError::PlaintextTooLarge);
        }
        let msg_len_u32 =
            u32::try_from(msg_bytes.len()).map_err(|_| WeComCryptoError::PlaintextTooLarge)?;
        let corp_bytes = self.corp_id.as_bytes();

        let unpadded_len = AES_BLOCK_BYTES + 4 + msg_bytes.len() + corp_bytes.len();
        let pad_len = WECOM_PKCS7_BLOCK_SIZE - (unpadded_len % WECOM_PKCS7_BLOCK_SIZE);
        let pad_byte = u8::try_from(pad_len).map_err(|_| WeComCryptoError::CipherFailure)?;

        let mut buf = Vec::with_capacity(unpadded_len + pad_len);
        buf.extend_from_slice(&random_bytes);
        buf.extend_from_slice(&msg_len_u32.to_be_bytes());
        buf.extend_from_slice(msg_bytes);
        buf.extend_from_slice(corp_bytes);
        buf.resize(unpadded_len + pad_len, pad_byte);

        let total_len = buf.len();
        let encryptor = Aes256CbcEnc::new(&self.key.into(), &self.iv.into());
        let encrypted = encryptor
            .encrypt_padded_mut::<NoPadding>(&mut buf, total_len)
            .map_err(|_| WeComCryptoError::CipherFailure)?;

        Ok(BASE64_STANDARD.encode(encrypted))
    }

    /// Decrypts a Base64-encoded WeCom ciphertext, validating PKCS#7 padding and verifying that
    /// the trailing `corp_id` matches this cipher's configured `corp_id`.
    pub fn decrypt(&self, ciphertext_b64: &str) -> Result<String, WeComCryptoError> {
        let mut buf = BASE64_STANDARD
            .decode(ciphertext_b64.trim().as_bytes())
            .map_err(|_| WeComCryptoError::InvalidCiphertextBase64)?;
        if buf.is_empty() || buf.len() % AES_BLOCK_BYTES != 0 {
            return Err(WeComCryptoError::InvalidCiphertextLength);
        }

        let decryptor = Aes256CbcDec::new(&self.key.into(), &self.iv.into());
        let decrypted = decryptor
            .decrypt_padded_mut::<NoPadding>(&mut buf)
            .map_err(|_| WeComCryptoError::CipherFailure)?;

        let unpadded = strip_pkcs7_padding(decrypted)?;
        if unpadded.len() < AES_BLOCK_BYTES + 4 {
            return Err(WeComCryptoError::MalformedPayload);
        }

        let msg_len_bytes = [unpadded[16], unpadded[17], unpadded[18], unpadded[19]];
        let msg_len = u32::from_be_bytes(msg_len_bytes) as usize;
        let msg_end = (AES_BLOCK_BYTES + 4)
            .checked_add(msg_len)
            .ok_or(WeComCryptoError::MalformedPayload)?;
        if msg_end > unpadded.len() {
            return Err(WeComCryptoError::MalformedPayload);
        }

        let msg_bytes = &unpadded[AES_BLOCK_BYTES + 4..msg_end];
        let recv_corp_id = &unpadded[msg_end..];
        if !constant_time_eq(recv_corp_id, self.corp_id.as_bytes()) {
            return Err(WeComCryptoError::CorpIdMismatch);
        }

        String::from_utf8(msg_bytes.to_vec()).map_err(|_| WeComCryptoError::InvalidUtf8)
    }
}

/// Validates and strips PKCS#7 padding (supporting both WeCom 32-byte and standard 16-byte blocks)
/// using a constant-time scan over the padding bytes.
fn strip_pkcs7_padding(data: &[u8]) -> Result<&[u8], WeComCryptoError> {
    let Some(&last_byte) = data.last() else {
        return Err(WeComCryptoError::InvalidPadding);
    };
    let pad_len = usize::from(last_byte);
    if pad_len == 0 || pad_len > WECOM_PKCS7_BLOCK_SIZE || pad_len > data.len() {
        return Err(WeComCryptoError::InvalidPadding);
    }

    let split_at = data.len() - pad_len;
    let mut diff = 0u8;
    for &b in &data[split_at..] {
        diff |= b ^ last_byte;
    }
    if diff != 0 {
        return Err(WeComCryptoError::InvalidPadding);
    }

    Ok(&data[..split_at])
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_CORP_ID: &str = "ww1234567890abcdef";
    const TEST_TOKEN: &str = "wecom_cb_token_2026";
    // 43-char Base64 string (decodes to 32 bytes when '=' is appended)
    const TEST_AES_KEY: &str = "jWmYm7qr5nMoAUwZRjGtBxmz3KA1tkAj3ykkR6q2B2C";

    #[test]
    fn aes_cbc_encrypt_decrypt_roundtrip_and_corpid_mismatch()
    -> Result<(), Box<dyn std::error::Error>> {
        let cipher = WeComCipher::new(TEST_CORP_ID, TEST_TOKEN, TEST_AES_KEY)?;
        assert_eq!(cipher.corp_id(), TEST_CORP_ID);
        let plaintext = "<xml><MsgType><![CDATA[text]]></MsgType><Content><![CDATA[hello 企业微信]]></Content></xml>";

        let encrypted = cipher.encrypt_with_random(plaintext, [0x42; 16])?;
        assert_ne!(encrypted, plaintext);

        let decrypted = cipher.decrypt(&encrypted)?;
        assert_eq!(decrypted, plaintext);

        // Wrong CorpID must be rejected even with the same AES key
        let wrong_corp_cipher = WeComCipher::new("ww_wrong_corp_id", TEST_TOKEN, TEST_AES_KEY)?;
        let err = wrong_corp_cipher.decrypt(&encrypted);
        assert_eq!(err, Err(WeComCryptoError::CorpIdMismatch));
        Ok(())
    }

    #[test]
    fn pkcs7_padding_boundary_and_corruption_checks() -> Result<(), Box<dyn std::error::Error>> {
        let cipher = WeComCipher::new(TEST_CORP_ID, TEST_TOKEN, TEST_AES_KEY)?;

        // Test lengths spanning an entire 32-byte block boundary (0..=64)
        for len in 0..=64 {
            let msg = "m".repeat(len);
            let enc = cipher.encrypt(&msg)?;
            let dec = cipher.decrypt(&enc)?;
            assert_eq!(dec, msg);
        }

        // Tampering with final ciphertext block breaks PKCS#7 padding or framing
        let enc = cipher.encrypt("sensitive payload")?;
        let mut raw = BASE64_STANDARD.decode(enc.as_bytes())?;
        let last_idx = raw.len() - 1;
        raw[last_idx] ^= 0xFF;
        let tampered_b64 = BASE64_STANDARD.encode(&raw);
        assert!(cipher.decrypt(&tampered_b64).is_err());

        // Non-block-aligned ciphertext is rejected immediately
        let short_b64 = BASE64_STANDARD.encode([1u8; 15]);
        assert_eq!(
            cipher.decrypt(&short_b64),
            Err(WeComCryptoError::InvalidCiphertextLength)
        );
        Ok(())
    }

    #[test]
    fn rejects_invalid_encoding_aes_key() {
        assert_eq!(
            WeComCipher::new(TEST_CORP_ID, TEST_TOKEN, "too_short").err(),
            Some(WeComCryptoError::InvalidEncodingAesKeyLength)
        );
        let invalid_chars = "!".repeat(ENCODING_AES_KEY_LEN);
        assert_eq!(
            WeComCipher::new(TEST_CORP_ID, TEST_TOKEN, &invalid_chars).err(),
            Some(WeComCryptoError::InvalidEncodingAesKeyBase64)
        );
    }

    #[test]
    fn sha1_signature_computation_and_verification() -> Result<(), Box<dyn std::error::Error>> {
        let cipher = WeComCipher::new(TEST_CORP_ID, TEST_TOKEN, TEST_AES_KEY)?;
        let ts = "1700000100";
        let nonce = "nonce-abc-123";
        let enc = cipher.encrypt("ping")?;

        let sig = cipher.sign(ts, nonce, &enc);
        assert_eq!(sig.len(), 40);
        cipher.verify_signature(ts, nonce, &enc, &sig)?;
        // Uppercase hex is accepted consistently
        cipher.verify_signature(ts, nonce, &enc, &sig.to_ascii_uppercase())?;

        // Tampered signature rejected
        let mut tampered = sig.clone();
        tampered.pop();
        tampered.push(if sig.ends_with('0') { '1' } else { '0' });
        assert_eq!(
            cipher.verify_signature(ts, nonce, &enc, &tampered),
            Err(WeComCryptoError::InvalidSignature)
        );
        // Short signature rejected
        assert_eq!(
            cipher.verify_signature(ts, nonce, &enc, "deadbeef"),
            Err(WeComCryptoError::InvalidSignature)
        );
        Ok(())
    }

    #[test]
    fn timestamp_skew_enforces_plus_minus_300s() -> Result<(), Box<dyn std::error::Error>> {
        let now = 1_700_000_000i64;
        assert_eq!(validate_timestamp_skew("1700000000", now)?, now);
        assert_eq!(validate_timestamp_skew("1699999700", now)?, now - 300);
        assert_eq!(validate_timestamp_skew("1700000300", now)?, now + 300);

        assert_eq!(
            validate_timestamp_skew("1699999699", now),
            Err(WeComCryptoError::TimestampExpired {
                skew_secs: 301,
                max_skew_secs: 300,
            })
        );
        assert_eq!(
            validate_timestamp_skew("1700000301", now),
            Err(WeComCryptoError::TimestampExpired {
                skew_secs: 301,
                max_skew_secs: 300,
            })
        );
        assert_eq!(
            validate_timestamp_skew("not-a-timestamp", now),
            Err(WeComCryptoError::InvalidTimestamp)
        );
        Ok(())
    }

    #[test]
    fn bounded_nonce_cache_blocks_replays_and_evicts_bounded()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut guard = NonceReplayGuard::new(3, 600);
        let t0 = 1_700_000_000i64;

        guard.check_and_record("n1", t0)?;
        guard.check_and_record("n2", t0 + 1)?;
        guard.check_and_record("n3", t0 + 2)?;
        assert_eq!(guard.len(), 3);

        // Replay within TTL rejected
        assert_eq!(
            guard.check_and_record("n2", t0 + 10),
            Err(WeComCryptoError::ReplayedNonce)
        );

        // Capacity bound evicts oldest (n1)
        guard.check_and_record("n4", t0 + 3)?;
        assert_eq!(guard.len(), 3);

        // TTL expiry allows reuse after 600s (n2 at t0+1, n3 at t0+2, n4 at t0+3 all expire by t0+604)
        guard.check_and_record("n2", t0 + 604)?;
        assert_eq!(guard.len(), 1);
        Ok(())
    }

    #[test]
    fn callback_token_enforces_strict_32_byte_limit() -> Result<(), Box<dyn std::error::Error>> {
        let exact_32 = "a".repeat(32);
        validate_callback_token(&exact_32)?;
        let cipher = WeComCipher::new(TEST_CORP_ID, &exact_32, TEST_AES_KEY)?;
        assert_eq!(cipher.token(), exact_32);

        let over_32 = "a".repeat(33);
        assert_eq!(
            validate_callback_token(&over_32),
            Err(WeComCryptoError::CallbackTokenTooLong { len: 33, max: 32 })
        );
        assert_eq!(
            WeComCipher::new(TEST_CORP_ID, &over_32, TEST_AES_KEY).err(),
            Some(WeComCryptoError::CallbackTokenTooLong { len: 33, max: 32 })
        );

        // 11 CJK chars = 33 UTF-8 bytes -> must fail byte-length check!
        let cjk_33_bytes = "企业微信回调令牌超长了";
        assert_eq!(cjk_33_bytes.len(), 33);
        assert_eq!(
            validate_callback_token(cjk_33_bytes),
            Err(WeComCryptoError::CallbackTokenTooLong { len: 33, max: 32 })
        );

        assert_eq!(
            validate_callback_token(""),
            Err(WeComCryptoError::EmptyCallbackToken)
        );
        Ok(())
    }
}
