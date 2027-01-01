//! PostgreSQL 17 integration & security red-team E2E test suite for declarative fitout & L5
//! tenant overlay preservation (`e2e_v0_6_orch_fitout`).

mod common;

use std::collections::BTreeMap;

use axum::http::{Method, StatusCode};
use fdbase_proto::{
    ApplyOverlayPatchRequest, FitoutAssetKind, FitoutInstallStatus, FitoutInstallSummary,
    FitoutManifestSpec, ImportFitoutRequest, OverlayLayerKind, OverlayRevisionSummary,
    OverlayUpgradeResult,
};
use serde_json::json;

use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};

#[tokio::test]
async fn e2e_v0_6_fitout_v1_0_l5_tenant_upgrade_v1_1_preserves_l5()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((_state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let tenant = seed_isolated_org_and_login(&app, &db, "fitout-l5").await?;

    // 1. Import fitout v1.0 with valid OKLCH token and baseline config
    let mut theme_tokens = BTreeMap::new();
    theme_tokens.insert(
        "--brand-accent".to_string(),
        "oklch(0.62 0.16 255)".to_string(),
    );

    let imported: FitoutInstallSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/fitout/import",
        Some(&tenant.token),
        Some(&ImportFitoutRequest {
            space_id: tenant.space_id,
            manifest: FitoutManifestSpec {
                pack_id: "vendor.sales.fitout".to_string(),
                name: "Sales Ops Fitout".to_string(),
                version: "1.0.0".to_string(),
                asset_kind: FitoutAssetKind::Fitout,
                requires_plugins: vec![],
                theme_tokens,
                config_json: json!({
                    "tables": {
                        "deals": {
                            "stage": "string"
                        }
                    },
                    "prompts": {
                        "sales_coach": "Vendor v1.0 prompt"
                    },
                    "workflows": {
                        "lead_intake": {
                            "enabled": true
                        }
                    }
                }),
            },
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(imported.version, "1.0.0");
    assert_eq!(imported.status, FitoutInstallStatus::Installed);
    assert_eq!(
        imported.effective_json["prompts"]["sales_coach"],
        json!("Vendor v1.0 prompt")
    );

    // 2. Tenant applies L5 customization
    let l5_result: OverlayUpgradeResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/fitout/installs/{}/overlay", imported.id),
        Some(&tenant.token),
        Some(&ApplyOverlayPatchRequest {
            layer: OverlayLayerKind::L5Tenant,
            version_tag: "tenant-1".to_string(),
            patch_json: json!({
                "prompts": {
                    "sales_coach": "Tenant Custom L5 Prompt"
                },
                "tables": {
                    "deals": {
                        "tenant_custom_field": "vip_tier"
                    }
                }
            }),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(
        l5_result.install.effective_json["prompts"]["sales_coach"],
        json!("Tenant Custom L5 Prompt")
    );
    assert_eq!(
        l5_result.install.effective_json["tables"]["deals"]["tenant_custom_field"],
        json!("vip_tier")
    );

    // 3. Vendor upgrades to v1.1.0 adding new fields and attempting to overwrite prompts.sales_coach
    let upgrade: OverlayUpgradeResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/fitout/installs/{}/overlay", imported.id),
        Some(&tenant.token),
        Some(&ApplyOverlayPatchRequest {
            layer: OverlayLayerKind::L4Vendor,
            version_tag: "1.1.0".to_string(),
            patch_json: json!({
                "tables": {
                    "shipments": {
                        "tracking_no": "string"
                    }
                },
                "rules": {
                    "compliance_v2": true
                },
                "prompts": {
                    "sales_coach": "Vendor v1.1 prompt"
                }
            }),
        }),
        StatusCode::OK,
    )
    .await?;

    assert_eq!(upgrade.version_before, "1.0.0");
    assert_eq!(upgrade.version_after, "1.1.0");
    assert_eq!(upgrade.install.status, FitoutInstallStatus::Upgraded);
    assert_eq!(
        upgrade.install.effective_json["tables"]["shipments"]["tracking_no"],
        json!("string")
    );
    assert_eq!(
        upgrade.install.effective_json["rules"]["compliance_v2"],
        json!(true)
    );
    // L5 tenant customizations MUST be 100% preserved
    assert_eq!(
        upgrade.install.effective_json["prompts"]["sales_coach"],
        json!("Tenant Custom L5 Prompt")
    );
    assert_eq!(
        upgrade.install.effective_json["tables"]["deals"]["tenant_custom_field"],
        json!("vip_tier")
    );

    // 4. Verify all 3 revisions are recorded
    let revisions: Vec<OverlayRevisionSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/fitout/installs/{}/revisions", imported.id),
        Some(&tenant.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(revisions.len(), 3);

    // 5. Negative security check: CSS injection in theme_tokens -> 400 Bad Request
    let mut bad_tokens = BTreeMap::new();
    bad_tokens.insert(
        "--brand-accent".to_string(),
        "url(javascript:alert(1))".to_string(),
    );
    let (css_status, css_body) = send_status(
        &app,
        Method::POST,
        "/api/v1/fitout/import",
        Some(&tenant.token),
        Some(&ImportFitoutRequest {
            space_id: tenant.space_id,
            manifest: FitoutManifestSpec {
                pack_id: "vendor.malicious.theme".to_string(),
                name: "Malicious Theme".to_string(),
                version: "1.0.0".to_string(),
                asset_kind: FitoutAssetKind::Theme,
                requires_plugins: vec![],
                theme_tokens: bad_tokens,
                config_json: json!({}),
            },
        }),
    )
    .await?;
    assert_eq!(
        css_status,
        StatusCode::BAD_REQUEST,
        "expected 400 for CSS injection, body={}",
        String::from_utf8_lossy(&css_body)
    );

    // 6. Negative security check: leaked sk-secret-token in overlay patch_json -> 400 Bad Request
    let (secret_status, secret_body) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/fitout/installs/{}/overlay", imported.id),
        Some(&tenant.token),
        Some(&ApplyOverlayPatchRequest {
            layer: OverlayLayerKind::L5Tenant,
            version_tag: "tenant-leak".to_string(),
            patch_json: json!({
                "credentials": {
                    "api_key": "sk-secret-token-1234567890abcdef"
                }
            }),
        }),
    )
    .await?;
    assert_eq!(
        secret_status,
        StatusCode::BAD_REQUEST,
        "expected 400 for leaked secret token, body={}",
        String::from_utf8_lossy(&secret_body)
    );

    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
