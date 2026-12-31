//! TUF-Lite signed extension registry client and Ed25519 SPKI/raw key verification.
//!
//! Enforces crypto-first pre-parse verification (signatures verified over raw bytes before JSON
//! parsing), key revocation, snapshot expiry, monotonic `seq` anti-rollback, and SSRF-safe
//! outbound URL validation.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, STANDARD_NO_PAD};
use chrono::{DateTime, Utc};
use ed25519_dalek::{Signature, VerifyingKey};
use fdbase_platform::netsec::{build_safe_http_client, validate_outbound_url_with_dns};
use fdbase_proto::AppError;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// Canonical schema version for TUF-Lite signed registry index snapshots.
pub const REGISTRY_INDEX_SCHEMA_VERSION_V1: &str = "fdbase.registry.index/v1";

/// RFC 8410 DER SubjectPublicKeyInfo (SPKI) prefix for Ed25519 public keys (12 bytes).
///
/// `SEQUENCE (42) { SEQUENCE (5) { OID 1.3.101.112 }, BIT STRING (33, 0 unused) }`
const ED25519_SPKI_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

const PEM_PUBLIC_KEY_HEADER: &str = "-----BEGIN PUBLIC KEY-----";
const PEM_PUBLIC_KEY_FOOTER: &str = "-----END PUBLIC KEY-----";

const DEFAULT_HTTP_TIMEOUT_SECS: u64 = 30;
const MAX_SIGNATURE_RESPONSE_BYTES: usize = 4 * 1024;
const MAX_SNAPSHOT_RESPONSE_BYTES: usize = 10 * 1024 * 1024;

/// Parses an Ed25519 public key from either standard RFC 8410 SPKI PEM
/// (`-----BEGIN PUBLIC KEY----- ... -----END PUBLIC KEY-----`, 44-byte DER)
/// or raw 32-byte (or 44-byte DER SPKI) base64.
pub fn parse_ed25519_public_key_pem_or_b64(input: &str) -> Result<[u8; 32], AppError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "Ed25519 public key must not be empty".into(),
        ));
    }

    let der_or_raw = if trimmed.contains(PEM_PUBLIC_KEY_HEADER) {
        let Some(after_header) = trimmed.strip_prefix(PEM_PUBLIC_KEY_HEADER) else {
            return Err(AppError::BadRequest(
                "malformed PEM public key header".into(),
            ));
        };
        let Some(body) = after_header.strip_suffix(PEM_PUBLIC_KEY_FOOTER) else {
            return Err(AppError::BadRequest(
                "malformed PEM public key footer".into(),
            ));
        };
        let compact: String = body.chars().filter(|c| !c.is_ascii_whitespace()).collect();
        if compact.is_empty() {
            return Err(AppError::BadRequest("empty PEM public key body".into()));
        }
        decode_base64_flexible(&compact)
            .map_err(|err| AppError::BadRequest(format!("invalid PEM public key base64: {err}")))?
    } else {
        let compact: String = trimmed
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect();
        decode_base64_flexible(&compact).map_err(|err| {
            AppError::BadRequest(format!("invalid base64 Ed25519 public key: {err}"))
        })?
    };

    let raw_bytes: [u8; 32] = if der_or_raw.len() == 44 {
        if der_or_raw[..ED25519_SPKI_PREFIX.len()] != ED25519_SPKI_PREFIX {
            return Err(AppError::BadRequest(
                "unsupported SPKI public key algorithm (expected RFC 8410 Ed25519)".into(),
            ));
        }
        let mut key = [0u8; 32];
        key.copy_from_slice(&der_or_raw[ED25519_SPKI_PREFIX.len()..]);
        key
    } else if der_or_raw.len() == 32 && !trimmed.contains(PEM_PUBLIC_KEY_HEADER) {
        let mut key = [0u8; 32];
        key.copy_from_slice(&der_or_raw);
        key
    } else {
        return Err(AppError::BadRequest(format!(
            "invalid Ed25519 public key length ({} bytes): expected 44-byte SPKI or 32-byte raw key",
            der_or_raw.len()
        )));
    };

    // Validate curve point decompression up front.
    VerifyingKey::from_bytes(&raw_bytes)
        .map_err(|err| AppError::BadRequest(format!("invalid Ed25519 public key point: {err}")))?;

    Ok(raw_bytes)
}

/// Encodes a 32-byte raw Ed25519 public key as standard RFC 8410 SPKI PEM.
#[must_use]
pub fn encode_ed25519_spki_pem(raw_public_key: &[u8; 32]) -> String {
    let mut der = [0u8; 44];
    der[..ED25519_SPKI_PREFIX.len()].copy_from_slice(&ED25519_SPKI_PREFIX);
    der[ED25519_SPKI_PREFIX.len()..].copy_from_slice(raw_public_key);
    let b64 = BASE64_STANDARD.encode(der);
    format!("{PEM_PUBLIC_KEY_HEADER}\n{b64}\n{PEM_PUBLIC_KEY_FOOTER}\n")
}

/// Verifies a detached base64 Ed25519 signature over `raw_bytes` using a SPKI PEM or raw base64
/// Ed25519 public key. Uses strict Ed25519 verification (`verify_strict`).
pub fn verify_ed25519_signature(
    raw_bytes: &[u8],
    detached_sig_b64: &str,
    public_key_pem_or_b64: &str,
) -> Result<(), AppError> {
    let key_bytes = parse_ed25519_public_key_pem_or_b64(public_key_pem_or_b64)?;
    let signature = decode_signature_b64(detached_sig_b64)?;
    let verifying_key = VerifyingKey::from_bytes(&key_bytes)
        .map_err(|err| AppError::BadRequest(format!("invalid Ed25519 public key: {err}")))?;

    verifying_key
        .verify_strict(raw_bytes, &signature)
        .map_err(|_| AppError::Forbidden("Ed25519 signature verification failed".into()))
}

fn decode_base64_flexible(compact: &str) -> Result<Vec<u8>, base64::DecodeError> {
    BASE64_STANDARD
        .decode(compact)
        .or_else(|_| STANDARD_NO_PAD.decode(compact))
}

fn decode_signature_b64(sig_b64: &str) -> Result<Signature, AppError> {
    let compact: String = sig_b64
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    if compact.is_empty() {
        return Err(AppError::Forbidden("detached signature is empty".into()));
    }
    let decoded = decode_base64_flexible(&compact)
        .map_err(|err| AppError::Forbidden(format!("invalid signature base64: {err}")))?;
    if decoded.len() != 64 {
        return Err(AppError::Forbidden(format!(
            "invalid Ed25519 signature length ({} bytes): expected 64",
            decoded.len()
        )));
    }
    let mut sig_bytes = [0u8; 64];
    sig_bytes.copy_from_slice(&decoded);
    Ok(Signature::from_bytes(&sig_bytes))
}

/// Trust store holding pinned Ed25519 registry signing keys and revoked key IDs.
#[derive(Debug, Clone, Default)]
pub struct RegistryTrustStore {
    trusted_keys: HashMap<String, [u8; 32]>,
    revoked_key_ids: HashSet<String>,
}

impl RegistryTrustStore {
    /// Creates an empty trust store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a trusted Ed25519 signing key under `key_id` (SPKI PEM or raw base64).
    pub fn add_trusted_key(
        &mut self,
        key_id: impl Into<String>,
        pem_or_b64: &str,
    ) -> Result<(), AppError> {
        let key_id = key_id.into();
        if key_id.trim().is_empty() {
            return Err(AppError::BadRequest(
                "registry key_id must not be empty".into(),
            ));
        }
        let parsed = parse_ed25519_public_key_pem_or_b64(pem_or_b64)?;
        self.trusted_keys.insert(key_id, parsed);
        Ok(())
    }

    /// Permanently marks `key_id` as revoked in this trust store.
    pub fn revoke_key(&mut self, key_id: impl Into<String>) {
        self.revoked_key_ids.insert(key_id.into());
    }

    /// Returns `true` if `key_id` has been revoked.
    #[must_use]
    pub fn is_revoked(&self, key_id: &str) -> bool {
        self.revoked_key_ids.contains(key_id)
    }

    /// Verifies `sig_b64` over `raw_bytes` BEFORE any JSON deserialization occurs.
    ///
    /// Returns the verifying `key_id` on success. Rejects revoked keys immediately with
    /// [`AppError::Forbidden`].
    pub fn verify_pre_parse(
        &self,
        raw_bytes: &[u8],
        sig_b64: &str,
        key_id: Option<&str>,
    ) -> Result<String, AppError> {
        let signature = decode_signature_b64(sig_b64)?;

        if let Some(kid) = key_id {
            if self.revoked_key_ids.contains(kid) {
                return Err(AppError::Forbidden(
                    "registry signing key is revoked".into(),
                ));
            }
            let key_bytes = self.trusted_keys.get(kid).ok_or_else(|| {
                AppError::Forbidden(format!("untrusted registry signing key '{kid}'"))
            })?;
            let verifying_key = VerifyingKey::from_bytes(key_bytes).map_err(|err| {
                AppError::Internal(format!("invalid stored verifying key: {err}"))
            })?;
            verifying_key
                .verify_strict(raw_bytes, &signature)
                .map_err(|_| {
                    AppError::Forbidden("registry signature verification failed".into())
                })?;
            return Ok(kid.to_string());
        }

        if self.trusted_keys.is_empty() {
            return Err(AppError::Forbidden(
                "no trusted registry signing keys configured".into(),
            ));
        }

        let mut matched_revoked = false;
        for (kid, key_bytes) in &self.trusted_keys {
            let Ok(verifying_key) = VerifyingKey::from_bytes(key_bytes) else {
                continue;
            };
            if verifying_key.verify_strict(raw_bytes, &signature).is_ok() {
                if self.revoked_key_ids.contains(kid) {
                    matched_revoked = true;
                    continue;
                }
                return Ok(kid.clone());
            }
        }

        if matched_revoked {
            return Err(AppError::Forbidden(
                "registry signing key is revoked".into(),
            ));
        }

        Err(AppError::Forbidden(
            "registry signature verification failed".into(),
        ))
    }
}

/// Signed TUF-Lite registry index snapshot metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RegistryIndexSnapshot {
    pub schema_version: String,
    pub seq: u64,
    pub published_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub key_id: String,
    #[serde(default)]
    pub revoked_key_ids: Vec<String>,
    pub entries: Vec<RegistryPackageEntry>,
}

/// Individual signed `.fdbpkg` package entry inside a [`RegistryIndexSnapshot`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RegistryPackageEntry {
    pub id: String,
    pub slug: String,
    pub version: String,
    pub tier: String,
    pub download_url: String,
    pub sha256: String,
    pub signature_b64: String,
    pub size_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key_id: Option<String>,
}

/// Stateless TUF-Lite verifier enforcing pre-parse Ed25519 verification, expiry,
/// monotonic anti-rollback `seq`, key revocation, and SSRF-safe entry URLs.
pub struct TufLiteVerifier;

impl TufLiteVerifier {
    /// Verifies a signed registry snapshot with strict public-internet-only URL validation.
    pub fn verify_snapshot_bytes(
        raw_json: &[u8],
        detached_sig_b64: &str,
        trust: &RegistryTrustStore,
        last_seen_seq: u64,
        now: DateTime<Utc>,
    ) -> Result<RegistryIndexSnapshot, AppError> {
        Self::verify_snapshot_bytes_with_options(
            raw_json,
            detached_sig_b64,
            trust,
            last_seen_seq,
            now,
            false,
        )
    }

    /// Verifies a signed registry snapshot with configurable private-URL allowance (for local
    /// integration tests; IMDS/link-local targets remain unconditionally blocked).
    pub fn verify_snapshot_bytes_with_options(
        raw_json: &[u8],
        detached_sig_b64: &str,
        trust: &RegistryTrustStore,
        last_seen_seq: u64,
        now: DateTime<Utc>,
        allow_private_urls: bool,
    ) -> Result<RegistryIndexSnapshot, AppError> {
        // 1. Crypto-first pre-parse verification over raw bytes BEFORE touching JSON.
        let verified_key_id = trust.verify_pre_parse(raw_json, detached_sig_b64, None)?;

        // 2. Parse snapshot JSON and check schema_version.
        let snapshot: RegistryIndexSnapshot = serde_json::from_slice(raw_json).map_err(|err| {
            AppError::BadRequest(format!("invalid registry snapshot JSON: {err}"))
        })?;

        if snapshot.schema_version != REGISTRY_INDEX_SCHEMA_VERSION_V1 {
            return Err(AppError::BadRequest(format!(
                "unsupported registry snapshot schema_version '{}': expected '{REGISTRY_INDEX_SCHEMA_VERSION_V1}'",
                snapshot.schema_version
            )));
        }

        // 3. Verify snapshot.key_id matches verifying key and is not revoked anywhere.
        if snapshot.key_id != verified_key_id {
            return Err(AppError::Forbidden(format!(
                "registry snapshot key_id '{}' does not match verifying key '{}'",
                snapshot.key_id, verified_key_id
            )));
        }
        if trust.is_revoked(&snapshot.key_id)
            || snapshot
                .revoked_key_ids
                .iter()
                .any(|k| k == &snapshot.key_id)
        {
            return Err(AppError::Forbidden(
                "registry signing key is revoked".into(),
            ));
        }

        // 4. Expiry check.
        if snapshot.expires_at <= now {
            return Err(AppError::Forbidden("registry snapshot expired".into()));
        }

        // 5. Anti-rollback monotonic sequence number check.
        if snapshot.seq <= last_seen_seq {
            return Err(AppError::Forbidden(
                "registry snapshot seq rollback detected".into(),
            ));
        }

        // 6. Validate every package entry's sha256, optional key_id, and SSRF-safe download_url.
        for entry in &snapshot.entries {
            if !is_valid_sha256_hex(&entry.sha256) {
                return Err(AppError::BadRequest(format!(
                    "registry entry '{}' has invalid sha256 '{}'",
                    entry.id, entry.sha256
                )));
            }
            if let Some(entry_kid) = &entry.key_id
                && (trust.is_revoked(entry_kid)
                    || snapshot.revoked_key_ids.iter().any(|k| k == entry_kid))
            {
                return Err(AppError::Forbidden(format!(
                    "registry entry '{}' uses revoked signing key '{entry_kid}'",
                    entry.id
                )));
            }
            validate_outbound_url_with_dns(&entry.download_url, allow_private_urls)?;
        }

        Ok(snapshot)
    }
}

/// Fetches a remote registry index JSON and its detached signature using an SSRF-hardened HTTP
/// client and verifies the snapshot via [`TufLiteVerifier`].
pub async fn fetch_verified_snapshot(
    index_url: &str,
    sig_url: &str,
    trust: &RegistryTrustStore,
    last_seen_seq: u64,
    allow_private: bool,
) -> Result<RegistryIndexSnapshot, AppError> {
    validate_outbound_url_with_dns(index_url, allow_private)?;
    validate_outbound_url_with_dns(sig_url, allow_private)?;

    let client = build_safe_http_client(
        allow_private,
        Duration::from_secs(DEFAULT_HTTP_TIMEOUT_SECS),
    )?;

    let sig_bytes =
        fetch_bounded_bytes(&client, sig_url, MAX_SIGNATURE_RESPONSE_BYTES, "signature").await?;
    let sig_text = String::from_utf8(sig_bytes).map_err(|err| {
        AppError::BadRequest(format!("registry signature is not valid UTF-8: {err}"))
    })?;

    let index_bytes = fetch_bounded_bytes(
        &client,
        index_url,
        MAX_SNAPSHOT_RESPONSE_BYTES,
        "index snapshot",
    )
    .await?;

    TufLiteVerifier::verify_snapshot_bytes_with_options(
        &index_bytes,
        sig_text.trim(),
        trust,
        last_seen_seq,
        Utc::now(),
        allow_private,
    )
}

async fn fetch_bounded_bytes(
    client: &reqwest::Client,
    url: &str,
    max_bytes: usize,
    label: &str,
) -> Result<Vec<u8>, AppError> {
    let mut resp =
        client.get(url).send().await.map_err(|err| {
            AppError::Internal(format!("failed to fetch registry {label}: {err}"))
        })?;

    if !resp.status().is_success() {
        return Err(AppError::BadRequest(format!(
            "registry {label} request failed with HTTP {}",
            resp.status()
        )));
    }

    if let Some(len) = resp.content_length()
        && len > max_bytes as u64
    {
        return Err(AppError::BadRequest(format!(
            "registry {label} exceeds maximum size of {max_bytes} bytes"
        )));
    }

    let mut out = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|err| AppError::Internal(format!("failed to read registry {label} body: {err}")))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(AppError::BadRequest(format!(
                "registry {label} exceeds maximum size of {max_bytes} bytes"
            )));
        }
        out.extend_from_slice(&chunk);
    }

    Ok(out)
}

pub(crate) fn is_valid_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use chrono::Duration as ChronoDuration;
    use ed25519_dalek::{Signer, SigningKey};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    fn test_url(scheme: &str, authority: &str, path: &str) -> String {
        format!("{scheme}://{authority}{path}")
    }

    fn deterministic_signing_key(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32])
    }

    fn sign_b64(key: &SigningKey, data: &[u8]) -> String {
        let sig = key.sign(data);
        BASE64_STANDARD.encode(sig.to_bytes())
    }

    fn sample_snapshot(
        seq: u64,
        key_id: &str,
        expires_at: DateTime<Utc>,
        download_url: &str,
    ) -> RegistryIndexSnapshot {
        RegistryIndexSnapshot {
            schema_version: REGISTRY_INDEX_SCHEMA_VERSION_V1.to_string(),
            seq,
            published_at: Utc::now() - ChronoDuration::minutes(5),
            expires_at,
            key_id: key_id.to_string(),
            revoked_key_ids: Vec::new(),
            entries: vec![RegistryPackageEntry {
                id: "com.fdbase.feishu".to_string(),
                slug: "feishu".to_string(),
                version: "1.0.0".to_string(),
                tier: "sidecar".to_string(),
                download_url: download_url.to_string(),
                sha256: "a".repeat(64),
                signature_b64: BASE64_STANDARD.encode([7u8; 64]),
                size_bytes: 4096,
                key_id: Some(key_id.to_string()),
            }],
        }
    }

    #[test]
    fn parses_spki_pem_and_raw_base64_ed25519_keys() -> Result<(), Box<dyn std::error::Error>> {
        let signing = deterministic_signing_key(0x42);
        let raw_pub = signing.verifying_key().to_bytes();

        let spki_pem = encode_ed25519_spki_pem(&raw_pub);
        assert!(spki_pem.starts_with(PEM_PUBLIC_KEY_HEADER));
        assert!(spki_pem.trim_end().ends_with(PEM_PUBLIC_KEY_FOOTER));

        let parsed_from_pem = parse_ed25519_public_key_pem_or_b64(&spki_pem)?;
        assert_eq!(parsed_from_pem, raw_pub);

        let raw_b64 = BASE64_STANDARD.encode(raw_pub);
        let parsed_from_raw = parse_ed25519_public_key_pem_or_b64(&raw_b64)?;
        assert_eq!(parsed_from_raw, raw_pub);

        // Reject malformed PEM / wrong length / wrong OID prefix.
        assert!(parse_ed25519_public_key_pem_or_b64("").is_err());
        assert!(parse_ed25519_public_key_pem_or_b64("not-valid-b64!!!").is_err());
        let mut bad_spki = [0u8; 44];
        bad_spki[12..].copy_from_slice(&raw_pub);
        let bad_pem = format!(
            "{PEM_PUBLIC_KEY_HEADER}\n{}\n{PEM_PUBLIC_KEY_FOOTER}",
            BASE64_STANDARD.encode(bad_spki)
        );
        assert!(parse_ed25519_public_key_pem_or_b64(&bad_pem).is_err());
        Ok(())
    }

    #[test]
    fn valid_signed_snapshot_passes_verification() -> Result<(), Box<dyn std::error::Error>> {
        let signing = deterministic_signing_key(1);
        let pem = encode_ed25519_spki_pem(&signing.verifying_key().to_bytes());
        let mut trust = RegistryTrustStore::new();
        trust.add_trusted_key("root-2026", &pem)?;

        let now = Utc::now();
        let pkg_url = test_url(
            "https",
            "registry.fdbase.dev",
            "/packages/feishu-1.0.0.fdbpkg",
        );
        let snap = sample_snapshot(5, "root-2026", now + ChronoDuration::hours(24), &pkg_url);
        let raw_json = serde_json::to_vec(&snap)?;
        let sig_b64 = sign_b64(&signing, &raw_json);

        let verified = TufLiteVerifier::verify_snapshot_bytes(&raw_json, &sig_b64, &trust, 4, now)?;
        assert_eq!(verified.seq, 5);
        assert_eq!(verified.entries.len(), 1);
        assert_eq!(verified.key_id, "root-2026");
        Ok(())
    }

    #[test]
    fn rejects_tampered_json_wrong_sig_expired_rollback_revoked_and_ssrf()
    -> Result<(), Box<dyn std::error::Error>> {
        let signing = deterministic_signing_key(2);
        let other = deterministic_signing_key(3);
        let pem = encode_ed25519_spki_pem(&signing.verifying_key().to_bytes());
        let mut trust = RegistryTrustStore::new();
        trust.add_trusted_key("key-v1", &pem)?;

        let now = Utc::now();
        let valid_url = test_url(
            "https",
            "registry.fdbase.dev",
            "/packages/feishu-1.0.0.fdbpkg",
        );
        let snap = sample_snapshot(10, "key-v1", now + ChronoDuration::hours(12), &valid_url);
        let raw_json = serde_json::to_vec(&snap)?;
        let sig_b64 = sign_b64(&signing, &raw_json);

        // 1. 1-byte tampered JSON rejected pre-parse.
        let mut tampered = raw_json.clone();
        tampered[0] ^= 0x01;
        assert!(matches!(
            TufLiteVerifier::verify_snapshot_bytes(&tampered, &sig_b64, &trust, 9, now),
            Err(AppError::Forbidden(_))
        ));

        // 2. Wrong signature rejected.
        let wrong_sig = sign_b64(&other, &raw_json);
        assert!(matches!(
            TufLiteVerifier::verify_snapshot_bytes(&raw_json, &wrong_sig, &trust, 9, now),
            Err(AppError::Forbidden(_))
        ));

        // 3. Expired snapshot rejected.
        let expired_snap =
            sample_snapshot(10, "key-v1", now - ChronoDuration::seconds(1), &valid_url);
        let expired_json = serde_json::to_vec(&expired_snap)?;
        let expired_sig = sign_b64(&signing, &expired_json);
        assert!(matches!(
            TufLiteVerifier::verify_snapshot_bytes(&expired_json, &expired_sig, &trust, 9, now),
            Err(AppError::Forbidden(msg)) if msg.contains("expired")
        ));

        // 4. Rolled-back seq <= last_seen_seq rejected.
        assert!(matches!(
            TufLiteVerifier::verify_snapshot_bytes(&raw_json, &sig_b64, &trust, 10, now),
            Err(AppError::Forbidden(msg)) if msg.contains("rollback")
        ));
        assert!(matches!(
            TufLiteVerifier::verify_snapshot_bytes(&raw_json, &sig_b64, &trust, 11, now),
            Err(AppError::Forbidden(msg)) if msg.contains("rollback")
        ));

        // 5. Revoked key_id in trust store rejected.
        let mut revoked_trust = trust.clone();
        revoked_trust.revoke_key("key-v1");
        assert!(matches!(
            TufLiteVerifier::verify_snapshot_bytes(&raw_json, &sig_b64, &revoked_trust, 9, now),
            Err(AppError::Forbidden(msg)) if msg.contains("revoked")
        ));

        // 6. SSRF download_url (IMDS / private / loopback / NAT64) rejected.
        let ssrf_urls = [
            test_url("http", "169.254.169.254", "/latest/meta-data/"),
            test_url("http", "127.0.0.1:8080", "/evil.fdbpkg"),
            test_url("http", "10.0.0.5", "/evil.fdbpkg"),
            test_url("http", "[64:ff9b::a9fe:a9fe]", "/evil.fdbpkg"),
        ];
        for ssrf_url in &ssrf_urls {
            let ssrf_snap = sample_snapshot(10, "key-v1", now + ChronoDuration::hours(1), ssrf_url);
            let ssrf_json = serde_json::to_vec(&ssrf_snap)?;
            let ssrf_sig = sign_b64(&signing, &ssrf_json);
            assert!(
                matches!(
                    TufLiteVerifier::verify_snapshot_bytes(&ssrf_json, &ssrf_sig, &trust, 9, now),
                    Err(AppError::Forbidden(_))
                ),
                "expected SSRF download_url '{ssrf_url}' to be rejected"
            );
        }

        Ok(())
    }

    #[tokio::test]
    async fn fetch_verified_snapshot_works_over_local_http_when_allow_private()
    -> Result<(), Box<dyn std::error::Error>> {
        let signing = deterministic_signing_key(9);
        let pem = encode_ed25519_spki_pem(&signing.verifying_key().to_bytes());
        let mut trust = RegistryTrustStore::new();
        trust.add_trusted_key("local-test-key", &pem)?;

        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;

        let pkg_url = test_url("http", &addr.to_string(), "/packages/feishu.fdbpkg");
        let snap = sample_snapshot(
            42,
            "local-test-key",
            Utc::now() + ChronoDuration::hours(1),
            &pkg_url,
        );
        let raw_json = serde_json::to_vec(&snap)?;
        let sig_b64 = sign_b64(&signing, &raw_json);

        let json_body = raw_json.clone();
        let sig_body = sig_b64.clone();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 1024];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/");
                let (content_type, body): (&str, &[u8]) = if path == "/index.json.sig" {
                    ("text/plain", sig_body.as_bytes())
                } else {
                    ("application/json", &json_body)
                };
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = socket.write_all(header.as_bytes()).await;
                let _ = socket.write_all(body).await;
                let _ = socket.shutdown().await;
            }
        });

        let index_url = test_url("http", &addr.to_string(), "/index.json");
        let sig_url = test_url("http", &addr.to_string(), "/index.json.sig");
        let verified = fetch_verified_snapshot(&index_url, &sig_url, &trust, 41, true).await?;
        assert_eq!(verified.seq, 42);
        assert_eq!(verified.entries.len(), 1);

        let _ = server.await;
        Ok(())
    }
}
