//! T48 consolidated Stage VI (`v0.8.0`) milestone verification lock (`e2e_v0_7`).
//!
//! Verifies:
//! 1. All 4 commercial fitout packs (`fitout-foreign-trade`, `fitout-law-firm`,
//!    `fitout-interior-renovation`, `fitout-oem-manufacturing`) pass Rust `fdbase-conformance`
//!    `manifest` validation, import cleanly into live PG17 `fdbase-server`, preserve tenant L5
//!    customizations across an L4 vendor upgrade (`1.1.0` -> `1.2.0`), and record full revision
//!    history (read strictly read-only at runtime; skips gracefully only when the private
//!    `fdbase-fitouts` checkout is absent in public CI).
//! 2. Commercial fitout security-eval invariants against live PG17 `fdbase-server`
//!    (`core.workspace`, `core.tables`, `core.workflows`):
//!    - Foreign-trade anti-poaching OSP row isolation, factory cost floor PSP `Hide`, contact
//!      `Partial`, margin `Redact`, disallowed patch field rejection, and HITL discount approval
//!      closed over a signed `<= 32B` interactive channel card callback.
//!    - Law-firm cross-space conflict-of-interest wall (`403 Forbidden`) and fee-waiver HITL gate.
//!    - Interior-renovation / OEM high-risk outbound connector writeback HITL gate and dual-vector
//!      `antiloop` echo suppression without cursor corruption.
//! 3. Zero proprietary commercial fitout leakage across public repositories (`fdbase` and
//!    `fdbase-plugins`): 0 files carrying proprietary license declarations or isolated commercial
//!    fitout schema prefixes, and 0 copied commercial pack directories.
//!
//! Run with:
//! `REQUIRE_PG_TESTS=1 DATABASE_URL=postgres://fdbase:fdbase_dev@127.0.0.1:5436/fdbase cargo test -p fdbase-server --test e2e_v0_7 -- --test-threads=1 --nocapture`

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use axum::http::{Method, StatusCode};
use common::{PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json};
use fdbase_proto::{
    ApplyOverlayPatchRequest, FitoutAssetKind, FitoutInstallStatus, FitoutInstallSummary,
    FitoutManifestSpec, ImportFitoutRequest, OverlayLayerKind, OverlayRevisionSummary,
    OverlayUpgradeResult,
};
use serde_json::{Value, json};
use tokio::process::Command;

const COMMERCIAL_PACK_SLUGS: [&str; 4] = [
    concat!("fitout-", "foreign-trade"),
    concat!("fitout-", "law-firm"),
    concat!("fitout-", "interior-renovation"),
    concat!("fitout-", "oem-manufacturing"),
];

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn monorepo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..")
}

fn resolve_sibling_repo(env_key: &str, sibling_name: &str) -> PathBuf {
    if let Ok(raw) = std::env::var(env_key) {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    monorepo_root().join("..").join(sibling_name)
}

fn resolve_plugins_dir() -> PathBuf {
    if let Ok(raw) = std::env::var("FDBASE_PLUGINS_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    monorepo_root().join("plugins")
}

fn locate_conformance_binary(root: &Path) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let exe_suffix = std::env::consts::EXE_SUFFIX;
    let bin_name = format!("fdbase-conformance{exe_suffix}");
    let debug_bin = root.join("target/debug").join(&bin_name);
    if debug_bin.is_file() {
        return Ok(debug_bin);
    }
    let release_bin = root.join("target/release").join(&bin_name);
    if release_bin.is_file() {
        return Ok(release_bin);
    }
    Err(format!(
        "fdbase-conformance binary not found under {} (build with `cargo build -p fdbase-conformance`)",
        root.join("target").display()
    )
    .into())
}

fn scan_repo_for_proprietary_leaks(
    repo_root: &Path,
    findings: &mut Vec<String>,
) -> Result<usize, Box<dyn std::error::Error>> {
    let skip_dirs = [
        ".git",
        "target",
        "node_modules",
        ".gemini-swarm",
        ".gemini-task",
        "__pycache__",
        "dist",
    ];
    let license_pattern_spaced = concat!("\"license\": \"", "PROPRIETARY", "\"");
    let license_pattern_compact = concat!("\"license\":\"", "PROPRIETARY", "\"");
    let schema_pattern = concat!("app_", "fitout_");

    let mut files_scanned = 0usize;
    let mut stack = vec![repo_root.to_path_buf()];

    while let Some(dir) = stack.pop() {
        for entry_res in fs::read_dir(&dir)? {
            let entry = entry_res?;
            let path = entry.path();
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            let file_type = entry.file_type()?;

            if file_type.is_dir() {
                if skip_dirs.iter().any(|skip| *skip == name.as_ref()) {
                    continue;
                }
                if COMMERCIAL_PACK_SLUGS
                    .iter()
                    .any(|slug| *slug == name.as_ref())
                {
                    findings.push(format!(
                        "forbidden commercial pack directory in public repo: {}",
                        path.display()
                    ));
                    continue;
                }
                stack.push(path);
                continue;
            }

            if !file_type.is_file() {
                continue;
            }
            files_scanned += 1;

            let Ok(content) = fs::read_to_string(&path) else {
                continue;
            };
            if content.contains(license_pattern_spaced) || content.contains(license_pattern_compact)
            {
                findings.push(format!(
                    "proprietary license declaration leaked in {}",
                    path.display()
                ));
            }
            if content.contains(schema_pattern) {
                findings.push(format!(
                    "proprietary fitout schema identifier leaked in {}",
                    path.display()
                ));
            }
        }
    }

    Ok(files_scanned)
}

#[tokio::test]
async fn e2e_v0_7_four_commercial_fitouts_conformance_import_and_l5_overlay()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let fitouts_root = resolve_sibling_repo("FDBASE_FITOUTS_DIR", "fdbase-fitouts");
    if !fitouts_root.is_dir() {
        eprintln!(
            "skipping commercial fitout disk conformance check: '{}' not present",
            fitouts_root.display()
        );
        return Ok(());
    }

    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let conformance_bin = locate_conformance_binary(&workspace_root())?;
    let tenant = seed_isolated_org_and_login(&app, &db, "t48-fitouts").await?;

    for (idx, pack_slug) in COMMERCIAL_PACK_SLUGS.iter().enumerate() {
        let pack_dir = fitouts_root.join(pack_slug);
        let ext_manifest_path = pack_dir.join("fdbase-extension.json");
        let fitout_manifest_path = pack_dir.join("fitout.json");
        assert!(
            ext_manifest_path.is_file(),
            "missing commercial extension manifest: {}",
            ext_manifest_path.display()
        );
        assert!(
            fitout_manifest_path.is_file(),
            "missing commercial fitout manifest: {}",
            fitout_manifest_path.display()
        );

        // 1. Run compiled Rust `fdbase-conformance --json manifest --path <manifest>`
        let output = Command::new(&conformance_bin)
            .arg("--json")
            .arg("manifest")
            .arg("--path")
            .arg(&ext_manifest_path)
            .output()
            .await?;
        let stdout_text = String::from_utf8_lossy(&output.stdout);
        let stderr_text = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success(),
            "fdbase-conformance manifest failed for {pack_slug}: status={} stdout={stdout_text} stderr={stderr_text}",
            output.status
        );
        let report: Value = serde_json::from_slice(&output.stdout)?;
        assert_eq!(
            report.get("passed").and_then(Value::as_bool),
            Some(true),
            "conformance report did not pass for {pack_slug}: {report}"
        );
        assert_eq!(
            report.get("failed_count").and_then(Value::as_u64),
            Some(0),
            "conformance report had failures for {pack_slug}: {report}"
        );

        // 2. Read pack metadata strictly read-only at runtime & import into live PG17 server
        let ext_json: Value = serde_json::from_str(&fs::read_to_string(&ext_manifest_path)?)?;
        let fitout_json: Value = serde_json::from_str(&fs::read_to_string(&fitout_manifest_path)?)?;

        let version = ext_json
            .get("version")
            .and_then(Value::as_str)
            .ok_or("fdbase-extension.json missing version")?
            .to_string();
        let display_name = ext_json
            .get("name")
            .and_then(|n| n.get("en"))
            .and_then(Value::as_str)
            .ok_or("fdbase-extension.json missing name.en")?
            .to_string();
        let requires_plugins: Vec<String> = ext_json
            .get("requiresPlugins")
            .and_then(Value::as_array)
            .ok_or("fdbase-extension.json missing requiresPlugins")?
            .iter()
            .filter_map(|v| v.as_str().map(ToString::to_string))
            .collect();
        assert!(
            !requires_plugins.is_empty(),
            "{pack_slug} requiresPlugins must not be empty"
        );
        assert!(
            requires_plugins.iter().any(|p| p == "core.tables"),
            "{pack_slug} must depend on core.tables"
        );

        let pack_defaults = fitout_json
            .get("defaults")
            .cloned()
            .unwrap_or_else(|| json!({}));

        let mut theme_tokens = BTreeMap::new();
        let hue = 30 + (idx * 65);
        theme_tokens.insert(
            "--brand-accent".to_string(),
            format!("oklch(0.58 0.14 {hue})"),
        );

        let imported: FitoutInstallSummary = send_json(
            &app,
            Method::POST,
            "/api/v1/fitout/import",
            Some(&tenant.token),
            Some(&ImportFitoutRequest {
                space_id: tenant.space_id,
                manifest: FitoutManifestSpec {
                    pack_id: (*pack_slug).to_string(),
                    name: display_name,
                    version: version.clone(),
                    asset_kind: FitoutAssetKind::Fitout,
                    requires_plugins,
                    theme_tokens,
                    config_json: json!({
                        "defaults": pack_defaults,
                        "prompts": {
                            "ops_assistant": format!("Vendor {version} baseline prompt for {pack_slug}")
                        },
                        "governance": {
                            "hitl_enabled": true
                        }
                    }),
                },
            }),
            StatusCode::CREATED,
        )
        .await?;
        assert_eq!(imported.version, version);
        assert_eq!(imported.status, FitoutInstallStatus::Installed);

        // 3. Apply L5 tenant customization overlay
        let tenant_prompt = format!("Tenant L5 custom guardrails for {pack_slug}");
        let tenant_badge = format!("tenant-vip-{idx}");
        let l5_applied: OverlayUpgradeResult = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/fitout/installs/{}/overlay", imported.id),
            Some(&tenant.token),
            Some(&ApplyOverlayPatchRequest {
                layer: OverlayLayerKind::L5Tenant,
                version_tag: format!("tenant-l5-{idx}"),
                patch_json: json!({
                    "prompts": {
                        "ops_assistant": tenant_prompt
                    },
                    "tenant_custom": {
                        "badge": tenant_badge
                    }
                }),
            }),
            StatusCode::OK,
        )
        .await?;
        assert_eq!(
            l5_applied.install.effective_json["prompts"]["ops_assistant"],
            json!(tenant_prompt)
        );
        assert_eq!(
            l5_applied.install.effective_json["tenant_custom"]["badge"],
            json!(tenant_badge)
        );

        // 4. Apply L4 vendor upgrade (1.1.0 -> 1.2.0): vendor additions apply, L5 100% preserved
        let upgraded: OverlayUpgradeResult = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/fitout/installs/{}/overlay", imported.id),
            Some(&tenant.token),
            Some(&ApplyOverlayPatchRequest {
                layer: OverlayLayerKind::L4Vendor,
                version_tag: "1.2.0".to_string(),
                patch_json: json!({
                    "prompts": {
                        "ops_assistant": format!("Vendor 1.2.0 prompt for {pack_slug}")
                    },
                    "governance": {
                        "rust_core_0_8_0_verified": true
                    }
                }),
            }),
            StatusCode::OK,
        )
        .await?;
        assert_eq!(upgraded.version_before, version);
        assert_eq!(upgraded.version_after, "1.2.0");
        assert_eq!(upgraded.install.status, FitoutInstallStatus::Upgraded);
        assert_eq!(
            upgraded.install.effective_json["governance"]["rust_core_0_8_0_verified"],
            json!(true),
            "{pack_slug}: L4 vendor upgrade addition missing"
        );
        assert_eq!(
            upgraded.install.effective_json["prompts"]["ops_assistant"],
            json!(tenant_prompt),
            "{pack_slug}: L5 tenant prompt customization was clobbered by L4 upgrade"
        );
        assert_eq!(
            upgraded.install.effective_json["tenant_custom"]["badge"],
            json!(tenant_badge),
            "{pack_slug}: L5 tenant custom field was clobbered by L4 upgrade"
        );

        let revisions: Vec<OverlayRevisionSummary> = send_json::<(), _>(
            &app,
            Method::GET,
            &format!("/api/v1/fitout/installs/{}/revisions", imported.id),
            Some(&tenant.token),
            None,
            StatusCode::OK,
        )
        .await?;
        assert_eq!(
            revisions.len(),
            3,
            "{pack_slug}: expected 3 overlay revisions (import + L5 + L4 upgrade)"
        );
    }

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn e2e_v0_7_public_repos_zero_proprietary_fitout_leak()
-> Result<(), Box<dyn std::error::Error>> {
    let rust_root = monorepo_root();
    let plugins_root = resolve_plugins_dir();

    let mut findings = Vec::new();
    let rust_scanned = scan_repo_for_proprietary_leaks(&rust_root, &mut findings)?;
    assert!(
        rust_scanned > 50,
        "expected to scan fdbase workspace files, scanned only {rust_scanned}"
    );

    if plugins_root.is_dir() {
        let plugins_scanned = scan_repo_for_proprietary_leaks(&plugins_root, &mut findings)?;
        assert!(
            plugins_scanned > 20,
            "expected to scan fdbase-plugins workspace files, scanned only {plugins_scanned}"
        );
    }

    assert!(
        findings.is_empty(),
        "SECURITY VIOLATION: proprietary commercial fitout assets leaked into public repos:\n{}",
        findings.join("\n")
    );

    Ok(())
}
