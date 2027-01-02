use std::collections::HashMap;
use std::sync::Arc;

use fdbase_proto::{ToolDescriptor, ToolRiskLevel};
use tokio::sync::mpsc;

use super::*;
use crate::manifest::{
    MANIFEST_SCHEMA_VERSION_V2, PermissionsSpec, RuntimeSpec, RuntimeTier, TransportType,
};
use crate::tools::ToolRegistry;

fn sample_manifest(slug: &str) -> ManifestV2 {
    ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: format!("ext.{slug}"),
        slug: slug.to_string(),
        version: "1.0.0".to_string(),
        name: HashMap::from([("en".to_string(), slug.to_string())]),
        description: None,
        license: "Apache-2.0".to_string(),
        runtime: RuntimeSpec {
            tier: RuntimeTier::Sidecar,
            transport: TransportType::ReverseWs,
            endpoint: None,
            healthcheck: None,
            rpc_timeout_sec: Some(15),
        },
        permissions: PermissionsSpec {
            egress_domains: vec!["open.feishu.cn".to_string()],
            ..Default::default()
        },
        vault_secrets: Vec::new(),
        events: None,
        public_routes: Vec::new(),
        resources: None,
        capabilities: vec!["tools".to_string()],
        tools: Vec::new(),
        grade: None,
        driver: None,
        capability_slots: Vec::new(),
        ui_slots: Vec::new(),
        widgets: Vec::new(),
        depends_on: Vec::new(),
        parent_plugin: None,
    }
}

#[tokio::test]
async fn wire_hub_handles_dev_reload_and_refreshes_manifest_and_tools()
-> Result<(), Box<dyn std::error::Error>> {
    let tools = Arc::new(ToolRegistry::new());
    let hub = Arc::new(WireHub::new(Arc::clone(&tools)));
    let (out_tx, mut out_rx) = mpsc::channel::<WireFrame>(16);
    let mut session_id = None;

    let m1 = sample_manifest("reload-demo");
    let reg = WireFrame::request(
        "reg-1",
        "plugin.register",
        json!({ "plugin_id": "reload-demo", "version": "1.0.0", "manifest": m1 }),
    );
    let ack = hub
        .handle_incoming_frame(&mut session_id, &out_tx, reg)
        .await
        .ok_or("expected register ack")?;
    assert!(ack.error.is_none());

    let mut m2 = sample_manifest("reload-demo");
    m2.version = "1.1.0".to_string();
    m2.permissions
        .egress_domains
        .push("api.github.com".to_string());
    m2.tools = vec![ToolDescriptor {
        name: "reload_demo_v2".to_string(),
        module_id: "reload-demo".to_string(),
        description: "v2 tool".to_string(),
        risk_level: ToolRiskLevel::ReadOnly,
        parameters_schema: json!({"type": "object"}),
    }];

    let reload_frame = WireFrame::request(
        "dev-reload-2",
        "plugin.dev_reload",
        json!({
            "plugin_id": "reload-demo",
            "version": "1.1.0",
            "revision": 2,
            "manifest": m2,
        }),
    );
    let reload_ack = hub
        .handle_incoming_frame(&mut session_id, &out_tx, reload_frame)
        .await
        .ok_or("expected dev_reload ack")?;
    assert!(reload_ack.error.is_none());
    let res = reload_ack.result.ok_or("missing reload result")?;
    assert_eq!(res["accepted"], json!(true));
    assert_eq!(res["permissions_reprompt_required"], json!(true));
    assert!(tools.get("reload_demo_v2").is_some());

    let hub_clone = Arc::clone(&hub);
    let resp_tx = out_tx.clone();
    let responder = tokio::spawn(async move {
        if let Some(req) = out_rx.recv().await {
            assert_eq!(req.method.as_deref(), Some("plugin.dev_reload"));
            let resp = WireFrame::ok_result(req.id, json!({ "accepted": true }));
            let mut sid = Some("reload-demo".to_string());
            let _ = hub_clone
                .handle_incoming_frame(&mut sid, &resp_tx, resp)
                .await;
        }
    });
    let notify_res = hub.notify_dev_reload("reload-demo", None).await?;
    assert_eq!(notify_res["accepted"], json!(true));
    responder.await?;

    // Colliding/duplicate tool in reload manifest must fail BEFORE unregistering existing tools.
    let mut dup_m = m2.clone();
    dup_m.tools.push(dup_m.tools[0].clone());
    let dup_frame = WireFrame::request(
        "dev-reload-dup",
        "plugin.dev_reload",
        json!({ "plugin_id": "reload-demo", "version": "1.1.1", "revision": 3, "manifest": dup_m }),
    );
    let dup_ack = hub
        .handle_incoming_frame(&mut session_id, &out_tx, dup_frame)
        .await
        .ok_or("expected dup ack")?;
    assert!(dup_ack.error.is_some());
    assert!(tools.get("reload_demo_v2").is_some());

    // Explicit manifest reload with empty tools removes stale tools cleanly.
    let mut empty_m = m2;
    empty_m.tools.clear();
    let empty_frame = WireFrame::request(
        "dev-reload-empty",
        "plugin.dev_reload",
        json!({ "plugin_id": "reload-demo", "version": "1.2.0", "revision": 4, "manifest": empty_m }),
    );
    let empty_ack = hub
        .handle_incoming_frame(&mut session_id, &out_tx, empty_frame)
        .await
        .ok_or("expected empty ack")?;
    assert!(empty_ack.error.is_none());
    assert!(tools.get("reload_demo_v2").is_none());
    Ok(())
}
