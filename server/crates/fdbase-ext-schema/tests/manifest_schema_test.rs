use std::collections::HashMap;

use fdbase_ext_schema::{
    EventHooksSpec, MANIFEST_SCHEMA_VERSION_V2, MAX_CPU_MILLIS, MAX_IDLE_TIMEOUT_SEC,
    MAX_MEMORY_MIB, MAX_PIDS, MAX_PUBLIC_ROUTES, ManifestV2, NetworkPolicy, PermissionsSpec,
    PgIsolationMode, PluginCapabilitySlot, PluginDriver, PluginGrade, PluginWidgetDecl,
    PluginWidgetQuickActions, ResourceQuotaSpec, RuntimeSpec, RuntimeTier, ToolRiskLevel,
    TransportType, UiSlot, VaultSecretDecl, validate_egress_domain,
    validate_manifest_parent_hierarchy,
};
use serde_json::json;

fn valid_manifest() -> ManifestV2 {
    let mut name = HashMap::new();
    name.insert("en".to_string(), "Feishu Connector".to_string());
    ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: "com.fdbase.feishu-connector".to_string(),
        slug: "feishu-connector".to_string(),
        version: "1.2.3-rc.1+build.42".to_string(),
        name,
        description: None,
        license: "Apache-2.0".to_string(),
        runtime: RuntimeSpec {
            tier: RuntimeTier::Sidecar,
            transport: TransportType::ReverseWs,
            endpoint: Some("ws://127.0.0.1:9000".to_string()),
            healthcheck: Some("/healthz".to_string()),
            rpc_timeout_sec: Some(30),
        },
        permissions: PermissionsSpec {
            required_role: Some("admin".to_string()),
            scopes: vec!["kb.read".to_string()],
            egress_domains: vec!["open.feishu.cn".to_string(), "*.github.com".to_string()],
            ..Default::default()
        },
        vault_secrets: vec![VaultSecretDecl {
            key: "FEISHU_APP_SECRET".to_string(),
            label: "App Secret".to_string(),
            required: true,
            description: Some("Feishu bot secret".to_string()),
        }],
        events: Some(EventHooksSpec {
            subscribes: vec!["channel.inbound".to_string()],
            emits: vec!["channel.outbound".to_string()],
        }),
        public_routes: vec!["/webhooks/feishu".to_string()],
        resources: Some(ResourceQuotaSpec {
            cpu_millis: Some(1000),
            memory_mib: Some(512),
            max_pids: Some(64),
            idle_timeout_sec: Some(300),
        }),
        capabilities: vec!["channel".to_string(), "tools".to_string()],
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

#[test]
fn valid_manifest_and_camel_case_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
    valid_manifest().validate()?;

    let raw = json!({
        "schemaVersion": "fdbase.ext/v2",
        "id": "org.example.sync",
        "slug": "a",
        "version": "0.1.0",
        "name": { "en": "Sync" },
        "license": "MIT",
        "runtime": {
            "tier": "container",
            "transport": "streamable_http",
            "rpcTimeoutSec": 15
        },
        "permissions": {
            "requiredRole": "owner",
            "egressDomains": ["api.openai.com"]
        },
        "vaultSecrets": [
            { "key": "api.key-1", "label": "API Key", "required": true }
        ],
        "publicRoutes": ["/hook/v1"],
        "resources": {
            "cpuMillis": 2000,
            "memoryMib": 1024,
            "maxPids": 128,
            "idleTimeoutSec": 600
        }
    });
    let parsed: ManifestV2 = serde_json::from_value(raw)?;
    parsed.validate()?;
    assert_eq!(parsed.runtime.rpc_timeout_sec, Some(15));
    assert_eq!(parsed.permissions.egress_domains, vec!["api.openai.com"]);
    assert_eq!(parsed.effective_driver(), PluginDriver::Sidecar);
    assert_eq!(parsed.effective_grade(), PluginGrade::G1);
    assert_eq!(parsed.effective_network_policy(), NetworkPolicy::Allowlist);
    Ok(())
}

#[test]
fn all_nine_ui_slots_and_capability_slots_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
    assert_eq!(UiSlot::ALL.len(), 9);
    for slot in UiSlot::ALL {
        let encoded = serde_json::to_string(&slot)?;
        assert_eq!(encoded, format!("\"{}\"", slot.as_str()));
        let decoded: UiSlot = serde_json::from_str(&encoded)?;
        assert_eq!(decoded, slot);
    }

    assert_eq!(
        serde_json::to_string(&PluginCapabilitySlot::ConnectTransport)?,
        "\"connect_transport\""
    );
    assert_eq!(
        serde_json::from_str::<PluginGrade>("\"g2\"")?,
        PluginGrade::G2
    );
    assert_eq!(
        serde_json::to_string(&PgIsolationMode::AppSchema)?,
        "\"app_schema\""
    );
    assert_eq!(
        "read_only".parse::<ToolRiskLevel>()?,
        ToolRiskLevel::ReadOnly
    );

    let widget = PluginWidgetDecl {
        id: "summary".to_string(),
        title: HashMap::from([("en".to_string(), "Summary".to_string())]),
        description: None,
        render_mode: "declarative".to_string(),
        supported_sizes: vec!["1x1".to_string(), "2x1".to_string()],
        default_size: "1x1".to_string(),
        quick_actions: Some(PluginWidgetQuickActions {
            create_command: Some("create".to_string()),
            open_route: Some("kb".to_string()),
        }),
        config_schema: None,
        data_endpoint: Some("widget.resolve".to_string()),
    };
    let decoded: PluginWidgetDecl = serde_json::from_str(&serde_json::to_string(&widget)?)?;
    assert_eq!(decoded, widget);
    Ok(())
}

#[test]
fn rejects_all_bare_and_non_standard_ip_literals_in_egress_domains() {
    for bad in [
        "",
        "*",
        "*.*",
        "*.com",
        "https://open.feishu.cn",
        "open.feishu.cn/api",
        "open.feishu.cn ",
        "localhost",
        "svc.local",
        "db.internal",
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
        "home.arpa",
        "printer.home.arpa",
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.5",
        "192.168.1.10",
        "169.254.169.254",
        "1.1.1.1",
        "8.8.8.8",
        "0177.0.0.1",
        "0x7f.0.0.1",
        "127.1",
        "127.0.1",
        "169.254.43518",
        "127.0.0.0x1",
        "0x7f.0x0.0x0.0x1",
        "2130706433",
        "*.127.1",
        "*.0x7f.0.0.1",
        "::1",
        "[::1]",
        "fc00::1",
        "fe80::1",
        "64:ff9b::169.254.169.254",
        "::ffff:127.0.0.1",
    ] {
        assert!(
            validate_egress_domain(bad).is_err(),
            "expected egress domain '{bad}' to be rejected"
        );
    }

    for ok in ["open.feishu.cn", "*.github.com", "example.xn--fiqs8s"] {
        assert!(
            validate_egress_domain(ok).is_ok(),
            "expected egress domain '{ok}' to pass"
        );
    }
}

#[test]
fn effective_driver_grade_and_constitution_invariants() -> Result<(), Box<dyn std::error::Error>> {
    let mut mcp = valid_manifest();
    mcp.runtime.tier = RuntimeTier::Declarative;
    mcp.runtime.transport = TransportType::StreamableHttp;
    assert_eq!(mcp.effective_driver(), PluginDriver::Mcp);
    assert_eq!(mcp.effective_grade(), PluginGrade::G0);
    mcp.validate()?;

    let mut wasm = valid_manifest();
    wasm.runtime.tier = RuntimeTier::InProcess;
    wasm.runtime.transport = TransportType::None;
    assert_eq!(wasm.effective_driver(), PluginDriver::Wasm);
    assert_eq!(wasm.effective_grade(), PluginGrade::G1);
    wasm.validate()?;

    let mut builtin = valid_manifest();
    builtin.runtime.tier = RuntimeTier::InProcess;
    builtin.runtime.transport = TransportType::Builtin;
    assert_eq!(builtin.effective_driver(), PluginDriver::Builtin);
    assert_eq!(builtin.effective_grade(), PluginGrade::G1);
    builtin.validate()?;

    // ConnectTransport requires G3 + core.connect for third-party plugins.
    let mut ct = valid_manifest();
    ct.capability_slots = vec![PluginCapabilitySlot::ConnectTransport];
    ct.grade = Some(PluginGrade::G1);
    assert!(ct.validate().is_err());

    ct.grade = Some(PluginGrade::G3);
    ct.parent_plugin = Some("core.connect".to_string());
    ct.validate()?;

    // G3 without admin/owner rejected.
    ct.permissions.required_role = Some("member".to_string());
    assert!(ct.validate().is_err());

    // Parent hierarchy rejects grandchildren and cycles.
    let mut parent = valid_manifest();
    parent.id = "ext.suite".to_string();
    let mut child = valid_manifest();
    child.id = "ext.suite-child".to_string();
    child.parent_plugin = Some("ext.suite".to_string());
    let mut grandchild = valid_manifest();
    grandchild.id = "ext.suite-grandchild".to_string();
    grandchild.parent_plugin = Some("ext.suite-child".to_string());

    validate_manifest_parent_hierarchy(&[&parent, &child])?;
    assert!(validate_manifest_parent_hierarchy(&[&parent, &child, &grandchild]).is_err());

    // Resource quotas and public route bounds.
    let mut over = valid_manifest();
    over.public_routes = (0..=MAX_PUBLIC_ROUTES).map(|i| format!("/r/{i}")).collect();
    assert!(over.validate().is_err());

    let mut bad_res = valid_manifest();
    bad_res.resources = Some(ResourceQuotaSpec {
        cpu_millis: Some(MAX_CPU_MILLIS + 1),
        ..Default::default()
    });
    assert!(bad_res.validate().is_err());
    bad_res.resources = Some(ResourceQuotaSpec {
        memory_mib: Some(MAX_MEMORY_MIB + 1),
        ..Default::default()
    });
    assert!(bad_res.validate().is_err());
    bad_res.resources = Some(ResourceQuotaSpec {
        max_pids: Some(MAX_PIDS + 1),
        ..Default::default()
    });
    assert!(bad_res.validate().is_err());
    bad_res.resources = Some(ResourceQuotaSpec {
        idle_timeout_sec: Some(MAX_IDLE_TIMEOUT_SEC + 1),
        ..Default::default()
    });
    assert!(bad_res.validate().is_err());

    Ok(())
}
