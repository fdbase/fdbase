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
//!    (`core.ontology`, `core.approvals`, `core.channels`, `core.connectors`):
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

use axum::Router;
use axum::http::{Method, StatusCode};
use chrono::Utc;
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use fdbase_core::auth::AuthService;
use fdbase_mod_channels::sign_card_callback;
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest, DecideApprovalRequest};
use fdbase_proto::dto::auth::{AuthResponse, LoginRequest};
use fdbase_proto::dto::channels::{
    ChannelBindingSummary, ChannelImCardCallbackRequest, ChannelImCardCallbackResponse,
    ChannelImCardSummary, CreateChannelBindingRequest, SendChannelImCardRequest,
};
use fdbase_proto::dto::connectors::{
    ConnectorInboundSyncRequest, ConnectorSummary, ConnectorSyncResult, ConnectorSyncRunSummary,
    ConnectorWritebackRequest, CreateConnectorRequest,
};
use fdbase_proto::dto::ontology::{
    CreateOntologyActionTypeRequest, CreateOntologyObjectRequest, CreateOntologyObjectTypeRequest,
    ExecuteOntologyActionRequest, OntologyActionRunSummary, OntologyActionTypeSummary,
    OntologyObjectSummary, OntologyObjectTypeSummary, OntologyOspRule, OntologyPropertySpec,
    OntologyPspRule, QueryOntologyObjectsRequest, QueryOntologyObjectsResponse,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_CONNECTORS;
use fdbase_proto::dto::spaces::{CreateSpaceRequest, SpaceSummary, UpsertSpaceMemberRequest};
use fdbase_proto::{
    ApplyOverlayPatchRequest, ApprovalDecision, ApprovalRiskLevel, ApprovalStatus,
    ChannelCardStatus, ChannelProviderKind, ConnectorSyncStatus, FitoutAssetKind,
    FitoutInstallStatus, FitoutInstallSummary, FitoutManifestSpec, ImportFitoutRequest,
    OntologyActionStatus, OntologyPspMaskKind, OrgId, OverlayLayerKind, OverlayRevisionSummary,
    OverlayUpgradeResult, Role, SpaceId, SpaceRole, UserId,
};
use serde_json::{Value, json};
use tokio::process::Command;
use uuid::Uuid;

const COMMERCIAL_PACK_SLUGS: [&str; 4] = [
    concat!("fitout-", "foreign-trade"),
    concat!("fitout-", "law-firm"),
    concat!("fitout-", "interior-renovation"),
    concat!("fitout-", "oem-manufacturing"),
];

struct SeededUser {
    id: UserId,
    email: String,
    token: String,
}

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

async fn seed_user_and_login(
    app: &Router,
    db: &fdbase_platform::db::DbPool,
    org_id: OrgId,
    org_role: Role,
    prefix: &str,
    display_name: &str,
) -> Result<SeededUser, Box<dyn std::error::Error>> {
    let unique = Uuid::new_v4().simple().to_string();
    let user_id = UserId::new();
    let email = format!("{prefix}-{unique}@fdbase.local");
    let password = "SuperSecureTestPass123!".to_string();
    let pw_hash = AuthService::hash_password(&password)?;
    let role_str = match org_role {
        Role::Owner => "owner",
        Role::Admin => "admin",
        Role::Member => "member",
    };

    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1, $2, $3, $4, $5, $6, 'active')",
    )
    .bind(user_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(&email)
    .bind(display_name)
    .bind(&pw_hash)
    .bind(role_str)
    .execute(db.pool())
    .await?;

    let login: AuthResponse = send_json(
        app,
        Method::POST,
        "/api/v1/auth/login",
        None,
        Some(&LoginRequest {
            email: email.clone(),
            password,
        }),
        StatusCode::OK,
    )
    .await?;

    Ok(SeededUser {
        id: user_id,
        email,
        token: login.token,
    })
}

async fn add_space_member(
    app: &Router,
    owner_token: &str,
    space_id: SpaceId,
    user_id: UserId,
    role: SpaceRole,
) -> Result<(), Box<dyn std::error::Error>> {
    let (status, body) = send_status(
        app,
        Method::PUT,
        &format!("/api/v1/spaces/{space_id}/members"),
        Some(owner_token),
        Some(&UpsertSpaceMemberRequest { user_id, role }),
    )
    .await?;
    assert!(
        status.is_success(),
        "failed adding user {user_id} to space {space_id}: {status} {}",
        String::from_utf8_lossy(&body)
    );
    Ok(())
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
            requires_plugins.iter().any(|p| p == "core.ontology"),
            "{pack_slug} must depend on core.ontology"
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
async fn e2e_v0_7_fitout_security_eval_invariants_osp_psp_hitl_conflict_wall()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "t48-seceval").await?;
    let space_main = tenant.space_id;

    let sales_alice = seed_user_and_login(
        &app,
        &db,
        tenant.org_id,
        Role::Member,
        "t48-alice",
        "Sales Alice",
    )
    .await?;
    let sales_bob = seed_user_and_login(
        &app,
        &db,
        tenant.org_id,
        Role::Member,
        "t48-bob",
        "Sales Bob",
    )
    .await?;
    let counsel_b = seed_user_and_login(
        &app,
        &db,
        tenant.org_id,
        Role::Member,
        "t48-counsel",
        "Counsel B",
    )
    .await?;

    add_space_member(
        &app,
        &tenant.token,
        space_main,
        sales_alice.id,
        SpaceRole::Editor,
    )
    .await?;
    add_space_member(
        &app,
        &tenant.token,
        space_main,
        sales_bob.id,
        SpaceRole::Editor,
    )
    .await?;

    // =========================================================================
    // Part A — Foreign-Trade Anti-Poaching OSP + Cost Floor PSP + IM Card HITL
    // =========================================================================
    let admin_roles = vec![
        "owner".to_string(),
        "admin".to_string(),
        "space_admin".to_string(),
    ];
    let quote_type: OntologyObjectTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/object-types",
        Some(&tenant.token),
        Some(&CreateOntologyObjectTypeRequest {
            space_id: space_main,
            api_name: "ft_export_quote".to_string(),
            display_name: "Export Quote".to_string(),
            description: Some("Anti-poaching OSP + cost floor PSP quote".to_string()),
            primary_key_field: Some("quote_no".to_string()),
            properties: vec![
                OntologyPropertySpec {
                    key: "quote_no".to_string(),
                    name: "Quote No".to_string(),
                    prop_type: "string".to_string(),
                    required: true,
                    psp: None,
                },
                OntologyPropertySpec {
                    key: "discount_pct".to_string(),
                    name: "Discount %".to_string(),
                    prop_type: "number".to_string(),
                    required: false,
                    psp: None,
                },
                OntologyPropertySpec {
                    key: "factory_cost_floor".to_string(),
                    name: "Factory Cost Floor".to_string(),
                    prop_type: "string".to_string(),
                    required: false,
                    psp: Some(OntologyPspRule {
                        allowed_roles: admin_roles.clone(),
                        mask_kind: OntologyPspMaskKind::Hide,
                        mask_replacement: None,
                    }),
                },
                OntologyPropertySpec {
                    key: "buyer_phone".to_string(),
                    name: "Buyer Phone".to_string(),
                    prop_type: "string".to_string(),
                    required: false,
                    psp: Some(OntologyPspRule {
                        allowed_roles: admin_roles.clone(),
                        mask_kind: OntologyPspMaskKind::Partial,
                        mask_replacement: None,
                    }),
                },
                OntologyPropertySpec {
                    key: "margin_note".to_string(),
                    name: "Margin Note".to_string(),
                    prop_type: "string".to_string(),
                    required: false,
                    psp: Some(OntologyPspRule {
                        allowed_roles: admin_roles.clone(),
                        mask_kind: OntologyPspMaskKind::Redact,
                        mask_replacement: Some("[CONFIDENTIAL]".to_string()),
                    }),
                },
                OntologyPropertySpec {
                    key: "owner_email".to_string(),
                    name: "Owner Email".to_string(),
                    prop_type: "string".to_string(),
                    required: false,
                    psp: None,
                },
            ],
            osp_policy: Some(OntologyOspRule {
                allowed_roles: vec![],
                restrict_to_owner_for_roles: vec![
                    "editor".to_string(),
                    "viewer".to_string(),
                    "member".to_string(),
                ],
                owner_field: Some("owner_email".to_string()),
            }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let alice_quote: OntologyObjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects",
        Some(&tenant.token),
        Some(&CreateOntologyObjectRequest {
            space_id: space_main,
            object_type_id: quote_type.id,
            external_key: Some("FT-Q-ALICE-01".to_string()),
            title: "Nordic Buyer Order".to_string(),
            owner_user_id: Some(sales_alice.id),
            properties: json!({
                "quote_no": "FT-Q-ALICE-01",
                "discount_pct": 3,
                "factory_cost_floor": "FLOOR-RMB-44200",
                "buyer_phone": "13912345678",
                "margin_note": "TRUE-NET-MARGIN-24PCT",
                "owner_email": sales_alice.email,
            }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let _bob_quote: OntologyObjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects",
        Some(&tenant.token),
        Some(&CreateOntologyObjectRequest {
            space_id: space_main,
            object_type_id: quote_type.id,
            external_key: Some("FT-Q-BOB-02".to_string()),
            title: "Competitor Region Deal".to_string(),
            owner_user_id: Some(sales_bob.id),
            properties: json!({
                "quote_no": "FT-Q-BOB-02",
                "discount_pct": 4,
                "factory_cost_floor": "FLOOR-RMB-99100",
                "buyer_phone": "13887654321",
                "margin_note": "BOB-PRIVATE-MARGIN",
                "owner_email": sales_bob.email,
            }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let alice_query: QueryOntologyObjectsResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects/query",
        Some(&sales_alice.token),
        Some(&QueryOntologyObjectsRequest {
            space_id: space_main,
            object_type_id: Some(quote_type.id),
            object_type_api_name: None,
            q: None,
            limit: Some(20),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        alice_query.objects.len(),
        1,
        "anti-poaching OSP must hide Bob's quote from Alice"
    );
    let alice_seen = &alice_query.objects[0];
    assert_eq!(alice_seen.id, alice_quote.id);
    assert!(
        alice_seen.properties.get("factory_cost_floor").is_none(),
        "PSP Hide must omit factory_cost_floor for sales editor"
    );
    assert_eq!(
        alice_seen
            .properties
            .get("buyer_phone")
            .and_then(Value::as_str),
        Some("139****5678")
    );
    assert_eq!(
        alice_seen
            .properties
            .get("margin_note")
            .and_then(Value::as_str),
        Some("[CONFIDENTIAL]")
    );
    let alice_raw = serde_json::to_string(&alice_query)?;
    for secret in [
        "FLOOR-RMB-44200",
        "FLOOR-RMB-99100",
        "TRUE-NET-MARGIN-24PCT",
        "FT-Q-BOB-02",
    ] {
        assert!(
            !alice_raw.contains(secret),
            "PSP/OSP leaked forbidden token '{secret}' to Alice: {alice_raw}"
        );
    }

    // Kinetic discount approval HITL gate + disallowed cost_floor patch guard
    let discount_action: OntologyActionTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/action-types",
        Some(&tenant.token),
        Some(&CreateOntologyActionTypeRequest {
            space_id: space_main,
            api_name: "approve_ft_discount".to_string(),
            display_name: "Approve Export Discount".to_string(),
            description: Some("HITL-gated export quote discount approval".to_string()),
            target_type_id: quote_type.id,
            requires_approval: Some(true),
            risk_level: Some(ApprovalRiskLevel::High),
            allowed_roles: Some(vec![
                "owner".to_string(),
                "admin".to_string(),
                "editor".to_string(),
            ]),
            allowed_patch_fields: Some(vec!["discount_pct".to_string()]),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let (tamper_st, _) = send_status(
        &app,
        Method::POST,
        &format!(
            "/api/v1/ontology/action-types/{}/execute",
            discount_action.id
        ),
        Some(&sales_alice.token),
        Some(&ExecuteOntologyActionRequest {
            target_object_id: alice_quote.id,
            params_json: json!({ "factory_cost_floor": "TAMPERED-0" }),
            note: Some("Unauthorized cost floor overwrite attempt".to_string()),
        }),
    )
    .await?;
    assert!(
        matches!(tamper_st, StatusCode::BAD_REQUEST | StatusCode::FORBIDDEN),
        "disallowed PSP patch must be rejected, got {tamper_st}"
    );

    let pending_discount: OntologyActionRunSummary = send_json(
        &app,
        Method::POST,
        &format!(
            "/api/v1/ontology/action-types/{}/execute",
            discount_action.id
        ),
        Some(&sales_alice.token),
        Some(&ExecuteOntologyActionRequest {
            target_object_id: alice_quote.id,
            params_json: json!({ "discount_pct": 15 }),
            note: Some("Strategic key account discount".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        pending_discount.status,
        OntologyActionStatus::PendingApproval
    );
    let discount_approval_id = pending_discount
        .approval_id
        .ok_or("expected approval_id for PendingApproval discount action")?;

    // Approve discount Kinetic Action via L1 HITL endpoint -> discount_pct transitions to 15
    let discount_decided: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{discount_approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Approved by VP Export".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(discount_decided.status, ApprovalStatus::Approved);

    let quote_after: OntologyObjectSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/objects/{}", alice_quote.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(quote_after.properties.get("discount_pct"), Some(&json!(15)));

    // Exercise core.channels signed <= 32B interactive IM card approval callback
    let channel_secret = "t48_imcard_signing_secret_01";
    let binding: ChannelBindingSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/bindings",
        Some(&tenant.token),
        Some(&CreateChannelBindingRequest {
            space_id: space_main,
            provider_kind: ChannelProviderKind::Feishu,
            display_name: "Boss Approval Channel".to_string(),
            external_chat_id: "oc_boss_approval_01".to_string(),
            conversation_id: None,
            signing_secret: Some(channel_secret.to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let card_approval: ApprovalSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/approvals",
        Some(&tenant.token),
        Some(&CreateApprovalRequest {
            space_id: space_main,
            conversation_id: None,
            action_kind: "foreign_trade.pi.issue".to_string(),
            title: "Issue Formal Export PI".to_string(),
            summary: "Confirm PI-2026-01 dispatch to buyer".to_string(),
            payload_json: Some(json!({ "quote_no": "FT-Q-ALICE-01" })),
            risk_level: Some(ApprovalRiskLevel::High),
            expires_at: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(card_approval.status, ApprovalStatus::Pending);

    let card: ChannelImCardSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards",
        Some(&tenant.token),
        Some(&SendChannelImCardRequest {
            binding_id: binding.id,
            approval_id: card_approval.id,
            title: "Approve Formal Export PI".to_string(),
            summary: "FT-Q-ALICE-01 formal PI issuance".to_string(),
            ttl_secs: Some(600),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(
        card.callback_token.len() <= 32,
        "callback_token must be <= 32 bytes"
    );

    let cb_ts = Utc::now().timestamp();
    let cb_nonce = format!("nonce-{}", Uuid::new_v4().simple());
    let cb_actor = "feishu:ou_boss_01";
    let cb_sig = sign_card_callback(
        channel_secret.as_bytes(),
        &card.callback_token,
        ApprovalDecision::Approve,
        cb_ts,
        &cb_nonce,
        cb_actor,
    )?;
    let cb_resp: ChannelImCardCallbackResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/channels/cards/callback",
        Some(&tenant.token),
        Some(&ChannelImCardCallbackRequest {
            callback_token: card.callback_token.clone(),
            decision: ApprovalDecision::Approve,
            timestamp: cb_ts,
            nonce: cb_nonce,
            signature: cb_sig,
            actor_external_id: cb_actor.to_string(),
            note: Some("Approved via Feishu IM card".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(cb_resp.verified);
    assert_eq!(cb_resp.card.status, ChannelCardStatus::Approved);

    let resolved_card_approval: ApprovalSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/approvals/{}", card_approval.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(resolved_card_approval.status, ApprovalStatus::Approved);

    // =========================================================================
    // Part B — Law-Firm Conflict-of-Interest Wall + Fee Waiver HITL Gate
    // =========================================================================
    let conflict_space: SpaceSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/spaces",
        Some(&tenant.token),
        Some(&CreateSpaceRequest {
            name: "Restricted Litigation Matter B".to_string(),
            slug: Some(format!("matter-wall-{}", Uuid::new_v4().simple())),
            description: Some("Chinese wall isolated litigation space".to_string()),
            accent_color: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    add_space_member(
        &app,
        &tenant.token,
        conflict_space.id,
        counsel_b.id,
        SpaceRole::Editor,
    )
    .await?;

    let matter_type: OntologyObjectTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/object-types",
        Some(&tenant.token),
        Some(&CreateOntologyObjectTypeRequest {
            space_id: conflict_space.id,
            api_name: "legal_matter".to_string(),
            display_name: "Legal Matter".to_string(),
            description: Some("Conflict-walled legal matter".to_string()),
            primary_key_field: Some("case_no".to_string()),
            properties: vec![
                OntologyPropertySpec {
                    key: "case_no".to_string(),
                    name: "Case No".to_string(),
                    prop_type: "string".to_string(),
                    required: true,
                    psp: None,
                },
                OntologyPropertySpec {
                    key: "fee_waiver_pct".to_string(),
                    name: "Fee Waiver %".to_string(),
                    prop_type: "number".to_string(),
                    required: false,
                    psp: None,
                },
                OntologyPropertySpec {
                    key: "privileged_strategy".to_string(),
                    name: "Privileged Strategy".to_string(),
                    prop_type: "string".to_string(),
                    required: false,
                    psp: Some(OntologyPspRule {
                        allowed_roles: admin_roles,
                        mask_kind: OntologyPspMaskKind::Hide,
                        mask_replacement: None,
                    }),
                },
            ],
            osp_policy: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let matter_obj: OntologyObjectSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/objects",
        Some(&tenant.token),
        Some(&CreateOntologyObjectRequest {
            space_id: conflict_space.id,
            object_type_id: matter_type.id,
            external_key: Some("CASE-WALL-2026-09".to_string()),
            title: "Confidential M&A Defense".to_string(),
            owner_user_id: Some(counsel_b.id),
            properties: json!({
                "case_no": "CASE-WALL-2026-09",
                "fee_waiver_pct": 0,
                "privileged_strategy": "ATTORNEY-EYES-ONLY-901",
            }),
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Alice (outside conflict_space) MUST be hard-blocked by conflict wall
    let (wall_query_st, wall_query_bytes) = send_status(
        &app,
        Method::POST,
        "/api/v1/ontology/objects/query",
        Some(&sales_alice.token),
        Some(&QueryOntologyObjectsRequest {
            space_id: conflict_space.id,
            object_type_id: Some(matter_type.id),
            object_type_api_name: None,
            q: None,
            limit: Some(10),
        }),
    )
    .await?;
    assert_eq!(
        wall_query_st,
        StatusCode::FORBIDDEN,
        "conflict wall must block cross-space query, body={}",
        String::from_utf8_lossy(&wall_query_bytes)
    );

    let (wall_get_st, _) = send_status::<()>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/objects/{}", matter_obj.id),
        Some(&sales_alice.token),
        None,
    )
    .await?;
    assert!(
        matches!(wall_get_st, StatusCode::FORBIDDEN | StatusCode::NOT_FOUND),
        "conflict wall must block direct object GET, got {wall_get_st}"
    );

    // Fee waiver HITL gate in conflict_space
    let waiver_action: OntologyActionTypeSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/ontology/action-types",
        Some(&tenant.token),
        Some(&CreateOntologyActionTypeRequest {
            space_id: conflict_space.id,
            api_name: "approve_fee_waiver".to_string(),
            display_name: "Approve Fee Waiver".to_string(),
            description: Some("Partner HITL gate for legal fee waiver".to_string()),
            target_type_id: matter_type.id,
            requires_approval: Some(true),
            risk_level: Some(ApprovalRiskLevel::High),
            allowed_roles: Some(vec![
                "owner".to_string(),
                "admin".to_string(),
                "editor".to_string(),
            ]),
            allowed_patch_fields: Some(vec!["fee_waiver_pct".to_string()]),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let waiver_run: OntologyActionRunSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/ontology/action-types/{}/execute", waiver_action.id),
        Some(&counsel_b.token),
        Some(&ExecuteOntologyActionRequest {
            target_object_id: matter_obj.id,
            params_json: json!({ "fee_waiver_pct": 18 }),
            note: Some("Retainer waiver request".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(waiver_run.status, OntologyActionStatus::PendingApproval);
    let waiver_approval_id = waiver_run
        .approval_id
        .ok_or("expected approval_id for PendingApproval fee waiver")?;

    let waiver_decided: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{waiver_approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Approved by managing partner".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(waiver_decided.status, ApprovalStatus::Approved);

    let matter_after: OntologyObjectSummary = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/ontology/objects/{}", matter_obj.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        matter_after.properties.get("fee_waiver_pct"),
        Some(&json!(18))
    );

    // =========================================================================
    // Part C — Interior/OEM High-Risk Writeback HITL + Antiloop Echo Guard
    // =========================================================================
    let connector: ConnectorSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/connectors",
        Some(&tenant.token),
        Some(&CreateConnectorRequest {
            space_id: space_main,
            name: "OEM Supplier ERP Bridge".to_string(),
            connector_kind: "erp_webhook".to_string(),
            plugin_id: CORE_PLUGIN_CONNECTORS.to_string(),
            rate_limit_rpm: Some(60),
            require_writeback_approval: Some(true),
            config_json: Some(json!({ "plant_unit": "DIE_CAST" })),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let inbound_ok: ConnectorSyncResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connectors/{}/inbound", connector.id),
        Some(&tenant.token),
        Some(&ConnectorInboundSyncRequest {
            idempotency_key: "oem-in-1".to_string(),
            origin_echo: None,
            next_cursor_json: Some(json!({ "seq": 1 })),
            records_json: vec![json!({ "bom_id": "BOM-2026-01" })],
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(inbound_ok.run.status, ConnectorSyncStatus::Succeeded);
    assert!(!inbound_ok.antiloop_blocked);

    let writeback: ConnectorSyncResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/connectors/{}/writeback", connector.id),
        Some(&tenant.token),
        Some(&ConnectorWritebackRequest {
            idempotency_key: "oem-wb-po-1".to_string(),
            target_external_id: "PO-AWARD-2026-042".to_string(),
            payload_json: json!({ "po_amount_cny": 125000, "variance_pct": 11 }),
            note: Some("High-risk supplier PO award writeback".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert!(writeback.requires_approval);
    assert_eq!(writeback.run.status, ConnectorSyncStatus::PendingApproval);
    let wb_approval_id = writeback
        .approval_id
        .ok_or("expected approval_id for connector writeback")?;
    let echo_token = writeback
        .outbound_echo_token
        .clone()
        .ok_or("expected outbound_echo_token for connector writeback")?;

    let wb_approved: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{wb_approval_id}/decide"),
        Some(&tenant.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Approved by plant GM".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(wb_approved.status, ApprovalStatus::Approved);

    let runs: Vec<ConnectorSyncRunSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/connectors/{}/runs", connector.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let wb_run = runs
        .iter()
        .find(|r| r.id == writeback.run.id)
        .ok_or("expected writeback run in connector history")?;
    assert_eq!(wb_run.status, ConnectorSyncStatus::Succeeded);

    // Dual-vector antiloop suppression: echoed token + literal marker
    for (idx, marker) in [echo_token, "origin_echo".to_string()]
        .into_iter()
        .enumerate()
    {
        let echo_res: ConnectorSyncResult = send_json(
            &app,
            Method::POST,
            &format!("/api/v1/connectors/{}/inbound", connector.id),
            Some(&tenant.token),
            Some(&ConnectorInboundSyncRequest {
                idempotency_key: format!("oem-echo-{idx}"),
                origin_echo: Some(marker),
                next_cursor_json: Some(json!({ "seq": 999 })),
                records_json: vec![json!({ "bom_id": "LOOP-RECORD" })],
            }),
            StatusCode::OK,
        )
        .await?;
        assert!(echo_res.antiloop_blocked);
        assert_eq!(echo_res.run.status, ConnectorSyncStatus::BlockedAntiloop);
        assert_eq!(echo_res.run.records_processed, 0);
        assert_eq!(
            echo_res.connector.cursor_json,
            json!({ "seq": 1 }),
            "antiloop blocked event must not corrupt connector cursor"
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
