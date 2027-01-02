//! Signed release manifest models, SemVer 2.0.0 comparison, and pre-parse detached signature verification.

use std::cmp::Ordering;
use std::fmt;

use chrono::{DateTime, Utc};
use fdbase_proto::AppError;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::crypto::KeyRing;

/// Single dot-separated identifier inside a SemVer 2.0.0 pre-release tag.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PreReleaseId {
    Num(u64),
    Alpha(String),
}

impl Ord for PreReleaseId {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Num(a), Self::Num(b)) => a.cmp(b),
            (Self::Alpha(a), Self::Alpha(b)) => a.cmp(b),
            (Self::Num(_), Self::Alpha(_)) => Ordering::Less,
            (Self::Alpha(_), Self::Num(_)) => Ordering::Greater,
        }
    }
}

impl PartialOrd for PreReleaseId {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl fmt::Display for PreReleaseId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Num(n) => write!(f, "{n}"),
            Self::Alpha(s) => f.write_str(s),
        }
    }
}

/// SemVer 2.0.0 semantic version preserving pre-release identifiers for exact precedence ordering.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub pre_release: Vec<PreReleaseId>,
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(
                || match (self.pre_release.is_empty(), other.pre_release.is_empty()) {
                    (true, true) => Ordering::Equal,
                    (true, false) => Ordering::Greater,
                    (false, true) => Ordering::Less,
                    (false, false) => self.pre_release.cmp(&other.pre_release),
                },
            )
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl SemVer {
    /// Parses a SemVer 2.0.0 version string such as `"0.1.0"`, `"v0.3.0-rc.1"`, or `"1.0.0-rc.2+build.9"`.
    pub fn parse(raw: &str) -> Result<Self, AppError> {
        let trimmed = raw.trim();
        let trimmed = trimmed.strip_prefix('v').unwrap_or(trimmed);
        // Strip optional build metadata (`+...`) which does not affect precedence.
        let without_build = trimmed.split('+').next().unwrap_or(trimmed);
        let (core, pre_opt) = match without_build.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (without_build, None),
        };

        let mut parts = core.split('.');
        let major = parse_component(parts.next(), raw)?;
        let minor = parse_component(parts.next(), raw)?;
        let patch = parse_component(parts.next(), raw)?;
        if parts.next().is_some() {
            return Err(AppError::BadRequest(format!(
                "invalid semver '{raw}': too many dot-separated components"
            )));
        }

        let mut pre_release = Vec::new();
        if let Some(pre_str) = pre_opt {
            if pre_str.is_empty() {
                return Err(AppError::BadRequest(format!(
                    "invalid semver '{raw}': empty pre-release tag"
                )));
            }
            for ident in pre_str.split('.') {
                if ident.is_empty() {
                    return Err(AppError::BadRequest(format!(
                        "invalid semver '{raw}': empty pre-release identifier"
                    )));
                }
                if !ident.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                    return Err(AppError::BadRequest(format!(
                        "invalid semver '{raw}': invalid character in pre-release '{ident}'"
                    )));
                }
                if ident.bytes().all(|b| b.is_ascii_digit()) {
                    match ident.parse::<u64>() {
                        Ok(num) => pre_release.push(PreReleaseId::Num(num)),
                        Err(_) => pre_release.push(PreReleaseId::Alpha(ident.to_string())),
                    }
                } else {
                    pre_release.push(PreReleaseId::Alpha(ident.to_string()));
                }
            }
        }

        Ok(Self {
            major,
            minor,
            patch,
            pre_release,
        })
    }
}

fn parse_component(part: Option<&str>, raw: &str) -> Result<u64, AppError> {
    let segment = part.ok_or_else(|| {
        AppError::BadRequest(format!(
            "invalid semver '{raw}': expected MAJOR.MINOR.PATCH"
        ))
    })?;
    if segment.is_empty() {
        return Err(AppError::BadRequest(format!(
            "invalid semver '{raw}': empty numeric component"
        )));
    }
    segment.parse::<u64>().map_err(|_| {
        AppError::BadRequest(format!("invalid semver component '{segment}' in '{raw}'"))
    })
}

impl fmt::Display for SemVer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.pre_release.is_empty() {
            f.write_str("-")?;
            for (idx, id) in self.pre_release.iter().enumerate() {
                if idx > 0 {
                    f.write_str(".")?;
                }
                write!(f, "{id}")?;
            }
        }
        Ok(())
    }
}

/// Returns `true` when `candidate` is strictly newer than `current` under SemVer 2.0.0 ordering.
pub fn is_newer_version(current: &str, candidate: &str) -> Result<bool, AppError> {
    let cur = SemVer::parse(current)?;
    let cand = SemVer::parse(candidate)?;
    Ok(cand > cur)
}

/// Single platform binary artifact entry inside a [`SignedReleaseManifest`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ReleaseArtifact {
    pub os: String,
    pub arch: String,
    pub url: String,
    pub sha256: String,
    pub signature_b64: String,
    pub size_bytes: u64,
}

/// Signed release manifest published alongside container images and static binaries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct SignedReleaseManifest {
    pub version: String,
    pub channel: String,
    pub min_compatible_version: String,
    pub published_at: DateTime<Utc>,
    #[serde(default)]
    pub seq: u64,
    #[serde(default)]
    pub expires_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub key_id: Option<String>,
    pub notes_md: String,
    pub artifacts: Vec<ReleaseArtifact>,
}

/// Policy governing pre-parse detached signature verification, anti-rollback `seq`, and expiry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ManifestVerifyPolicy {
    pub min_seq: u64,
    pub now: DateTime<Utc>,
    pub require_expires_at: bool,
}

impl Default for ManifestVerifyPolicy {
    fn default() -> Self {
        Self {
            min_seq: 0,
            now: Utc::now(),
            require_expires_at: false,
        }
    }
}

/// Verifies a detached Ed25519 signature over `raw_manifest_bytes` BEFORE parsing JSON, then
/// enforces key ID binding, `expires_at`, monotonic `seq` anti-rollback, and SemVer validity.
pub fn verify_and_parse_signed_manifest(
    raw_manifest_bytes: &[u8],
    detached_sig_b64: &str,
    keyring: &KeyRing,
    policy: &ManifestVerifyPolicy,
) -> Result<SignedReleaseManifest, AppError> {
    // 1. Cryptographically verify raw manifest bytes BEFORE touching serde_json.
    let verified_key_id = keyring.verify_detached(raw_manifest_bytes, detached_sig_b64, None)?;

    // 2. Parse manifest JSON only after signature verification passes.
    let manifest: SignedReleaseManifest = serde_json::from_slice(raw_manifest_bytes)
        .map_err(|err| AppError::BadRequest(format!("invalid release manifest JSON: {err}")))?;

    // 3. Enforce key_id non-revocation and binding to the verifying key if present.
    if let Some(ref kid) = manifest.key_id {
        if keyring.is_revoked(kid) {
            return Err(AppError::Forbidden("signing key has been revoked".into()));
        }
        if !keyring.matches_key(&verified_key_id, kid) {
            return Err(AppError::Forbidden(format!(
                "manifest key_id '{kid}' does not match verifying key '{verified_key_id}'"
            )));
        }
    }

    // 4. Enforce manifest expiry.
    if policy.require_expires_at && manifest.expires_at.is_none() {
        return Err(AppError::Forbidden(
            "release manifest is missing required expires_at".into(),
        ));
    }
    if manifest.expires_at.is_some_and(|exp| exp <= policy.now) {
        return Err(AppError::Forbidden("release manifest has expired".into()));
    }

    // 5. Enforce anti-rollback monotonic sequence number.
    if manifest.seq < policy.min_seq {
        return Err(AppError::Forbidden(format!(
            "release manifest seq rollback detected: got {}, minimum required {}",
            manifest.seq, policy.min_seq
        )));
    }

    // 6. Validate semantic version fields.
    let _ = SemVer::parse(&manifest.version)?;
    let _ = SemVer::parse(&manifest.min_compatible_version)?;

    Ok(manifest)
}

/// Returns the canonical `(os, arch)` names used in FDBase release manifests for the current host
/// (e.g., `("darwin", "arm64")`, `("linux", "amd64")`).
#[must_use]
pub fn current_host_platform() -> (&'static str, &'static str) {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "amd64",
        "aarch64" => "arm64",
        other => other,
    };
    (os, arch)
}

impl SignedReleaseManifest {
    /// Finds the artifact matching the requested `(os, arch)` pair (case-insensitive).
    #[must_use]
    pub fn find_artifact(&self, os: &str, arch: &str) -> Option<&ReleaseArtifact> {
        self.artifacts.iter().find(|artifact| {
            artifact.os.eq_ignore_ascii_case(os) && artifact.arch.eq_ignore_ascii_case(arch)
        })
    }

    /// Finds the artifact matching the current host platform (`darwin`/`linux` + `arm64`/`amd64`,
    /// also checking Rust's native `std::env::consts::{OS, ARCH}` as a fallback).
    #[must_use]
    pub fn find_artifact_for_current_host(&self) -> Option<&ReleaseArtifact> {
        let (os, arch) = current_host_platform();
        self.find_artifact(os, arch)
            .or_else(|| self.find_artifact(std::env::consts::OS, std::env::consts::ARCH))
    }

    /// Evaluates whether a running instance at `current_version` can upgrade to this manifest.
    pub fn evaluate_against(&self, current_version: &str) -> Result<UpdateStatus, AppError> {
        let current = SemVer::parse(current_version)?;
        let target = SemVer::parse(&self.version)?;
        let min_compat = SemVer::parse(&self.min_compatible_version)?;

        if current < min_compat {
            return Ok(UpdateStatus::Incompatible {
                current: current.to_string(),
                min_required: min_compat.to_string(),
            });
        }

        if target > current {
            Ok(UpdateStatus::UpdateAvailable {
                current: current.to_string(),
                latest: target.to_string(),
            })
        } else {
            Ok(UpdateStatus::UpToDate {
                current: current.to_string(),
            })
        }
    }
}

/// Evaluation result comparing the running instance against a release manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum UpdateStatus {
    UpToDate {
        current: String,
    },
    UpdateAvailable {
        current: String,
        latest: String,
    },
    Incompatible {
        current: String,
        min_required: String,
    },
}

#[cfg(test)]
mod tests {
    use chrono::Duration as ChronoDuration;

    use super::*;
    use crate::crypto::{generate_keypair, sign_bytes};

    fn sample_manifest(version: &str, min_compat: &str) -> SignedReleaseManifest {
        SignedReleaseManifest {
            version: version.to_string(),
            channel: "stable".to_string(),
            min_compatible_version: min_compat.to_string(),
            published_at: Utc::now(),
            seq: 1,
            expires_at: None,
            key_id: None,
            notes_md: "## Release Notes\n- Security fixes".to_string(),
            artifacts: vec![ReleaseArtifact {
                os: "linux".to_string(),
                arch: "amd64".to_string(),
                url: "/releases/v0.2.0/fdbased-linux-amd64".to_string(),
                sha256: "a".repeat(64),
                signature_b64: "c2ln".to_string(),
                size_bytes: 12_345_678,
            }],
        }
    }

    #[test]
    fn compares_semver_and_prerelease_rc_ordering() -> Result<(), Box<dyn std::error::Error>> {
        assert!(is_newer_version("0.1.0", "0.1.1")?);
        assert!(is_newer_version("0.1.0", "v0.2.0-rc.1")?);
        assert!(!is_newer_version("0.2.0", "0.2.0")?);
        assert!(!is_newer_version("0.2.0", "0.1.9")?);
        assert!(is_newer_version("0.1", "0.2.0").is_err());
        assert!(SemVer::parse("1.2.3.4").is_err());

        // Exact SemVer 2.0.0 pre-release precedence.
        assert!(SemVer::parse("0.2.0")? < SemVer::parse("0.3.0-rc.1")?);
        assert!(SemVer::parse("0.3.0-rc.1")? < SemVer::parse("0.3.0-rc.2")?);
        assert!(SemVer::parse("0.3.0-rc.2")? < SemVer::parse("0.3.0-rc.10")?);
        assert!(SemVer::parse("0.3.0-rc.10")? < SemVer::parse("0.3.0")?);
        assert!(is_newer_version("0.3.0-rc.1", "0.3.0-rc.10")?);
        assert!(is_newer_version("0.3.0-rc.10", "0.3.0")?);
        assert!(!is_newer_version("0.3.0", "0.3.0-rc.1")?);

        // Display round-trip.
        assert_eq!(SemVer::parse("v0.3.0-rc.1")?.to_string(), "0.3.0-rc.1");
        assert_eq!(SemVer::parse("0.3.0")?.to_string(), "0.3.0");
        Ok(())
    }

    #[test]
    fn evaluates_manifest_compatibility_and_artifact_lookup()
    -> Result<(), Box<dyn std::error::Error>> {
        let same = sample_manifest("0.1.0", "0.1.0").evaluate_against("0.1.0")?;
        assert_eq!(
            same,
            UpdateStatus::UpToDate {
                current: "0.1.0".to_string(),
            }
        );

        let newer = sample_manifest("0.2.0", "0.1.0");
        assert_eq!(
            newer.evaluate_against("0.1.0")?,
            UpdateStatus::UpdateAvailable {
                current: "0.1.0".to_string(),
                latest: "0.2.0".to_string(),
            }
        );
        assert!(newer.find_artifact("Linux", "AMD64").is_some());
        assert!(newer.find_artifact("darwin", "arm64").is_none());

        let blocked = sample_manifest("0.3.0", "0.2.0").evaluate_against("0.1.0")?;
        assert_eq!(
            blocked,
            UpdateStatus::Incompatible {
                current: "0.1.0".to_string(),
                min_required: "0.2.0".to_string(),
            }
        );
        Ok(())
    }

    #[test]
    fn pre_parse_sig_verification_enforces_sig_expiry_seq_and_key_id()
    -> Result<(), Box<dyn std::error::Error>> {
        let (sec, pub_b64) = generate_keypair();
        let keyring = KeyRing::from_single_key("rel-2026", &pub_b64);
        let now = Utc::now();

        let mut manifest = sample_manifest("0.3.0-rc.2", "0.2.0");
        manifest.seq = 5;
        manifest.expires_at = Some(now + ChronoDuration::hours(24));
        manifest.key_id = Some("rel-2026".to_string());

        let raw = serde_json::to_vec(&manifest)?;
        let sig = sign_bytes(&sec, &raw)?;

        let policy = ManifestVerifyPolicy {
            min_seq: 5,
            now,
            require_expires_at: true,
        };
        let verified = verify_and_parse_signed_manifest(&raw, &sig, &keyring, &policy)?;
        assert_eq!(verified.version, "0.3.0-rc.2");
        assert_eq!(verified.seq, 5);

        // Malformed JSON with invalid signature MUST fail cryptographically (Forbidden), not JSON parse (BadRequest).
        let garbage = b"{not valid json!!!";
        let err = verify_and_parse_signed_manifest(garbage, &sig, &keyring, &policy);
        assert!(matches!(err, Err(AppError::Forbidden(_))));

        // Rollback seq detection.
        let higher_seq_policy = ManifestVerifyPolicy {
            min_seq: 6,
            now,
            require_expires_at: true,
        };
        assert!(matches!(
            verify_and_parse_signed_manifest(&raw, &sig, &keyring, &higher_seq_policy),
            Err(AppError::Forbidden(_))
        ));

        // Expired manifest rejection.
        let future_policy = ManifestVerifyPolicy {
            min_seq: 5,
            now: now + ChronoDuration::hours(25),
            require_expires_at: true,
        };
        assert!(matches!(
            verify_and_parse_signed_manifest(&raw, &sig, &keyring, &future_policy),
            Err(AppError::Forbidden(_))
        ));

        // Missing expires_at rejected when required.
        manifest.expires_at = None;
        let raw_no_exp = serde_json::to_vec(&manifest)?;
        let sig_no_exp = sign_bytes(&sec, &raw_no_exp)?;
        assert!(matches!(
            verify_and_parse_signed_manifest(&raw_no_exp, &sig_no_exp, &keyring, &policy),
            Err(AppError::Forbidden(_))
        ));

        // Mismatched key_id rejected.
        manifest.expires_at = Some(now + ChronoDuration::hours(24));
        manifest.key_id = Some("wrong-key".to_string());
        let raw_wrong_kid = serde_json::to_vec(&manifest)?;
        let sig_wrong_kid = sign_bytes(&sec, &raw_wrong_kid)?;
        assert!(matches!(
            verify_and_parse_signed_manifest(&raw_wrong_kid, &sig_wrong_kid, &keyring, &policy),
            Err(AppError::Forbidden(_))
        ));

        Ok(())
    }

    #[test]
    fn backwards_compatible_json_without_new_fields_deserializes()
    -> Result<(), Box<dyn std::error::Error>> {
        let legacy_json = serde_json::json!({
            "version": "0.2.0",
            "channel": "stable",
            "min_compatible_version": "0.1.0",
            "published_at": "2026-01-01T00:00:00Z",
            "notes_md": "legacy",
            "artifacts": []
        });
        let parsed: SignedReleaseManifest = serde_json::from_value(legacy_json)?;
        assert_eq!(parsed.seq, 0);
        assert_eq!(parsed.expires_at, None);
        assert_eq!(parsed.key_id, None);
        Ok(())
    }
}
