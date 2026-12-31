//! Ed25519 release signing/verification, SPKI PEM encoding/parsing, keyring management,
//! and SHA-256 artifact integrity checks.

use std::collections::HashSet;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use fdbase_proto::AppError;
use rand::rngs::OsRng;
use sha2::{Digest, Sha256};

/// RFC 8410 SubjectPublicKeyInfo (SPKI) DER prefix for a 32-byte Ed25519 public key.
const ED25519_SPKI_DER_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

const PEM_PUBLIC_KEY_HEADER: &str = "-----BEGIN PUBLIC KEY-----";
const PEM_PUBLIC_KEY_FOOTER: &str = "-----END PUBLIC KEY-----";

/// Generates a fresh Ed25519 keypair encoded as standard base64 `(secret_key_b64, public_key_b64)`.
#[must_use]
pub fn generate_keypair() -> (String, String) {
    let signing_key = SigningKey::generate(&mut OsRng);
    let verifying_key = signing_key.verifying_key();
    let secret_b64 = STANDARD.encode(signing_key.to_bytes());
    let public_b64 = STANDARD.encode(verifying_key.to_bytes());
    (secret_b64, public_b64)
}

/// Encodes a 32-byte Ed25519 public key (raw base64 or SPKI PEM) into standard RFC 8410 SPKI PEM.
pub fn encode_spki_pem(public_key_b64: &str) -> Result<String, AppError> {
    let pk_bytes = parse_ed25519_public_key(public_key_b64)?;
    let mut der = [0u8; 44];
    der[..12].copy_from_slice(&ED25519_SPKI_DER_PREFIX);
    der[12..].copy_from_slice(&pk_bytes);
    let encoded = STANDARD.encode(der);
    Ok(format!(
        "{PEM_PUBLIC_KEY_HEADER}\n{encoded}\n{PEM_PUBLIC_KEY_FOOTER}\n"
    ))
}

/// Parses an Ed25519 public key from either standard RFC 8410 SPKI PEM or raw 32-byte base64.
pub fn parse_ed25519_public_key(raw: &str) -> Result<[u8; 32], AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("empty Ed25519 public key".into()));
    }

    let pk_bytes: [u8; 32] = if trimmed.contains(PEM_PUBLIC_KEY_HEADER) {
        let Some(after_header) = trimmed.strip_prefix(PEM_PUBLIC_KEY_HEADER) else {
            return Err(AppError::BadRequest(
                "invalid SPKI PEM: unexpected content before header".into(),
            ));
        };
        let Some(body) = after_header.strip_suffix(PEM_PUBLIC_KEY_FOOTER) else {
            return Err(AppError::BadRequest(
                "invalid SPKI PEM: missing or misplaced footer".into(),
            ));
        };
        let compact: String = body.chars().filter(|c| !c.is_ascii_whitespace()).collect();
        if compact.is_empty() {
            return Err(AppError::BadRequest("invalid SPKI PEM: empty body".into()));
        }
        let der = STANDARD
            .decode(&compact)
            .map_err(|err| AppError::BadRequest(format!("invalid SPKI PEM base64: {err}")))?;
        if der.len() != 44 {
            return Err(AppError::BadRequest(format!(
                "invalid Ed25519 SPKI DER length: expected 44 bytes, got {}",
                der.len()
            )));
        }
        if der[..12] != ED25519_SPKI_DER_PREFIX {
            return Err(AppError::BadRequest(
                "invalid Ed25519 SPKI DER prefix (expected RFC 8410 Ed25519 OID)".into(),
            ));
        }
        der[12..]
            .try_into()
            .map_err(|_| AppError::BadRequest("invalid Ed25519 SPKI key payload length".into()))?
    } else {
        let decoded = STANDARD
            .decode(trimmed)
            .map_err(|err| AppError::BadRequest(format!("invalid base64 public key: {err}")))?;
        decoded.try_into().map_err(|_| {
            AppError::BadRequest("invalid Ed25519 public key length (expected 32 bytes)".into())
        })?
    };

    let _ = VerifyingKey::from_bytes(&pk_bytes)
        .map_err(|err| AppError::BadRequest(format!("invalid Ed25519 public key: {err}")))?;
    Ok(pk_bytes)
}

/// Returns the canonical 64-character lowercase hex SHA-256 fingerprint of the 32-byte Ed25519
/// public key, independent of whether the input was raw base64 or SPKI PEM.
pub fn key_fingerprint_sha256(public_key_raw_or_pem: &str) -> Result<String, AppError> {
    let pk_bytes = parse_ed25519_public_key(public_key_raw_or_pem)?;
    Ok(sha256_hex(&pk_bytes))
}

/// Signs raw `payload` bytes with a base64-encoded 32-byte Ed25519 secret key,
/// returning a standard base64-encoded 64-byte signature.
pub fn sign_bytes(secret_key_b64: &str, payload: &[u8]) -> Result<String, AppError> {
    let decoded = STANDARD
        .decode(secret_key_b64.trim())
        .map_err(|err| AppError::BadRequest(format!("invalid base64 secret key: {err}")))?;
    let key_bytes: [u8; 32] = decoded.try_into().map_err(|_| {
        AppError::BadRequest("invalid Ed25519 secret key length (expected 32 bytes)".into())
    })?;
    let signing_key = SigningKey::from_bytes(&key_bytes);
    let signature = signing_key.sign(payload);
    Ok(STANDARD.encode(signature.to_bytes()))
}

/// Strictly verifies a base64-encoded Ed25519 signature over `payload` against a public key
/// encoded as either raw 32-byte base64 or RFC 8410 SPKI PEM.
pub fn verify_ed25519(
    public_key_raw_or_pem: &str,
    payload: &[u8],
    signature_b64: &str,
) -> Result<(), AppError> {
    let pk_bytes = parse_ed25519_public_key(public_key_raw_or_pem)?;
    let verifying_key = VerifyingKey::from_bytes(&pk_bytes)
        .map_err(|err| AppError::BadRequest(format!("invalid Ed25519 public key: {err}")))?;

    let sig_decoded = STANDARD
        .decode(signature_b64.trim())
        .map_err(|err| AppError::BadRequest(format!("invalid base64 signature: {err}")))?;
    let sig_bytes: [u8; 64] = sig_decoded.try_into().map_err(|_| {
        AppError::BadRequest("invalid Ed25519 signature length (expected 64 bytes)".into())
    })?;
    let signature = Signature::from_bytes(&sig_bytes);

    verifying_key
        .verify_strict(payload, &signature)
        .map_err(|err| {
            AppError::BadRequest(format!("Ed25519 signature verification failed: {err}"))
        })
}

/// A named trusted Ed25519 public key entry inside a [`KeyRing`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedKey {
    pub key_id: String,
    pub public_key: String,
}

/// Keyring supporting key rotation, SPKI PEM or raw base64 keys, and explicit key revocation.
#[derive(Debug, Clone, Default)]
pub struct KeyRing {
    trusted: Vec<TrustedKey>,
    revoked_key_ids: HashSet<String>,
}

impl KeyRing {
    /// Creates a keyring containing a list of trusted keys.
    #[must_use]
    pub fn new(trusted: Vec<TrustedKey>) -> Self {
        Self {
            trusted,
            revoked_key_ids: HashSet::new(),
        }
    }

    /// Creates a keyring containing a single trusted key.
    #[must_use]
    pub fn from_single_key(key_id: impl Into<String>, public_key: impl Into<String>) -> Self {
        Self {
            trusted: vec![TrustedKey {
                key_id: key_id.into(),
                public_key: public_key.into(),
            }],
            revoked_key_ids: HashSet::new(),
        }
    }

    /// Appends another trusted key to the keyring (for key rotation).
    #[must_use]
    pub fn with_trusted_key(
        mut self,
        key_id: impl Into<String>,
        public_key: impl Into<String>,
    ) -> Self {
        self.trusted.push(TrustedKey {
            key_id: key_id.into(),
            public_key: public_key.into(),
        });
        self
    }

    /// Adds revoked key IDs or SHA-256 fingerprints that will always be rejected.
    #[must_use]
    pub fn with_revoked_key_ids<I, S>(mut self, iter: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        for raw in iter {
            let trimmed = raw.into().trim().to_string();
            if !trimmed.is_empty() {
                self.revoked_key_ids.insert(trimmed);
            }
        }
        self
    }

    /// Returns `true` if `key_id_or_fingerprint` is present in the revocation set.
    #[must_use]
    pub fn is_revoked(&self, key_id_or_fingerprint: &str) -> bool {
        let trimmed = key_id_or_fingerprint.trim();
        self.revoked_key_ids.contains(trimmed)
            || self.revoked_key_ids.contains(&trimmed.to_ascii_lowercase())
    }

    /// Returns `true` when `candidate_key_id` matches either `verified_key_id` directly or the
    /// canonical SHA-256 fingerprint of the trusted key identified by `verified_key_id`.
    #[must_use]
    pub fn matches_key(&self, verified_key_id: &str, candidate_key_id: &str) -> bool {
        let candidate = candidate_key_id.trim();
        if verified_key_id == candidate {
            return true;
        }
        let candidate_lower = candidate.to_ascii_lowercase();
        self.trusted.iter().any(|key| {
            key.key_id == verified_key_id
                && key_fingerprint_sha256(&key.public_key)
                    .map(|fp| fp == candidate_lower)
                    .unwrap_or(false)
        })
    }

    /// Strictly verifies a detached Ed25519 signature over `payload` against active trusted keys.
    ///
    /// Returns the `key_id` of the active trusted key that verified the signature.
    pub fn verify_detached(
        &self,
        payload: &[u8],
        signature_b64: &str,
        key_id: Option<&str>,
    ) -> Result<String, AppError> {
        let requested_id = key_id.map(str::trim).filter(|id| !id.is_empty());
        if let Some(kid) = requested_id
            && self.is_revoked(kid)
        {
            return Err(AppError::Forbidden("signing key has been revoked".into()));
        }

        let mut active_checked = 0usize;
        let mut skipped_revoked = 0usize;

        for key in &self.trusted {
            let fingerprint = match key_fingerprint_sha256(&key.public_key) {
                Ok(fp) => fp,
                Err(_) => continue,
            };

            if let Some(kid) = requested_id {
                let matches = key.key_id == kid || fingerprint == kid.to_ascii_lowercase();
                if !matches {
                    continue;
                }
            }

            if self.is_revoked(&key.key_id) || self.is_revoked(&fingerprint) {
                skipped_revoked += 1;
                if requested_id.is_some() {
                    return Err(AppError::Forbidden("signing key has been revoked".into()));
                }
                continue;
            }

            active_checked += 1;
            if verify_ed25519(&key.public_key, payload, signature_b64).is_ok() {
                return Ok(key.key_id.clone());
            }
        }

        if active_checked == 0 && skipped_revoked > 0 {
            return Err(AppError::Forbidden("signing key has been revoked".into()));
        }

        Err(AppError::Forbidden(
            "Ed25519 detached signature verification failed".into(),
        ))
    }
}

/// Computes the lowercase hexadecimal SHA-256 digest of `payload`.
#[must_use]
pub fn sha256_hex(payload: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(payload);
    hex::encode(hasher.finalize())
}

/// Verifies `payload` against an expected hexadecimal SHA-256 digest using constant-time byte comparison.
pub fn verify_sha256(payload: &[u8], expected_hex: &str) -> Result<(), AppError> {
    let normalized = expected_hex.trim().to_ascii_lowercase();
    let expected_bytes = hex::decode(&normalized)
        .map_err(|err| AppError::BadRequest(format!("invalid expected SHA-256 hex: {err}")))?;
    if expected_bytes.len() != 32 {
        return Err(AppError::BadRequest(format!(
            "invalid SHA-256 digest length: expected 64 hex chars (32 bytes), got {} bytes",
            expected_bytes.len()
        )));
    }

    let actual_digest = Sha256::digest(payload);
    let mut diff: u8 = 0;
    for (a, b) in actual_digest.iter().zip(expected_bytes.iter()) {
        diff |= a ^ b;
    }

    if diff != 0 {
        return Err(AppError::BadRequest(format!(
            "SHA-256 checksum mismatch: expected {}, got {}",
            normalized,
            hex::encode(actual_digest)
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ed25519_keygen_sign_and_verify_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let (secret_b64, public_b64) = generate_keypair();
        let payload = b"fdbased release binary payload v0.2.0";

        let sig_b64 = sign_bytes(&secret_b64, payload)?;
        verify_ed25519(&public_b64, payload, &sig_b64)?;

        // Tampered payload must fail verification.
        let tampered = b"fdbased release binary payload v0.2.1";
        assert!(verify_ed25519(&public_b64, tampered, &sig_b64).is_err());

        // Wrong public key must fail verification.
        let (_other_secret, other_public) = generate_keypair();
        assert!(verify_ed25519(&other_public, payload, &sig_b64).is_err());

        // Malformed inputs must fail cleanly without panicking.
        assert!(sign_bytes("not-valid-b64!!!", payload).is_err());
        assert!(verify_ed25519("not-valid-b64!!!", payload, &sig_b64).is_err());
        assert!(verify_ed25519(&public_b64, payload, "short").is_err());
        Ok(())
    }

    #[test]
    fn spki_pem_encode_parse_fingerprint_and_verify_roundtrip()
    -> Result<(), Box<dyn std::error::Error>> {
        let (secret_b64, public_b64) = generate_keypair();
        let pem = encode_spki_pem(&public_b64)?;
        assert!(pem.starts_with(PEM_PUBLIC_KEY_HEADER));
        assert!(pem.trim_end().ends_with(PEM_PUBLIC_KEY_FOOTER));

        let raw_bytes = parse_ed25519_public_key(&public_b64)?;
        let pem_bytes = parse_ed25519_public_key(&pem)?;
        assert_eq!(raw_bytes, pem_bytes);

        let fp_raw = key_fingerprint_sha256(&public_b64)?;
        let fp_pem = key_fingerprint_sha256(&pem)?;
        assert_eq!(fp_raw.len(), 64);
        assert_eq!(fp_raw, fp_pem);

        let payload = b"manifest bytes verified via SPKI PEM";
        let sig_b64 = sign_bytes(&secret_b64, payload)?;
        verify_ed25519(&pem, payload, &sig_b64)?;

        // Reject PEM with wrong DER prefix.
        let mut bad_der = [0u8; 44];
        bad_der[..12].copy_from_slice(&ED25519_SPKI_DER_PREFIX);
        bad_der[11] = 0x01;
        bad_der[12..].copy_from_slice(&raw_bytes);
        let bad_pem = format!(
            "{PEM_PUBLIC_KEY_HEADER}\n{}\n{PEM_PUBLIC_KEY_FOOTER}\n",
            STANDARD.encode(bad_der)
        );
        assert!(parse_ed25519_public_key(&bad_pem).is_err());
        Ok(())
    }

    #[test]
    fn keyring_rotation_and_revoked_key_rejection() -> Result<(), Box<dyn std::error::Error>> {
        let (sec1, pub1) = generate_keypair();
        let (sec2, pub2) = generate_keypair();
        let pem2 = encode_spki_pem(&pub2)?;
        let fp1 = key_fingerprint_sha256(&pub1)?;
        let fp2 = key_fingerprint_sha256(&pem2)?;

        let payload = b"release manifest v0.3.0";
        let sig1 = sign_bytes(&sec1, payload)?;
        let sig2 = sign_bytes(&sec2, payload)?;

        let ring = KeyRing::from_single_key("key-1", &pub1).with_trusted_key("key-2", &pem2);
        assert_eq!(ring.verify_detached(payload, &sig1, None)?, "key-1");
        assert_eq!(ring.verify_detached(payload, &sig2, None)?, "key-2");
        assert_eq!(
            ring.verify_detached(payload, &sig2, Some("key-2"))?,
            "key-2"
        );

        // Revoking by logical key_id rejects immediately.
        let revoked_by_id = ring.clone().with_revoked_key_ids(["key-1"]);
        assert!(matches!(
            revoked_by_id.verify_detached(payload, &sig1, Some("key-1")),
            Err(AppError::Forbidden(_))
        ));
        assert!(matches!(
            revoked_by_id.verify_detached(payload, &sig1, None),
            Err(AppError::Forbidden(_))
        ));
        // Active key-2 still verifies.
        assert_eq!(
            revoked_by_id.verify_detached(payload, &sig2, None)?,
            "key-2"
        );

        // Revoking by SHA-256 fingerprint rejects even when key_id is not revoked directly.
        let revoked_by_fp = ring.with_revoked_key_ids([fp1.as_str(), fp2.as_str()]);
        assert!(matches!(
            revoked_by_fp.verify_detached(payload, &sig1, Some(&fp1)),
            Err(AppError::Forbidden(_))
        ));
        assert!(matches!(
            revoked_by_fp.verify_detached(payload, &sig2, None),
            Err(AppError::Forbidden(_))
        ));
        Ok(())
    }

    #[test]
    fn sha256_hex_and_verify_reject_mismatch() -> Result<(), Box<dyn std::error::Error>> {
        let payload = b"hello fdbase updater";
        let digest = sha256_hex(payload);
        assert_eq!(digest.len(), 64);

        // Lowercase and uppercase hex both verify.
        verify_sha256(payload, &digest)?;
        verify_sha256(payload, &digest.to_ascii_uppercase())?;

        // Tampered payload or mismatched digest must fail.
        assert!(verify_sha256(b"hello fdbase tampered", &digest).is_err());
        assert!(verify_sha256(payload, "0000").is_err());
        assert!(verify_sha256(payload, "zzzz").is_err());
        Ok(())
    }
}
