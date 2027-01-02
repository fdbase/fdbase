//! Dual-channel continuous updater & portable encrypted backup library for FDBase.
//!
//! Provides Ed25519 signing/verification (raw base64 + RFC 8410 SPKI PEM), keyring rotation &
//! revocation, SHA-256 artifact integrity checks, signed release manifest evaluation with
//! pre-parse detached signature verification and anti-rollback `seq`, pre-upgrade `pg_dump`
//! backups, atomic binary swap & rollback with `/healthz` probing, in-app incremental update
//! state machine, AES-256-GCM + Argon2id portable encrypted backups with cross-machine restore and
//! controlled remote sync, and PostgreSQL 17 release/job ledger persistence.

pub mod archive;
pub mod atomic;
pub mod backup;
pub mod crypto;
pub mod events;
pub mod manifest;
pub mod runtime;
pub mod service;
pub mod state_machine;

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
pub use backup::{
    BACKUP_FORMAT_VERSION, BACKUP_HEADER_LEN, BACKUP_MAGIC, BackupBlobEntry, BackupKdfParams,
    DEFAULT_ARGON2_M_COST_KIB, DEFAULT_ARGON2_P_COST, DEFAULT_ARGON2_T_COST, DecryptedBackupBundle,
    EncryptedBackupBundle, EncryptedBackupManifest, MIN_PASSPHRASE_LEN, RemoteSyncReceipt,
    RestoreBackupReceipt, collect_local_blobs, create_encrypted_backup_bundle,
    decrypt_and_verify_backup_bundle, push_encrypted_backup_to_remote,
    restore_decrypted_bundle_to_dir, validate_backup_passphrase, validate_relative_blob_key,
    validate_remote_sync_url, write_encrypted_backup_file,
};
pub use crypto::{
    KeyRing, TrustedKey, encode_spki_pem, generate_keypair, key_fingerprint_sha256,
    parse_ed25519_public_key, sha256_hex, sign_bytes, verify_ed25519, verify_sha256,
};
pub use events::{
    MAX_BACKUP_REF_CHARS, MAX_EVENT_MESSAGE_CHARS, MAX_NOTES_SUMMARY_CHARS, UpdaterEventHub,
    UpdaterEventObserver, build_available_event, build_completed_event, build_downloading_event,
    build_failed_event, build_rolled_back_event, build_verified_event, classify_updater_error_code,
    sanitize_backup_ref, sanitize_event_text, sanitize_notes_summary, sanitize_source_url,
};
pub use manifest::{
    ManifestVerifyPolicy, PreReleaseId, ReleaseArtifact, SemVer, SignedReleaseManifest,
    UpdateStatus, current_host_platform, is_newer_version, verify_and_parse_signed_manifest,
};
pub use runtime::{
    detect_deployment_mode, detect_deployment_mode_with, resolve_artifact_url_against_manifest,
};
pub use service::UpdaterService;
pub use state_machine::{
    ApplyUpdateOutcome, UpdatePhase, UpdateProgressSnapshot, UpdateStateMachine,
};
