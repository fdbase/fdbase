use ed25519_dalek::{Signer, SigningKey};
use fdbase_ext::{
    MANIFEST_SCHEMA_VERSION_V2, PermissionsSpec, PluginCapabilitySlot, PluginDriver, PluginGrade,
    REGISTRY_INDEX_SCHEMA_VERSION_V1, RegistryIndexSnapshot, RegistryPackageEntry, RuntimeSpec,
    RuntimeTier, TransportType, UiSlot, build_test_fdbpkg_tar_gz, encode_ed25519_spki_pem,
    validate_fdbpkg_bytes,
};
use uuid::Uuid;

use super::*;

fn sample_manifest(id: &str, slug: &str) -> ManifestV2 {
    ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: id.to_string(),
        slug: slug.to_string(),
        version: "1.0.0".to_string(),
        name: HashMap::from([("en".to_string(), "Demo".to_string())]),
        description: None,
        license: "Apache-2.0".to_string(),
        runtime: RuntimeSpec {
            tier: RuntimeTier::Sidecar,
            transport: TransportType::ReverseWs,
            endpoint: None,
            healthcheck: None,
            rpc_timeout_sec: Some(15),
        },
        permissions: PermissionsSpec::default(),
        vault_secrets: Vec::new(),
        events: None,
        public_routes: Vec::new(),
        resources: None,
        capabilities: vec!["tools".to_string()],
        tools: Vec::new(),
        grade: Some(PluginGrade::G1),
        driver: Some(PluginDriver::Sidecar),
        capability_slots: vec![PluginCapabilitySlot::Tools],
        ui_slots: vec![UiSlot::Inspector],
        widgets: Vec::new(),
        depends_on: Vec::new(),
        parent_plugin: Some("core.workspace".to_string()),
    }
}

#[test]
fn scan_valid_local_manifests_prefers_canonical_filename_and_skips_invalid()
-> Result<(), Box<dyn std::error::Error>> {
    let root = std::env::temp_dir().join(format!("fdbase-p02-scan-{}", Uuid::new_v4()));
    let good_dir = root.join("extensions").join("good");
    let bad_dir = root.join("extensions").join("bad");
    fs::create_dir_all(&good_dir)?;
    fs::create_dir_all(&bad_dir)?;

    let canonical = sample_manifest("ext.canonical", "canonical");
    let legacy = sample_manifest("ext.legacy", "legacy");
    fs::write(
        good_dir.join(FDBPKG_MANIFEST_FILENAME),
        serde_json::to_vec(&canonical)?,
    )?;
    fs::write(good_dir.join("manifest.json"), serde_json::to_vec(&legacy)?)?;
    fs::write(bad_dir.join(FDBPKG_MANIFEST_FILENAME), b"{invalid")?;

    let found = scan_valid_local_manifests(&root);
    let _ = fs::remove_dir_all(&root);
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].0.id, "ext.canonical");
    Ok(())
}

#[test]
fn tuf_lite_snapshot_and_signed_fdbpkg_verify_extract_and_confine_cleanup()
-> Result<(), Box<dyn std::error::Error>> {
    let manifest = sample_manifest("ext.signed-demo", "signed-demo");
    let manifest_bytes = serde_json::to_vec(&manifest)?;
    let archive = build_test_fdbpkg_tar_gz(&[
        (FDBPKG_MANIFEST_FILENAME, &manifest_bytes),
        ("ui/app.html", b"<p>ok</p>"),
    ])?;
    let signing_key = SigningKey::from_bytes(&[9u8; 32]);
    let pub_pem = encode_ed25519_spki_pem(&signing_key.verifying_key().to_bytes());
    let sha = validate_fdbpkg_bytes(&archive, &FdbpkgLimits::default())?.archive_sha256;
    let sig_b64 = BASE64_STANDARD.encode(signing_key.sign(&archive).to_bytes());

    let snapshot = RegistryIndexSnapshot {
        schema_version: REGISTRY_INDEX_SCHEMA_VERSION_V1.to_string(),
        seq: 2,
        published_at: Utc::now(),
        expires_at: Utc::now() + chrono::Duration::hours(24),
        key_id: "k1".to_string(),
        revoked_key_ids: Vec::new(),
        entries: vec![RegistryPackageEntry {
            id: manifest.id.clone(),
            slug: manifest.slug.clone(),
            version: manifest.version.clone(),
            tier: "sidecar".to_string(),
            download_url: "https://registry.example.com/signed-demo.fdbpkg".to_string(),
            sha256: sha.clone(),
            signature_b64: sig_b64,
            size_bytes: archive.len() as u64,
            key_id: Some("k1".to_string()),
        }],
    };
    let raw_snap = serde_json::to_vec(&snapshot)?;
    let snap_sig = BASE64_STANDARD.encode(signing_key.sign(&raw_snap).to_bytes());

    let keys = HashMap::from([("k1".to_string(), pub_pem.clone())]);
    let trust = build_trust_store(&keys)?;
    let verified_snap =
        TufLiteVerifier::verify_snapshot_bytes(&raw_snap, &snap_sig, &trust, 1, Utc::now())?;
    let entry = &verified_snap.entries[0];

    let verified_pkg = verify_and_validate_fdbpkg(
        &archive,
        Some(&entry.sha256),
        Some(&pub_pem),
        Some(&entry.signature_b64),
        &FdbpkgLimits::default(),
    )?;
    assert_eq!(verified_pkg.manifest.id, "ext.signed-demo");

    assert!(
        verify_and_validate_fdbpkg(
            &archive,
            Some(&"0".repeat(64)),
            None,
            None,
            &FdbpkgLimits::default()
        )
        .is_err()
    );

    let root = std::env::temp_dir().join(format!("fdbase-p02-ext-{}", Uuid::new_v4()));
    let ext_root = root.join("extensions");
    let outside = root.join("outside");
    fs::create_dir_all(&outside)?;
    let dest = ext_root.join(&manifest.slug);
    let extracted = extract_fdbpkg_safely(&archive, &dest, &FdbpkgLimits::default())?;
    assert!(
        extracted
            .files
            .iter()
            .any(|f| f == FDBPKG_MANIFEST_FILENAME)
    );

    assert!(!remove_confined_dir(&ext_root, &outside));
    assert!(outside.exists());
    assert!(remove_confined_dir(&ext_root, &dest));
    assert!(!dest.exists());
    let _ = fs::remove_dir_all(&root);
    Ok(())
}

#[tokio::test]
async fn download_remote_fdbpkg_blocks_ssrf_loopback_rfc1918_and_imds() {
    for blocked in [
        "http://127.0.0.1:8080/evil.fdbpkg",
        "https://localhost/evil.fdbpkg",
        "http://169.254.169.254/latest/meta-data",
        "https://10.0.0.1/internal.fdbpkg",
        "https://192.168.1.5/lan.fdbpkg",
    ] {
        let err = download_remote_fdbpkg(blocked)
            .await
            .expect_err("expected SSRF target to be blocked fail-closed");
        assert!(
            matches!(err, AppError::Forbidden(_) | AppError::BadRequest(_)),
            "unexpected error variant for {blocked}: {err:?}"
        );
    }
}
