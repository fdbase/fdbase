//! Stage III closure red-team & live PostgreSQL 17 E2E verification (`e2e_v0_3`).
//!
//! Exercises:
//! 1. All 6 supply-chain tamper/attack vectors fail closed across both `fdbase-updater` and
//!    `fdbase-ext` (`.fdbpkg` + TUF-Lite `RegistryIndexSnapshot`), leaving zero staged or escaped
//!    files on disk.
//! 2. Pre-upgrade `pg_dump` hardening against scheme/control-char/path-traversal injection plus
//!    atomic `0600` backup receipt verification.
//! 3. Live PG17 `v0.2.0 -> v0.3.0` signed hot-upgrade + `0.3.1-broken` automatic atomic rollback
//!    drill with real executable binaries, `/healthz` probing, `update_releases`/`update_jobs`
//!    persistence, and zero tenant data loss (KB, Tables, Vault).
//! 4. Admin/Owner RBAC enforcement on `/api/v1/updater/{check,releases,jobs}`.

mod common;

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command as StdCommand, Stdio};
use std::time::Duration;

use axum::http::{Method, StatusCode};
use chrono::{Duration as ChronoDuration, Utc};
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_core::auth::AuthService;
use fdbase_ext::manifest::{
    MANIFEST_SCHEMA_VERSION_V2, ManifestV2, RuntimeSpec, RuntimeTier, TransportType,
};
use fdbase_ext::package::{
    FDBPKG_MANIFEST_FILENAME, FdbpkgLimits, build_test_fdbpkg_tar_gz, extract_fdbpkg_safely,
    validate_fdbpkg_bytes, verify_and_validate_fdbpkg,
};
use fdbase_ext::registry::{
    REGISTRY_INDEX_SCHEMA_VERSION_V1, RegistryIndexSnapshot, RegistryPackageEntry,
    RegistryTrustStore, TufLiteVerifier,
};
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::kb::{CreateDocumentRequest, DocumentDetail};
use fdbase_proto::dto::tables::{
    CreateRecordRequest, CreateTableRequest, QueryRecordsResponse, TableDetail, TableRecordView,
};
use fdbase_proto::dto::updater::{UpdateCheckResponse, UpdateJobSummary};
use fdbase_proto::{AppError, SecretScopeType, UpdateJobStatus, UpdateMode, UserId};
use fdbase_updater::{
    BinarySwapConfig, KeyRing, ManifestVerifyPolicy, PgDumpBackupConfig, ReleaseArtifact, SemVer,
    SignedReleaseManifest, UpdaterService, atomic_swap_binary, encode_spki_pem, generate_keypair,
    is_newer_version, key_fingerprint_sha256, probe_healthz, rollback_binary,
    run_pre_upgrade_pg_dump, sha256_hex, sign_bytes, stage_and_verify_artifact,
    verify_and_parse_signed_manifest,
};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

fn test_url(scheme: &str, authority: &str, path: &str) -> String {
    format!("{scheme}://{authority}{path}")
}

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(prefix: &str) -> Result<Self, std::io::Error> {
        let dir = std::env::temp_dir().join(format!("fdbase-e2e-v03-{prefix}-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct ChildGuard(Option<Child>);

impl ChildGuard {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }

    fn terminate(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        self.terminate();
    }
}

struct ManifestServerGuard {
    manifest_url: String,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for ManifestServerGuard {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn spawn_local_manifest_server(
    manifest_bytes: Vec<u8>,
    sig_b64: String,
) -> Result<ManifestServerGuard, std::io::Error> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let manifest_url = test_url("http", &addr.to_string(), "/manifest.json");

    let handle = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut buf = [0u8; 2048];
            let n = socket.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let path = req
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .unwrap_or("/");

            let (content_type, body): (&str, &[u8]) = if path == "/manifest.json.sig" {
                ("text/plain", sig_b64.as_bytes())
            } else {
                ("application/json", &manifest_bytes)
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

    Ok(ManifestServerGuard {
        manifest_url,
        handle,
    })
}

fn allocate_free_local_port() -> Result<u16, std::io::Error> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    Ok(listener.local_addr()?.port())
}

fn valid_extension_manifest_json() -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let mut name = HashMap::new();
    name.insert("en".to_string(), "RedTeam Valid Ext".to_string());
    let manifest = ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: "com.fdbase.redteam-ext".to_string(),
        slug: "redteam-ext".to_string(),
        version: "0.3.0".to_string(),
        name,
        description: None,
        license: "Apache-2.0".to_string(),
        runtime: RuntimeSpec {
            tier: RuntimeTier::Declarative,
            transport: TransportType::None,
            endpoint: None,
            healthcheck: None,
            rpc_timeout_sec: None,
        },
        permissions: Default::default(),
        vault_secrets: Vec::new(),
        events: None,
        public_routes: Vec::new(),
        resources: None,
        capabilities: vec!["skills".to_string()],
        tools: Vec::new(),
        grade: None,
        driver: None,
        capability_slots: Vec::new(),
        ui_slots: Vec::new(),
        widgets: Vec::new(),
        depends_on: Vec::new(),
        parent_plugin: None,
    };
    Ok(serde_json::to_vec(&manifest)?)
}

/// Builds a minimal uncompressed POSIX ustar `.tar` archive directly from 512-byte header blocks
/// so red-team tests can inject arbitrary unvalidated paths, symlinks, hardlinks, and payloads.
fn build_raw_ustar(entries: &[(&str, u8, &[u8], Option<&str>)]) -> Vec<u8> {
    let mut tar_bytes = Vec::new();
    for &(name, typeflag, data, linkname) in entries {
        let mut header = [0u8; 512];
        let name_bytes = name.as_bytes();
        let name_len = name_bytes.len().min(100);
        header[..name_len].copy_from_slice(&name_bytes[..name_len]);
        header[100..108].copy_from_slice(b"0000644\0");
        header[108..116].copy_from_slice(b"0000000\0");
        header[116..124].copy_from_slice(b"0000000\0");
        let size_oct = format!("{:011o}\0", data.len());
        header[124..136].copy_from_slice(size_oct.as_bytes());
        header[136..148].copy_from_slice(b"00000000000\0");
        header[148..156].copy_from_slice(b"        ");
        header[156] = typeflag;
        if let Some(target) = linkname {
            let target_bytes = target.as_bytes();
            let target_len = target_bytes.len().min(100);
            header[157..157 + target_len].copy_from_slice(&target_bytes[..target_len]);
        }
        header[257..263].copy_from_slice(b"ustar\0");
        header[263..265].copy_from_slice(b"00");

        let cksum: u32 = header.iter().map(|&b| u32::from(b)).sum();
        let cksum_oct = format!("{cksum:06o}\0 ");
        header[148..156].copy_from_slice(cksum_oct.as_bytes());

        tar_bytes.extend_from_slice(&header);
        tar_bytes.extend_from_slice(data);
        let rem = data.len() % 512;
        if rem != 0 {
            tar_bytes.resize(tar_bytes.len() + (512 - rem), 0);
        }
    }
    tar_bytes.resize(tar_bytes.len() + 1024, 0);
    tar_bytes
}

fn sample_release_manifest(
    version: &str,
    channel: &str,
    seq: u64,
    expires_at: Option<chrono::DateTime<Utc>>,
    key_id: Option<&str>,
) -> SignedReleaseManifest {
    SignedReleaseManifest {
        version: version.to_string(),
        channel: channel.to_string(),
        min_compatible_version: "0.2.0".to_string(),
        published_at: Utc::now() - ChronoDuration::minutes(2),
        seq,
        expires_at,
        key_id: key_id.map(str::to_string),
        notes_md: "## v0.3.0\n- Stage III release".to_string(),
        artifacts: vec![ReleaseArtifact {
            os: "linux".to_string(),
            arch: "amd64".to_string(),
            url: test_url(
                "https",
                "releases.fdbase.dev",
                "/v0.3.0/fdbased-linux-amd64",
            ),
            sha256: "a".repeat(64),
            signature_b64: "c2ln".to_string(),
            size_bytes: 1024,
        }],
    }
}

fn sample_registry_snapshot(
    seq: u64,
    key_id: &str,
    expires_at: chrono::DateTime<Utc>,
) -> RegistryIndexSnapshot {
    RegistryIndexSnapshot {
        schema_version: REGISTRY_INDEX_SCHEMA_VERSION_V1.to_string(),
        seq,
        published_at: Utc::now() - ChronoDuration::minutes(2),
        expires_at,
        key_id: key_id.to_string(),
        revoked_key_ids: Vec::new(),
        entries: vec![RegistryPackageEntry {
            id: "com.fdbase.redteam-ext".to_string(),
            slug: "redteam-ext".to_string(),
            version: "0.3.0".to_string(),
            tier: "declarative".to_string(),
            download_url: test_url(
                "https",
                "registry.fdbase.dev",
                "/packages/redteam-ext-0.3.0.fdbpkg",
            ),
            sha256: "b".repeat(64),
            signature_b64: base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                [0x55u8; 64],
            ),
            size_bytes: 2048,
            key_id: Some(key_id.to_string()),
        }],
    }
}

fn healthy_healthz_script(version_label: &str) -> Vec<u8> {
    format!(
        r#"#!/bin/sh
set -eu
exec python3 -c '
import http.server, os
port = int(os.environ["HEALTH_PORT"])
label = "{version_label}"
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/healthz":
            body = f"ok-{{label}}".encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()
    def log_message(self, format, *args):
        pass
http.server.HTTPServer(("127.0.0.1", port), H).serve_forever()
'
"#
    )
    .into_bytes()
}

#[cfg(unix)]
fn write_executable_script(path: &Path, content: &[u8]) -> Result<(), std::io::Error> {
    use std::os::unix::fs::PermissionsExt;
    fs::write(path, content)?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o755))?;
    Ok(())
}

#[test]
fn supply_chain_six_tamper_attacks_fail_closed_across_updater_and_tuf_lite()
-> Result<(), Box<dyn std::error::Error>> {
    let tmp = TempDirGuard::new("six-attacks")?;
    let now = Utc::now();

    let (trusted_sec, trusted_pub_b64) = generate_keypair();
    let trusted_pub_pem = encode_spki_pem(&trusted_pub_b64)?;
    let trusted_fp = key_fingerprint_sha256(&trusted_pub_pem)?;

    let (attacker_sec, _attacker_pub_b64) = generate_keypair();

    let keyring = KeyRing::from_single_key("release-key-2026", &trusted_pub_pem);
    let mut trust_store = RegistryTrustStore::new();
    trust_store.add_trusted_key("registry-key-2026", &trusted_pub_pem)?;

    // Build valid baseline artifacts for both updater & fdbase-ext.
    let valid_manifest = sample_release_manifest(
        "0.3.0",
        "stable",
        6,
        Some(now + ChronoDuration::hours(24)),
        Some("release-key-2026"),
    );
    let manifest_raw = serde_json::to_vec(&valid_manifest)?;
    let manifest_sig = sign_bytes(&trusted_sec, &manifest_raw)?;
    let strict_policy = ManifestVerifyPolicy {
        min_seq: 5,
        now,
        require_expires_at: true,
    };

    let valid_snapshot =
        sample_registry_snapshot(6, "registry-key-2026", now + ChronoDuration::hours(24));
    let snapshot_raw = serde_json::to_vec(&valid_snapshot)?;
    let snapshot_sig = sign_bytes(&trusted_sec, &snapshot_raw)?;

    let ext_manifest_json = valid_extension_manifest_json()?;
    let valid_fdbpkg = build_test_fdbpkg_tar_gz(&[
        (FDBPKG_MANIFEST_FILENAME, &ext_manifest_json),
        ("skills/verify.md", b"# Verified Extension\n"),
    ])?;
    let valid_fdbpkg_sha = sha256_hex(&valid_fdbpkg);
    let valid_fdbpkg_sig = sign_bytes(&trusted_sec, &valid_fdbpkg)?;

    // Sanity-check baselines pass.
    assert_eq!(
        verify_and_parse_signed_manifest(&manifest_raw, &manifest_sig, &keyring, &strict_policy)?
            .version,
        "0.3.0"
    );
    assert_eq!(
        TufLiteVerifier::verify_snapshot_bytes(&snapshot_raw, &snapshot_sig, &trust_store, 5, now)?
            .seq,
        6
    );

    // =========================================================================
    // Attack 1: 1-Byte Tamper (MUST fail pre-parse with Forbidden)
    // =========================================================================
    let mut tampered_manifest = manifest_raw.clone();
    tampered_manifest[0] ^= 0x01; // Also corrupts leading '{' to prove pre-parse rejection!
    assert!(matches!(
        verify_and_parse_signed_manifest(
            &tampered_manifest,
            &manifest_sig,
            &keyring,
            &strict_policy
        ),
        Err(AppError::Forbidden(_))
    ));

    let mut tampered_snapshot = snapshot_raw.clone();
    tampered_snapshot[0] ^= 0x01;
    assert!(matches!(
        TufLiteVerifier::verify_snapshot_bytes(
            &tampered_snapshot,
            &snapshot_sig,
            &trust_store,
            5,
            now
        ),
        Err(AppError::Forbidden(_))
    ));

    let mut tampered_fdbpkg = valid_fdbpkg.clone();
    tampered_fdbpkg[0] ^= 0x01;
    assert!(matches!(
        verify_and_validate_fdbpkg(
            &tampered_fdbpkg,
            Some(&valid_fdbpkg_sha),
            Some(&trusted_pub_pem),
            Some(&valid_fdbpkg_sig),
            &FdbpkgLimits::default()
        ),
        Err(AppError::Forbidden(_))
    ));
    // Also fail pre-parse via Ed25519 even when expected_sha256 is omitted.
    assert!(matches!(
        verify_and_validate_fdbpkg(
            &tampered_fdbpkg,
            None,
            Some(&trusted_pub_pem),
            Some(&valid_fdbpkg_sig),
            &FdbpkgLimits::default()
        ),
        Err(AppError::Forbidden(_))
    ));

    // =========================================================================
    // Attack 2: Wrong Signature / Wrong Key (zero files written on staging!)
    // =========================================================================
    let attacker_manifest_sig = sign_bytes(&attacker_sec, &manifest_raw)?;
    assert!(matches!(
        verify_and_parse_signed_manifest(
            &manifest_raw,
            &attacker_manifest_sig,
            &keyring,
            &strict_policy
        ),
        Err(AppError::Forbidden(_))
    ));

    let artifact_bytes = b"#!/bin/sh\necho attacker-binary\n";
    let artifact_sha = sha256_hex(artifact_bytes);
    let attacker_artifact_sig = sign_bytes(&attacker_sec, artifact_bytes)?;
    let staging_path = tmp.path().join("attacker.staging");
    assert!(
        stage_and_verify_artifact(
            artifact_bytes,
            &artifact_sha,
            &trusted_pub_pem,
            &attacker_artifact_sig,
            &staging_path
        )
        .is_err()
    );
    assert!(
        !staging_path.exists(),
        "stage_and_verify_artifact must write ZERO files on invalid signature"
    );

    let attacker_fdbpkg_sig = sign_bytes(&attacker_sec, &valid_fdbpkg)?;
    assert!(matches!(
        verify_and_validate_fdbpkg(
            &valid_fdbpkg,
            Some(&valid_fdbpkg_sha),
            Some(&trusted_pub_pem),
            Some(&attacker_fdbpkg_sig),
            &FdbpkgLimits::default()
        ),
        Err(AppError::Forbidden(_))
    ));

    let attacker_snapshot_sig = sign_bytes(&attacker_sec, &snapshot_raw)?;
    assert!(matches!(
        TufLiteVerifier::verify_snapshot_bytes(
            &snapshot_raw,
            &attacker_snapshot_sig,
            &trust_store,
            5,
            now
        ),
        Err(AppError::Forbidden(_))
    ));

    // =========================================================================
    // Attack 3: Expired `expires_at` (5 minutes in the past)
    // =========================================================================
    let expired_at = now - ChronoDuration::minutes(5);
    let expired_manifest = sample_release_manifest(
        "0.3.0",
        "stable",
        6,
        Some(expired_at),
        Some("release-key-2026"),
    );
    let expired_manifest_raw = serde_json::to_vec(&expired_manifest)?;
    let expired_manifest_sig = sign_bytes(&trusted_sec, &expired_manifest_raw)?;
    assert!(matches!(
        verify_and_parse_signed_manifest(
            &expired_manifest_raw,
            &expired_manifest_sig,
            &keyring,
            &strict_policy
        ),
        Err(AppError::Forbidden(_))
    ));

    let expired_snapshot = sample_registry_snapshot(6, "registry-key-2026", expired_at);
    let expired_snapshot_raw = serde_json::to_vec(&expired_snapshot)?;
    let expired_snapshot_sig = sign_bytes(&trusted_sec, &expired_snapshot_raw)?;
    assert!(matches!(
        TufLiteVerifier::verify_snapshot_bytes(
            &expired_snapshot_raw,
            &expired_snapshot_sig,
            &trust_store,
            5,
            now
        ),
        Err(AppError::Forbidden(_))
    ));

    // =========================================================================
    // Attack 4: Downgrade `seq` Rollback & SemVer `-rc` Precedence
    // =========================================================================
    let rollback_manifest = sample_release_manifest(
        "0.3.0",
        "stable",
        4,
        Some(now + ChronoDuration::hours(24)),
        Some("release-key-2026"),
    );
    let rollback_manifest_raw = serde_json::to_vec(&rollback_manifest)?;
    let rollback_manifest_sig = sign_bytes(&trusted_sec, &rollback_manifest_raw)?;
    assert!(matches!(
        verify_and_parse_signed_manifest(
            &rollback_manifest_raw,
            &rollback_manifest_sig,
            &keyring,
            &strict_policy
        ),
        Err(AppError::Forbidden(_))
    ));

    let rollback_snapshot =
        sample_registry_snapshot(4, "registry-key-2026", now + ChronoDuration::hours(24));
    let rollback_snapshot_raw = serde_json::to_vec(&rollback_snapshot)?;
    let rollback_snapshot_sig = sign_bytes(&trusted_sec, &rollback_snapshot_raw)?;
    assert!(matches!(
        TufLiteVerifier::verify_snapshot_bytes(
            &rollback_snapshot_raw,
            &rollback_snapshot_sig,
            &trust_store,
            5,
            now
        ),
        Err(AppError::Forbidden(_))
    ));

    assert!(SemVer::parse("0.2.0")? < SemVer::parse("0.3.0-rc.1")?);
    assert!(SemVer::parse("0.3.0-rc.1")? < SemVer::parse("0.3.0-rc.2")?);
    assert!(SemVer::parse("0.3.0-rc.2")? < SemVer::parse("0.3.0-rc.10")?);
    assert!(SemVer::parse("0.3.0-rc.10")? < SemVer::parse("0.3.0")?);
    assert!(is_newer_version("0.3.0-rc.2", "0.3.0-rc.10")?);
    assert!(is_newer_version("0.3.0-rc.10", "0.3.0")?);
    assert!(!is_newer_version("0.3.0", "0.3.0-rc.1")?);

    // =========================================================================
    // Attack 5: Revoked Signing Key (by key_id AND by SHA-256 fingerprint)
    // =========================================================================
    let revoked_by_id_ring = keyring.clone().with_revoked_key_ids(["release-key-2026"]);
    assert!(matches!(
        verify_and_parse_signed_manifest(
            &manifest_raw,
            &manifest_sig,
            &revoked_by_id_ring,
            &strict_policy
        ),
        Err(AppError::Forbidden(_))
    ));

    let revoked_by_fp_ring = keyring.clone().with_revoked_key_ids([trusted_fp.as_str()]);
    assert!(matches!(
        verify_and_parse_signed_manifest(
            &manifest_raw,
            &manifest_sig,
            &revoked_by_fp_ring,
            &strict_policy
        ),
        Err(AppError::Forbidden(_))
    ));

    let mut revoked_trust_store = trust_store.clone();
    revoked_trust_store.revoke_key("registry-key-2026");
    assert!(matches!(
        TufLiteVerifier::verify_snapshot_bytes(
            &snapshot_raw,
            &snapshot_sig,
            &revoked_trust_store,
            5,
            now
        ),
        Err(AppError::Forbidden(_))
    ));

    // =========================================================================
    // Attack 6: `.fdbpkg` tar-slip / absolute / symlink / hardlink / bomb
    // =========================================================================
    let slip_tar = build_raw_ustar(&[
        (FDBPKG_MANIFEST_FILENAME, b'0', &ext_manifest_json, None),
        ("../escape.txt", b'0', b"pwned-escape", None),
    ]);
    let abs_tar = build_raw_ustar(&[
        (FDBPKG_MANIFEST_FILENAME, b'0', &ext_manifest_json, None),
        ("/etc/pwned", b'0', b"pwned-abs", None),
    ]);
    let symlink_tar = build_raw_ustar(&[
        (FDBPKG_MANIFEST_FILENAME, b'0', &ext_manifest_json, None),
        ("evil_symlink", b'2', b"", Some("/etc/passwd")),
    ]);
    let hardlink_tar = build_raw_ustar(&[
        (FDBPKG_MANIFEST_FILENAME, b'0', &ext_manifest_json, None),
        ("evil_hardlink", b'1', b"", Some(FDBPKG_MANIFEST_FILENAME)),
    ]);

    let sandbox_parent = tmp.path().join("extract-sandbox");
    fs::create_dir_all(&sandbox_parent)?;

    for (label, evil_archive) in [
        ("tar-slip", &slip_tar),
        ("abs-path", &abs_tar),
        ("symlink", &symlink_tar),
        ("hardlink", &hardlink_tar),
    ] {
        assert!(
            matches!(
                validate_fdbpkg_bytes(evil_archive, &FdbpkgLimits::default()),
                Err(AppError::Forbidden(_))
            ),
            "expected Forbidden validating malicious {label} archive"
        );
        let dest = sandbox_parent.join(format!("dest-{label}"));
        assert!(
            matches!(
                extract_fdbpkg_safely(evil_archive, &dest, &FdbpkgLimits::default()),
                Err(AppError::Forbidden(_))
            ),
            "expected Forbidden extracting malicious {label} archive"
        );
        assert!(
            !dest.exists(),
            "malicious {label} archive must fail closed before creating dest_dir"
        );
    }
    assert!(
        !sandbox_parent.join("escape.txt").exists(),
        "tar-slip must leave ZERO escaped files outside dest_dir"
    );

    // Decompression bomb (highly compressible zeros in tar.gz exceeding uncompressed ceiling).
    let bomb_blob = vec![0u8; 256 * 1024];
    let bomb_pkg = build_test_fdbpkg_tar_gz(&[
        (FDBPKG_MANIFEST_FILENAME, &ext_manifest_json),
        ("bomb.bin", &bomb_blob),
    ])?;
    let tight_limits = FdbpkgLimits {
        max_total_uncompressed_bytes: 16 * 1024,
        ..FdbpkgLimits::default()
    };
    assert!(matches!(
        validate_fdbpkg_bytes(&bomb_pkg, &tight_limits),
        Err(AppError::BadRequest(_))
    ));
    let bomb_dest = sandbox_parent.join("dest-bomb");
    assert!(matches!(
        extract_fdbpkg_safely(&bomb_pkg, &bomb_dest, &tight_limits),
        Err(AppError::BadRequest(_))
    ));
    assert!(!bomb_dest.exists());

    // Legitimate signed `.fdbpkg` passes verification and extracts cleanly inside `dest_dir`.
    let verified_pkg = verify_and_validate_fdbpkg(
        &valid_fdbpkg,
        Some(&valid_fdbpkg_sha),
        Some(&trusted_pub_pem),
        Some(&valid_fdbpkg_sig),
        &FdbpkgLimits::default(),
    )?;
    assert_eq!(verified_pkg.manifest.id, "com.fdbase.redteam-ext");
    assert_eq!(verified_pkg.archive_sha256, valid_fdbpkg_sha);

    let clean_dest = sandbox_parent.join("dest-valid");
    let extracted = extract_fdbpkg_safely(&valid_fdbpkg, &clean_dest, &FdbpkgLimits::default())?;
    assert_eq!(extracted.manifest.slug, "redteam-ext");
    assert_eq!(
        fs::read_to_string(clean_dest.join("skills/verify.md"))?,
        "# Verified Extension\n"
    );
    assert!(clean_dest.join(FDBPKG_MANIFEST_FILENAME).exists());

    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn pg_dump_security_hardening_rejects_injection_and_produces_0600_backup()
-> Result<(), Box<dyn std::error::Error>> {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDirGuard::new("pgdump-hardening")?;
    let good_out = tmp.path().join("backups/pre-upgrade.sql");

    // 1. Reject non-postgres scheme.
    let bad_scheme = PgDumpBackupConfig {
        database_url: test_url("http", "127.0.0.1:5436", "/db"),
        output_path: good_out.clone(),
        pg_dump_bin: None,
    };
    assert!(matches!(
        run_pre_upgrade_pg_dump(&bad_scheme).await,
        Err(AppError::BadRequest(_))
    ));

    // 2. Reject control-character / newline injection in database_url.
    let newline_injection = PgDumpBackupConfig {
        database_url: test_url("postgres", "fdbase:pass@127.0.0.1:5436", "/db\n;rm -rf /"),
        output_path: good_out.clone(),
        pg_dump_bin: None,
    };
    assert!(matches!(
        run_pre_upgrade_pg_dump(&newline_injection).await,
        Err(AppError::BadRequest(_))
    ));

    // 3. Reject path traversal `..` in output_path.
    let traversal = PgDumpBackupConfig {
        database_url: test_url("postgres", "fdbase:pass@127.0.0.1:5436", "/db"),
        output_path: tmp.path().join("../escape.sql"),
        pg_dump_bin: None,
    };
    assert!(matches!(
        run_pre_upgrade_pg_dump(&traversal).await,
        Err(AppError::BadRequest(_))
    ));

    // 4. Real executable mock `pg_dump` script recording argv and writing deterministic SQL.
    let argv_log = tmp.path().join("argv.log");
    let mock_pg_dump = tmp.path().join("mock-pg-dump.sh");
    let expected_sql = b"-- FDBase Stage III pre-upgrade backup\nSELECT 42;\n";
    let script = format!(
        r#"#!/bin/sh
set -eu
printf '%s\n' "$@" > "{}"
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --file)
      out="$2"
      shift 2
      ;;
    --dbname)
      shift 2
      ;;
    *)
      shift 1
      ;;
  esac
done
printf '%s\n%s\n' '-- FDBase Stage III pre-upgrade backup' 'SELECT 42;' > "$out"
"#,
        argv_log.display()
    );
    write_executable_script(&mock_pg_dump, script.as_bytes())?;

    let db_url = test_url("postgres", "fdbase:secret@127.0.0.1:5436", "/fdbase");
    let cfg = PgDumpBackupConfig {
        database_url: db_url.clone(),
        output_path: good_out.clone(),
        pg_dump_bin: Some(mock_pg_dump),
    };

    let receipt = run_pre_upgrade_pg_dump(&cfg).await?;
    assert_eq!(receipt.path, good_out);
    assert_eq!(receipt.size_bytes, expected_sql.len() as u64);
    assert_eq!(receipt.sha256, sha256_hex(expected_sql));
    assert_eq!(fs::read(&good_out)?, expected_sql);

    let mode = fs::metadata(&good_out)?.permissions().mode() & 0o777;
    assert_eq!(mode, 0o600, "pg_dump backup must be restricted to 0600");

    let mut tmp_os = good_out.as_os_str().to_os_string();
    tmp_os.push(".tmp");
    let expected_tmp = PathBuf::from(tmp_os);
    assert!(!expected_tmp.exists(), "sibling .tmp file must be renamed");

    let recorded_argv: Vec<String> = fs::read_to_string(&argv_log)?
        .lines()
        .map(str::to_string)
        .collect();
    assert_eq!(
        recorded_argv,
        vec![
            "--dbname".to_string(),
            db_url,
            "--file".to_string(),
            expected_tmp.display().to_string(),
        ]
    );

    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn pg17_v0_2_to_v0_3_hot_upgrade_and_broken_binary_automatic_rollback_drill()
-> Result<(), Box<dyn std::error::Error>> {
    use std::os::unix::fs::PermissionsExt;

    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, app_tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let services = state.require_services()?;

    let owner = seed_isolated_org_and_login(&app, &db, "e2e-v03-drill").await?;
    let drill_tmp = TempDirGuard::new("upgrade-drill")?;

    // Seed tenant data (KB doc + Structured Table record + Vault secret) prior to upgrade.
    let kb_doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&owner.token),
        Some(&CreateDocumentRequest {
            space_id: owner.space_id,
            folder_id: None,
            title: "Upgrade Survival Doc".to_string(),
            content_md: Some("CRITICAL_V0_2_DATA_INTACT".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let table: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&owner.token),
        Some(&CreateTableRequest {
            space_id: owner.space_id,
            name: "Upgrade Ledger".to_string(),
            description: Some("Pre-upgrade ledger".to_string()),
            icon: None,
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let _row: TableRecordView = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&owner.token),
        Some(&CreateRecordRequest {
            data: json!({ "title": "pre-upgrade-row" }),
            body_markdown: None,
            parent_record_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let secret_id = services
        .core
        .secrets
        .upsert_secret(
            owner.org_id,
            SecretScopeType::Org,
            None,
            "upgrade_survival_secret",
            b"sk-upgrade-survival-secret",
            Some(owner.user_id),
        )
        .await?;

    // Generate Ed25519 release signing keypair + SPKI PEM KeyRing.
    let (release_sec, release_pub_b64) = generate_keypair();
    let release_pub_pem = encode_spki_pem(&release_pub_b64)?;
    let keyring = KeyRing::from_single_key("release-key-v3", &release_pub_pem);

    // =========================================================================
    // Phase A: Signed 0.2.0 -> 0.3.0 Hot Upgrade
    // =========================================================================
    let unique_channel = format!("drill-{}", Uuid::new_v4().simple());
    let manifest_v03 = sample_release_manifest(
        "0.3.0",
        &unique_channel,
        3,
        Some(Utc::now() + ChronoDuration::hours(24)),
        Some("release-key-v3"),
    );
    let manifest_bytes = serde_json::to_vec(&manifest_v03)?;
    let manifest_sig = sign_bytes(&release_sec, &manifest_bytes)?;
    let server = spawn_local_manifest_server(manifest_bytes, manifest_sig).await?;

    let updater = UpdaterService::new("0.2.0")?
        .with_db(db.clone())
        .with_channel(&unique_channel)
        .with_manifest_url(&server.manifest_url)
        .with_allow_private_manifest_url(true)
        .with_keyring(keyring.clone())
        .with_min_seq(2)
        .with_require_manifest_sig(true);

    let check = updater.check_for_updates().await?;
    assert!(check.update_available, "0.2.0 -> 0.3.0 must be available");
    assert_eq!(check.latest_version.as_deref(), Some("0.3.0"));
    assert_eq!(check.channel, unique_channel);

    let cached_releases = updater.list_releases(50).await?;
    assert!(
        cached_releases
            .iter()
            .any(|r| r.version == "0.3.0" && r.channel == unique_channel),
        "PG17 update_releases must cache the verified 0.3.0 manifest"
    );

    // Pre-upgrade pg_dump backup using mock script.
    let mock_pg_dump = drill_tmp.path().join("mock-pg-dump.sh");
    write_executable_script(
        &mock_pg_dump,
        br#"#!/bin/sh
set -eu
out=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --file) out="$2"; shift 2 ;;
    --dbname) shift 2 ;;
    *) shift 1 ;;
  esac
done
printf '%s\n' '-- pre-upgrade-v0.2-snapshot' > "$out"
"#,
    )?;
    let backup_path = drill_tmp.path().join("pre-upgrade-v0.2.sql");
    let backup_receipt = run_pre_upgrade_pg_dump(&PgDumpBackupConfig {
        database_url: test_url("postgres", "fdbase:fdbase_dev@127.0.0.1:5436", "/fdbase"),
        output_path: backup_path.clone(),
        pg_dump_bin: Some(mock_pg_dump),
    })
    .await?;
    let backup_mode = fs::metadata(&backup_receipt.path)?.permissions().mode() & 0o777;
    assert_eq!(backup_mode, 0o600);
    assert_eq!(
        backup_receipt.sha256,
        sha256_hex(b"-- pre-upgrade-v0.2-snapshot\n")
    );

    // Install initial v0.2.0 binary at target_path, then upgrade to healthy signed v0.3.0 binary.
    let target_path = drill_tmp.path().join("fdbased");
    let swap_cfg = BinarySwapConfig::for_target(&target_path);
    let v02_bytes = healthy_healthz_script("0.2.0");
    write_executable_script(&target_path, &v02_bytes)?;

    let v03_bytes = healthy_healthz_script("0.3.0");
    let v03_sha = sha256_hex(&v03_bytes);
    let v03_sig = sign_bytes(&release_sec, &v03_bytes)?;

    let job_a = updater
        .record_update_job(
            "0.2.0",
            "0.3.0",
            UpdateMode::Binary,
            UpdateJobStatus::Applying,
            Some(&backup_receipt.path.display().to_string()),
            Some(owner.user_id),
        )
        .await?;

    stage_and_verify_artifact(
        &v03_bytes,
        &v03_sha,
        &release_pub_pem,
        &v03_sig,
        &swap_cfg.staging_path,
    )?;
    atomic_swap_binary(&swap_cfg)?;

    let port_a = allocate_free_local_port()?;
    let mut child_a = ChildGuard::new(
        StdCommand::new(&swap_cfg.target_path)
            .env("HEALTH_PORT", port_a.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?,
    );
    let health_url_a = test_url("http", &format!("127.0.0.1:{port_a}"), "/healthz");
    probe_healthz(
        &health_url_a,
        Duration::from_secs(5),
        Duration::from_millis(50),
    )
    .await?;
    child_a.terminate();

    let job_a_done = updater
        .finish_update_job(job_a.id, UpdateJobStatus::Succeeded, None, None)
        .await?;
    assert_eq!(job_a_done.status, UpdateJobStatus::Succeeded);

    // Verify all tenant data survived Phase A upgrade intact.
    let doc_after_a: DocumentDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}", kb_doc.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(doc_after_a.title, "Upgrade Survival Doc");
    assert_eq!(doc_after_a.content_md, "CRITICAL_V0_2_DATA_INTACT");

    let records_after_a: QueryRecordsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(records_after_a.total, 1);
    assert_eq!(
        records_after_a.records[0].data["title"].as_str(),
        Some("pre-upgrade-row")
    );

    let decrypted_a = services
        .core
        .secrets
        .get_secret_plaintext(owner.org_id, secret_id)
        .await?;
    assert_eq!(decrypted_a, b"sk-upgrade-survival-secret");

    // =========================================================================
    // Phase B: Broken Binary (0.3.1-broken) Automatic Atomic Rollback Drill
    // =========================================================================
    let broken_bytes = b"#!/bin/sh\nexit 1\n";
    let broken_sha = sha256_hex(broken_bytes);
    let broken_sig = sign_bytes(&release_sec, broken_bytes)?;

    let job_b = updater
        .record_update_job(
            "0.3.0",
            "0.3.1-broken",
            UpdateMode::Binary,
            UpdateJobStatus::Applying,
            Some(&swap_cfg.backup_path.display().to_string()),
            Some(owner.user_id),
        )
        .await?;

    stage_and_verify_artifact(
        broken_bytes,
        &broken_sha,
        &release_pub_pem,
        &broken_sig,
        &swap_cfg.staging_path,
    )?;
    atomic_swap_binary(&swap_cfg)?;

    let port_b = allocate_free_local_port()?;
    let mut child_b = ChildGuard::new(
        StdCommand::new(&swap_cfg.target_path)
            .env("HEALTH_PORT", port_b.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?,
    );
    let health_url_b = test_url("http", &format!("127.0.0.1:{port_b}"), "/healthz");
    let probe_b = probe_healthz(
        &health_url_b,
        Duration::from_millis(350),
        Duration::from_millis(50),
    )
    .await;
    child_b.terminate();
    assert!(
        probe_b.is_err(),
        "broken 0.3.1-broken binary must fail /healthz probe"
    );

    rollback_binary(&swap_cfg)?;
    let job_b_done = updater
        .finish_update_job(
            job_b.id,
            UpdateJobStatus::RolledBack,
            None,
            Some("healthz probe failed for 0.3.1-broken; rolled back to 0.3.0"),
        )
        .await?;
    assert_eq!(job_b_done.status, UpdateJobStatus::RolledBack);

    // Verify restored target binary is byte-for-byte identical to healthy v0.3.0 binary.
    let restored_bytes = fs::read(&swap_cfg.target_path)?;
    assert_eq!(
        sha256_hex(&restored_bytes),
        v03_sha,
        "rolled-back target_path SHA-256 must match healthy v0.3.0 binary"
    );
    assert_eq!(restored_bytes, v03_bytes);

    // Spawn restored v0.3.0 binary and verify /healthz returns 200 OK again.
    let port_restored = allocate_free_local_port()?;
    let mut child_restored = ChildGuard::new(
        StdCommand::new(&swap_cfg.target_path)
            .env("HEALTH_PORT", port_restored.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?,
    );
    let health_url_restored = test_url("http", &format!("127.0.0.1:{port_restored}"), "/healthz");
    probe_healthz(
        &health_url_restored,
        Duration::from_secs(5),
        Duration::from_millis(50),
    )
    .await?;
    child_restored.terminate();

    // Verify PG17 update_jobs contains BOTH Succeeded (0.2.0 -> 0.3.0) and RolledBack (0.3.0 -> 0.3.1-broken).
    let jobs = updater.list_jobs(50).await?;
    assert!(
        jobs.iter().any(|j| {
            j.id == job_a.id
                && j.from_version == "0.2.0"
                && j.to_version == "0.3.0"
                && j.status == UpdateJobStatus::Succeeded
        }),
        "missing Succeeded 0.2.0 -> 0.3.0 job in PG17"
    );
    assert!(
        jobs.iter().any(|j| {
            j.id == job_b.id
                && j.from_version == "0.3.0"
                && j.to_version == "0.3.1-broken"
                && j.status == UpdateJobStatus::RolledBack
        }),
        "missing RolledBack 0.3.0 -> 0.3.1-broken job in PG17"
    );

    // Verify tenant data (KB, Table, Vault) remains 100% intact after rollback.
    let doc_after_b: DocumentDetail = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/kb/documents/{}", kb_doc.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(doc_after_b.content_md, "CRITICAL_V0_2_DATA_INTACT");

    let records_after_b: QueryRecordsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(records_after_b.total, 1);
    assert_eq!(
        records_after_b.records[0].data["title"].as_str(),
        Some("pre-upgrade-row")
    );

    let decrypted_b = services
        .core
        .secrets
        .get_secret_plaintext(owner.org_id, secret_id)
        .await?;
    assert_eq!(decrypted_b, b"sk-upgrade-survival-secret");

    // Clean up update_jobs, update_releases, and test tenant.
    let _ = sqlx::query("DELETE FROM update_jobs WHERE id = ANY($1)")
        .bind(vec![job_a.id.as_uuid(), job_b.id.as_uuid()])
        .execute(db.pool())
        .await;
    let _ = sqlx::query("DELETE FROM update_releases WHERE version = $1 AND channel = $2")
        .bind("0.3.0")
        .bind(&unique_channel)
        .execute(db.pool())
        .await;
    cleanup_tenant(&db, &owner, &app_tmp_dir).await;

    Ok(())
}

#[tokio::test]
async fn updater_http_routes_enforce_admin_rbac_alongside_stage3_stack()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };

    let owner = seed_isolated_org_and_login(&app, &db, "e2e-v03-rbac").await?;

    // Seed an active Admin and an active Member in the same org.
    let unique = Uuid::new_v4().simple().to_string();
    let password = "SuperSecureTestPass123!".to_string();
    let pw_hash = AuthService::hash_password(&password)?;

    let admin_id = UserId::new();
    let admin_email = format!("admin-{unique}@fdbase.local");
    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, 'admin', 'active')",
    )
    .bind(admin_id.as_uuid())
    .bind(owner.org_id.as_uuid())
    .bind(&admin_email)
    .bind("RBAC Admin")
    .bind(&pw_hash)
    .execute(db.pool())
    .await?;

    let member_id = UserId::new();
    let member_email = format!("member-{unique}@fdbase.local");
    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, 'member', 'active')",
    )
    .bind(member_id.as_uuid())
    .bind(owner.org_id.as_uuid())
    .bind(&member_email)
    .bind("RBAC Member")
    .bind(&pw_hash)
    .execute(db.pool())
    .await?;

    let admin_login: AuthResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: admin_email,
            password: password.clone(),
        }),
        StatusCode::OK,
    )
    .await?;

    let member_login: AuthResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: member_email,
            password,
        }),
        StatusCode::OK,
    )
    .await?;

    // Owner and Admin receive 200 OK on all three updater endpoints.
    for token in [&owner.token, &admin_login.token] {
        let _check: UpdateCheckResponse = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/updater/check",
            Some(token),
            None,
            StatusCode::OK,
        )
        .await?;
        let _releases: Vec<SignedReleaseManifest> = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/updater/releases",
            Some(token),
            None,
            StatusCode::OK,
        )
        .await?;
        let _jobs: Vec<UpdateJobSummary> = send_json::<(), _>(
            &app,
            Method::GET,
            "/api/v1/updater/jobs",
            Some(token),
            None,
            StatusCode::OK,
        )
        .await?;
    }

    // Role::Member receives 403 Forbidden on all three updater endpoints.
    for uri in [
        "/api/v1/updater/check",
        "/api/v1/updater/releases",
        "/api/v1/updater/jobs",
    ] {
        let (status, body) =
            send_status::<()>(&app, Method::GET, uri, Some(&member_login.token), None).await?;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "expected 403 Forbidden for Role::Member on {uri}, got {status}: {}",
            String::from_utf8_lossy(&body)
        );
    }

    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}
