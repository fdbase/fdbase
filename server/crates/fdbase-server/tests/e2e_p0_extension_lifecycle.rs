//! End-to-end PG17 integration test for ADR-0013 P0-2 Server Lifecycle Integration:
//!   install (.fdbpkg w/ Ed25519 + TUF-Lite signed registry snapshot) -> catalog merge ->
//!   connect Wire v2 -> invoke HTTP & list tools -> dev_reload -> disable via PATCH /api/v1/plugins/{id}
//!   -> verify HTTP & tools blocked -> parent_plugin cascade -> re-enable -> uninstall.

mod common;

use std::collections::HashMap;
use std::time::Duration;

use axum::http::{Method, StatusCode};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use chrono::Utc;
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_status,
};
use ed25519_dalek::{Signer, SigningKey};
use fdbase_ext::{
    FDBPKG_MANIFEST_FILENAME, FdbpkgLimits, MANIFEST_SCHEMA_VERSION_V2, ManifestV2,
    PermissionsSpec, PluginCapabilitySlot, PluginDriver, PluginGrade,
    REGISTRY_INDEX_SCHEMA_VERSION_V1, RegistryIndexSnapshot, RegistryPackageEntry, RuntimeSpec,
    RuntimeTier, TransportType, UiSlot, WireFrame, WireHttpInvokeParams, WireHttpInvokeResult,
    build_test_fdbpkg_tar_gz, encode_ed25519_spki_pem, validate_fdbpkg_bytes,
};
use fdbase_proto::dto::ext_catalog::UnifiedExtensionCatalogResponse;
use fdbase_proto::dto::plugins::PluginSummary;
use fdbase_proto::{ToolDescriptor, ToolRiskLevel};
use fdbase_server::build_router;
use fdbase_server::extension_installer::{
    InstallExtensionRequest, InstallExtensionResponse, UninstallExtensionResponse,
};
use fdbase_server::routes::ext_catalog::ReloadExtensionsResponse;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use uuid::Uuid;

fn build_demo_manifest(id: &str, slug: &str, version: &str, parent: Option<&str>) -> ManifestV2 {
    let mut name = HashMap::new();
    name.insert("en".to_string(), format!("Demo {slug}"));
    ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: id.to_string(),
        slug: slug.to_string(),
        version: version.to_string(),
        name,
        description: Some(HashMap::from([(
            "en".to_string(),
            "P0-2 lifecycle verification plugin".to_string(),
        )])),
        license: "Apache-2.0".to_string(),
        runtime: RuntimeSpec {
            tier: RuntimeTier::Sidecar,
            transport: TransportType::ReverseWs,
            endpoint: None,
            healthcheck: Some("/healthz".to_string()),
            rpc_timeout_sec: Some(15),
        },
        permissions: PermissionsSpec {
            egress_domains: vec!["api.example.com".to_string()],
            ..Default::default()
        },
        vault_secrets: Vec::new(),
        events: None,
        public_routes: vec!["/ping".to_string()],
        resources: None,
        capabilities: vec!["tools".to_string(), "http".to_string()],
        tools: vec![ToolDescriptor {
            name: format!("{slug}_echo"),
            module_id: format!("wire:{id}"),
            description: "Echo tool".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({"type": "object"}),
        }],
        grade: Some(PluginGrade::G1),
        driver: Some(PluginDriver::Sidecar),
        capability_slots: vec![PluginCapabilitySlot::Tools, PluginCapabilitySlot::Ui],
        ui_slots: vec![UiSlot::Inspector, UiSlot::HomeWidget],
        widgets: Vec::new(),
        depends_on: Vec::new(),
        parent_plugin: parent.map(str::to_string),
    }
}

#[tokio::test]
async fn p0_2_full_extension_lifecycle_install_toggle_invoke_reload_uninstall()
-> Result<(), Box<dyn std::error::Error>> {
    let _pg_guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        eprintln!("SKIP p0_2_full_extension_lifecycle: DATABASE_URL not set");
        return Ok(());
    };

    let tenant = seed_isolated_org_and_login(&app, &db, "p02ext").await?;
    let token = tenant.token.clone();
    let suffix = &Uuid::new_v4().simple().to_string()[..8];
    let ext_id = format!("ext.p02-{suffix}");
    let ext_slug = format!("p02-{suffix}");

    // 1. Build a signed .fdbpkg and a TUF-Lite signed registry snapshot.
    let manifest_v1 = build_demo_manifest(&ext_id, &ext_slug, "1.0.0", Some("core.workspace"));
    let manifest_bytes = serde_json::to_vec(&manifest_v1)?;
    let archive_bytes = build_test_fdbpkg_tar_gz(&[
        (FDBPKG_MANIFEST_FILENAME, &manifest_bytes),
        ("ui/index.html", b"<h1>hello</h1>"),
    ])?;

    let signing_key = SigningKey::from_bytes(&[7u8; 32]);
    let pub_pem = encode_ed25519_spki_pem(&signing_key.verifying_key().to_bytes());
    let pkg_sha = validate_fdbpkg_bytes(&archive_bytes, &FdbpkgLimits::default())?.archive_sha256;
    let pkg_sig_b64 = BASE64_STANDARD.encode(signing_key.sign(&archive_bytes).to_bytes());

    let snapshot = RegistryIndexSnapshot {
        schema_version: REGISTRY_INDEX_SCHEMA_VERSION_V1.to_string(),
        seq: 1,
        published_at: Utc::now(),
        expires_at: Utc::now() + chrono::Duration::hours(24),
        key_id: "key-v1".to_string(),
        revoked_key_ids: Vec::new(),
        entries: vec![RegistryPackageEntry {
            id: ext_id.clone(),
            slug: ext_slug.clone(),
            version: "1.0.0".to_string(),
            tier: "sidecar".to_string(),
            download_url: "https://registry.example.com/pkg.fdbpkg".to_string(),
            sha256: pkg_sha.clone(),
            signature_b64: pkg_sig_b64,
            size_bytes: archive_bytes.len() as u64,
            key_id: Some("key-v1".to_string()),
        }],
    };
    let snap_raw = serde_json::to_vec(&snapshot)?;
    let snap_sig_b64 = BASE64_STANDARD.encode(signing_key.sign(&snap_raw).to_bytes());

    // 2. Reject tampered checksum before install.
    let bad_req = InstallExtensionRequest {
        package_base64: Some(BASE64_STANDARD.encode(&archive_bytes)),
        expected_sha256: Some("0".repeat(64)),
        ..Default::default()
    };
    let (bad_status, _) = send_status(
        &app,
        Method::POST,
        "/api/v1/extensions/install",
        Some(&token),
        Some(&bad_req),
    )
    .await?;
    assert_eq!(bad_status, StatusCode::FORBIDDEN);

    // 3. Install via verified TUF-Lite snapshot + signed .fdbpkg.
    let install_req = InstallExtensionRequest {
        package_base64: Some(BASE64_STANDARD.encode(&archive_bytes)),
        registry_snapshot_base64: Some(BASE64_STANDARD.encode(&snap_raw)),
        registry_snapshot_sig_b64: Some(snap_sig_b64),
        registry_public_keys: HashMap::from([("key-v1".to_string(), pub_pem)]),
        package_id: Some(ext_id.clone()),
        ..Default::default()
    };
    let installed: InstallExtensionResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/extensions/install",
        Some(&token),
        Some(&install_req),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(installed.extension.id, ext_id);
    assert_eq!(installed.extension.source_kind, "registry");
    assert_eq!(
        installed.extension.package_sha256.as_deref(),
        Some(pkg_sha.as_str())
    );
    assert!(
        installed
            .extracted_files
            .iter()
            .any(|f| f == FDBPKG_MANIFEST_FILENAME)
    );

    // 4. Verify installed extension appears in unified catalog as enabled/available.
    let catalog: UnifiedExtensionCatalogResponse = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/extensions/catalog",
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    let entry = catalog
        .items
        .iter()
        .find(|e| e.id == ext_id)
        .ok_or("installed extension missing from catalog")?;
    assert!(entry.enabled);
    assert_eq!(entry.status, "available");

    // 5. Connect a live Wire v2 WebSocket session for the installed extension.
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let live_router = build_router(state.clone());
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, live_router).await;
    });

    let ws_url = format!("ws://{addr}/api/v1/ext/wire/ws?plugin_id={ext_id}");
    let mut ws_req = ws_url.into_client_request()?;
    ws_req.headers_mut().insert(
        "authorization",
        HeaderValue::from_str(&format!("Bearer {token}"))?,
    );
    let (ws_stream, _) = tokio_tungstenite::connect_async(ws_req).await?;
    let (mut ws_tx, mut ws_rx) = ws_stream.split();

    let reg = WireFrame::request(
        "reg-1",
        "plugin.register",
        json!({
            "plugin_id": ext_id,
            "version": "1.0.0",
            "manifest": manifest_v1,
        }),
    );
    ws_tx
        .send(WsMessage::Text(serde_json::to_string(&reg)?.into()))
        .await?;
    let reg_ack_msg = tokio::time::timeout(Duration::from_secs(5), ws_rx.next())
        .await?
        .ok_or("ws closed")??;
    let reg_ack: WireFrame = serde_json::from_str(&reg_ack_msg.into_text()?)?;
    assert!(reg_ack.error.is_none());

    let sidecar_task = tokio::spawn(async move {
        while let Some(Ok(WsMessage::Text(txt))) = ws_rx.next().await {
            let Ok(frame) = serde_json::from_str::<WireFrame>(txt.as_str()) else {
                continue;
            };
            let reply = match frame.method.as_deref() {
                Some("http.invoke") => WireFrame::ok_result(
                    frame.id,
                    json!(WireHttpInvokeResult {
                        status: 200,
                        headers: HashMap::new(),
                        body: "pong".to_string(),
                    }),
                ),
                Some("plugin.dev_reload") => WireFrame::ok_result(
                    frame.id,
                    json!({ "accepted": true, "revision": 2, "permissions_reprompt_required": false }),
                ),
                _ => continue,
            };
            if let Ok(encoded) = serde_json::to_string(&reply) {
                let _ = ws_tx.send(WsMessage::Text(encoded.into())).await;
            }
        }
    });

    // 6. Enabled extension: HTTP invoke works and tool is visible in GET /api/v1/tools.
    let ping_req = WireHttpInvokeParams {
        method: "GET".to_string(),
        path: "/ping".to_string(),
        query: HashMap::new(),
        headers: HashMap::new(),
        body: None,
    };
    let http_res: WireHttpInvokeResult = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/ext/plugins/{ext_id}/http"),
        Some(&token),
        Some(&ping_req),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(http_res.body, "pong");

    let tools: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/tools",
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(tools.iter().any(|t| t.name == format!("{ext_slug}_echo")));

    // 7. Real reload: update extracted fdbase-extension.json to v1.1.0 and call POST /api/v1/extensions/reload.
    let manifest_v2 = build_demo_manifest(&ext_id, &ext_slug, "1.1.0", Some("core.workspace"));
    if let Some(ref install_dir) = installed.extension.install_path {
        std::fs::write(
            std::path::Path::new(install_dir).join(FDBPKG_MANIFEST_FILENAME),
            serde_json::to_vec(&manifest_v2)?,
        )?;
    }
    let reload_res: ReloadExtensionsResponse = send_json(
        &app,
        Method::POST,
        "/api/v1/extensions/reload",
        Some(&token),
        Some(&json!({ "dev_only": true })),
        StatusCode::OK,
    )
    .await?;
    assert!(reload_res.reloaded >= 1);
    assert!(reload_res.active_plugins.iter().any(|id| id == &ext_id));

    // 8. Disable ext.* via PATCH /api/v1/plugins/{id} -> HTTP invoke returns 404 & tool hidden.
    let summary: PluginSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/plugins/{ext_id}"),
        Some(&token),
        Some(&json!({ "enabled": false })),
        StatusCode::OK,
    )
    .await?;
    assert!(!summary.effective_enabled);
    assert_eq!(summary.parent_id.as_deref(), Some("core.workspace"));

    let (blocked_http, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/ext/plugins/{ext_id}/http"),
        Some(&token),
        Some(&ping_req),
    )
    .await?;
    assert_eq!(blocked_http, StatusCode::NOT_FOUND);

    let tools_after_disable: Vec<ToolDescriptor> = send_json::<(), _>(
        &app,
        Method::GET,
        "/api/v1/tools",
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        !tools_after_disable
            .iter()
            .any(|t| t.name == format!("{ext_slug}_echo"))
    );

    // 9. Re-enable ext.*, then disable parent core.workspace -> verify parent cascade blocks ext.*.
    let re_en_summary: PluginSummary = send_json(
        &app,
        Method::PATCH,
        &format!("/api/v1/plugins/{ext_id}"),
        Some(&token),
        Some(&json!({ "enabled": true })),
        StatusCode::OK,
    )
    .await?;
    assert!(re_en_summary.effective_enabled);

    let _: Value = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins/core.workspace",
        Some(&token),
        Some(&json!({ "enabled": false })),
        StatusCode::OK,
    )
    .await?;

    let (cascaded_http, _) = send_status(
        &app,
        Method::POST,
        &format!("/api/v1/ext/plugins/{ext_id}/http"),
        Some(&token),
        Some(&ping_req),
    )
    .await?;
    assert_eq!(cascaded_http, StatusCode::NOT_FOUND);

    // 10. Uninstall via DELETE /api/v1/extensions/{id} -> cleans DB, disconnects Wire, removes files.
    let un_res: UninstallExtensionResponse = send_json::<(), _>(
        &app,
        Method::DELETE,
        &format!("/api/v1/extensions/{ext_id}"),
        Some(&token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(un_res.uninstalled);
    assert!(un_res.disconnected_wire);
    assert!(un_res.removed_files);

    sidecar_task.abort();
    server_handle.abort();
    cleanup_tenant(&db, &tenant, &tmp_dir).await;
    Ok(())
}
