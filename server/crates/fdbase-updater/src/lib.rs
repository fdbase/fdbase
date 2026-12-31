//! Dual-channel continuous updater library for FDBase.
//!
//! Provides Ed25519 signing/verification (raw base64 + RFC 8410 SPKI PEM), keyring rotation &
//! revocation, SHA-256 artifact integrity checks, signed release manifest evaluation with
//! pre-parse detached signature verification and anti-rollback `seq`, pre-upgrade `pg_dump`
//! backups, atomic binary swap & rollback with `/healthz` probing, and PostgreSQL 17 release/job
//! ledger persistence.

pub mod archive;
pub mod atomic;
pub mod crypto;
pub mod manifest;
pub mod service;

pub use archive::{
    MAX_ARCHIVE_ENTRIES, MAX_ARCHIVE_ENTRY_BYTES, MAX_ARCHIVE_TOTAL_BYTES,
    extract_target_binary_from_tar_gz, extract_target_binary_from_tar_gz_with_limits,
    is_gzip_tar_artifact,
};
pub use atomic::{
    BinarySwapConfig, PgDumpBackupConfig, PgDumpBackupReceipt, atomic_swap_binary, probe_healthz,
    rollback_binary, run_pre_upgrade_pg_dump, stage_and_verify_artifact,
    stage_and_verify_artifact_for_target,
};
pub use crypto::{
    KeyRing, TrustedKey, encode_spki_pem, generate_keypair, key_fingerprint_sha256,
    parse_ed25519_public_key, sha256_hex, sign_bytes, verify_ed25519, verify_sha256,
};
pub use manifest::{
    ManifestVerifyPolicy, PreReleaseId, ReleaseArtifact, SemVer, SignedReleaseManifest,
    UpdateStatus, is_newer_version, verify_and_parse_signed_manifest,
};
pub use service::UpdaterService;
