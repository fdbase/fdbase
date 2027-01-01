//! Enterprise "Right to be Forgotten" (RTBF) audit proof generator & verifier (zero I/O).
//!
//! Produces a deterministic, JSON-serializable compliance proof recording the purge time window,
//! purged entry/version counts, tombstone fingerprint count, operator, and a verifiable SHA-256
//! integrity checksum without leaking raw deleted content.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Input parameters for constructing a [`RightToBeForgottenProof`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RightToBeForgottenInput {
    pub proof_id: String,
    pub org_id: String,
    pub space_id: String,
    pub subject_identifier: String,
    pub operator_id: String,
    pub window_start: DateTime<Utc>,
    pub window_end: DateTime<Utc>,
    pub generated_at: DateTime<Utc>,
    pub purged_entry_count: u64,
    pub purged_version_count: u64,
    /// Hex fingerprints of tombstones created/retained to prevent resurrection.
    pub tombstone_fingerprints: Vec<String>,
}

/// Verifiable enterprise compliance certificate for a Right-to-be-Forgotten memory purge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RightToBeForgottenProof {
    pub schema_version: u32,
    pub proof_id: String,
    pub org_id: String,
    pub space_id: String,
    pub subject_identifier: String,
    pub operator_id: String,
    pub window_start: DateTime<Utc>,
    pub window_end: DateTime<Utc>,
    pub generated_at: DateTime<Utc>,
    pub purged_entry_count: u64,
    pub purged_version_count: u64,
    pub tombstone_fingerprint_count: u64,
    /// SHA-256 digest of the sorted, deduplicated tombstone fingerprints.
    pub tombstone_fingerprints_digest: String,
    /// Deterministic SHA-256 signature checksum over all canonical proof fields.
    pub sha256_checksum: String,
}

impl RightToBeForgottenProof {
    /// Current canonical proof schema version.
    pub const SCHEMA_VERSION: u32 = 1;

    /// Generates a signed [`RightToBeForgottenProof`] from purge execution metadata.
    #[must_use]
    pub fn generate(input: RightToBeForgottenInput) -> Self {
        let mut unique_fps: Vec<String> = input
            .tombstone_fingerprints
            .into_iter()
            .map(|fp| fp.trim().to_ascii_lowercase())
            .filter(|fp| !fp.is_empty())
            .collect();
        unique_fps.sort();
        unique_fps.dedup();

        let tombstone_fingerprint_count = u64::try_from(unique_fps.len()).unwrap_or(u64::MAX);
        let tombstone_fingerprints_digest = compute_fingerprints_digest(&unique_fps);

        let mut proof = Self {
            schema_version: Self::SCHEMA_VERSION,
            proof_id: input.proof_id,
            org_id: input.org_id,
            space_id: input.space_id,
            subject_identifier: input.subject_identifier,
            operator_id: input.operator_id,
            window_start: input.window_start,
            window_end: input.window_end,
            generated_at: input.generated_at,
            purged_entry_count: input.purged_entry_count,
            purged_version_count: input.purged_version_count,
            tombstone_fingerprint_count,
            tombstone_fingerprints_digest,
            sha256_checksum: String::new(),
        };
        proof.sha256_checksum = proof.compute_checksum();
        proof
    }

    /// Recomputes the canonical SHA-256 checksum and returns `true` iff it matches
    /// `self.sha256_checksum`.
    #[must_use]
    pub fn verify_checksum(&self) -> bool {
        let expected = self.compute_checksum();
        constant_time_eq_ascii(self.sha256_checksum.as_bytes(), expected.as_bytes())
    }

    /// Serializes this proof as pretty-printed JSON suitable for audit export.
    pub fn to_json_pretty(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string_pretty(self)
    }

    /// Parses a proof from JSON without implicitly trusting its checksum (call
    /// [`Self::verify_checksum`] to validate integrity).
    pub fn from_json(json: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(json)
    }

    fn compute_checksum(&self) -> String {
        let mut hasher = Sha256::new();
        hash_field(
            &mut hasher,
            "schema_version",
            &self.schema_version.to_string(),
        );
        hash_field(&mut hasher, "proof_id", &self.proof_id);
        hash_field(&mut hasher, "org_id", &self.org_id);
        hash_field(&mut hasher, "space_id", &self.space_id);
        hash_field(&mut hasher, "subject_identifier", &self.subject_identifier);
        hash_field(&mut hasher, "operator_id", &self.operator_id);
        hash_field(&mut hasher, "window_start", &self.window_start.to_rfc3339());
        hash_field(&mut hasher, "window_end", &self.window_end.to_rfc3339());
        hash_field(&mut hasher, "generated_at", &self.generated_at.to_rfc3339());
        hash_field(
            &mut hasher,
            "purged_entry_count",
            &self.purged_entry_count.to_string(),
        );
        hash_field(
            &mut hasher,
            "purged_version_count",
            &self.purged_version_count.to_string(),
        );
        hash_field(
            &mut hasher,
            "tombstone_fingerprint_count",
            &self.tombstone_fingerprint_count.to_string(),
        );
        hash_field(
            &mut hasher,
            "tombstone_fingerprints_digest",
            &self.tombstone_fingerprints_digest,
        );
        hex::encode(hasher.finalize())
    }
}

fn compute_fingerprints_digest(sorted_fps: &[String]) -> String {
    let mut hasher = Sha256::new();
    for fp in sorted_fps {
        hasher.update(fp.as_bytes());
        hasher.update(b"\n");
    }
    hex::encode(hasher.finalize())
}

fn hash_field(hasher: &mut Sha256, label: &str, value: &str) {
    hasher.update(label.as_bytes());
    hasher.update(b"=");
    let len_bytes = (value.len() as u64).to_be_bytes();
    hasher.update(len_bytes);
    hasher.update(value.as_bytes());
    hasher.update(b"\x1f");
}

fn constant_time_eq_ascii(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn ts(day: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2027, 1, day, 9, 0, 0)
            .single()
            .unwrap_or_else(Utc::now)
    }

    #[test]
    fn generates_verifies_roundtrips_json_and_detects_tampering() {
        let proof = RightToBeForgottenProof::generate(RightToBeForgottenInput {
            proof_id: "rtbf-2027-0001".to_string(),
            org_id: "org-acme".to_string(),
            space_id: "space-legal".to_string(),
            subject_identifier: "user:alice@acme.example".to_string(),
            operator_id: "admin:dpo-1".to_string(),
            window_start: ts(1),
            window_end: ts(30),
            generated_at: ts(31),
            purged_entry_count: 14,
            purged_version_count: 42,
            tombstone_fingerprints: vec![
                "bbbb".to_string(),
                "AAAA".to_string(),
                "aaaa".to_string(), // duplicate normalized away
            ],
        });

        assert_eq!(proof.tombstone_fingerprint_count, 2);
        assert_eq!(proof.sha256_checksum.len(), 64);
        assert!(proof.verify_checksum());

        let json = proof.to_json_pretty();
        assert!(json.is_ok());
        if let Ok(serialized) = json {
            let parsed = RightToBeForgottenProof::from_json(&serialized);
            assert!(parsed.is_ok());
            if let Ok(mut restored) = parsed {
                assert_eq!(restored, proof);
                assert!(restored.verify_checksum());

                // Tampering with any field must invalidate the checksum.
                restored.purged_entry_count = 13;
                assert!(!restored.verify_checksum());
            }
        }
    }
}
