use std::collections::HashMap;

use fdbase_proto::AppError;
use fdbase_proto::dto::connect::{AdvertisedRouteView, ConnectRouteKind};

use crate::connect_driver::validate_advertised_routes;
use crate::manifest::{
    MANIFEST_SCHEMA_VERSION_V2, ManifestV2, NetworkPolicy, PermissionsSpec, PluginCapabilitySlot,
    PluginDriver, PluginGrade, RuntimeSpec, RuntimeTier, TransportType,
};

fn route(driver_id: &str, kind: ConnectRouteKind, url: &str) -> AdvertisedRouteView {
    AdvertisedRouteView {
        driver_id: driver_id.to_string(),
        kind,
        url: url.to_string(),
        priority: 30,
        direct: matches!(
            kind,
            ConnectRouteKind::Tailscale | ConnectRouteKind::Lan | ConnectRouteKind::DirectWss
        ),
    }
}

fn third_party_connect_manifest(grade: Option<PluginGrade>, role: Option<&str>) -> ManifestV2 {
    let mut name = HashMap::new();
    name.insert("en".to_string(), "Cloudflared Tunnel".to_string());
    ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: "ext.connect.cloudflared".to_string(),
        slug: "cloudflared-connect".to_string(),
        version: "1.0.0".to_string(),
        name,
        description: None,
        license: "Apache-2.0".to_string(),
        runtime: RuntimeSpec {
            tier: RuntimeTier::Sidecar,
            transport: TransportType::UnixSocket,
            endpoint: None,
            healthcheck: None,
            rpc_timeout_sec: None,
        },
        permissions: PermissionsSpec {
            required_role: role.map(str::to_string),
            egress_domains: vec!["*.trycloudflare.com".to_string()],
            network: Some(NetworkPolicy::Allowlist),
            ..Default::default()
        },
        vault_secrets: Vec::new(),
        events: None,
        public_routes: Vec::new(),
        resources: None,
        capabilities: vec!["connect_transport".to_string()],
        tools: Vec::new(),
        grade,
        driver: Some(PluginDriver::Sidecar),
        capability_slots: vec![PluginCapabilitySlot::ConnectTransport],
        ui_slots: Vec::new(),
        widgets: Vec::new(),
        depends_on: Vec::new(),
        parent_plugin: Some("core.connect".to_string()),
    }
}

#[test]
fn third_party_connect_transport_manifest_locked_to_grade_g3_and_core_connect_parent() {
    let valid = third_party_connect_manifest(Some(PluginGrade::G3), Some("admin"));
    assert!(valid.validate().is_ok());

    for bad_grade in [
        None,
        Some(PluginGrade::G0),
        Some(PluginGrade::G1),
        Some(PluginGrade::G2),
    ] {
        let bad = third_party_connect_manifest(bad_grade, Some("admin"));
        assert!(bad.validate().is_err());
    }

    let mut wrong_parent = third_party_connect_manifest(Some(PluginGrade::G3), Some("admin"));
    wrong_parent.parent_plugin = Some("core.workspace".to_string());
    assert!(wrong_parent.validate().is_err());

    let mut missing_parent = third_party_connect_manifest(Some(PluginGrade::G3), Some("admin"));
    missing_parent.parent_plugin = None;
    assert!(missing_parent.validate().is_err());
}

#[test]
fn third_party_advertise_routes_blocks_ssrf_loopback_imds_rfc1918_and_non_allowlisted() {
    let allowlist = vec![
        "*.trycloudflare.com".to_string(),
        "tunnel.example.com".to_string(),
    ];

    let ok_routes = vec![
        route(
            "ext.connect.cloudflared",
            ConnectRouteKind::DirectWss,
            "wss://abc123.trycloudflare.com/e2ee",
        ),
        route(
            "ext.connect.cloudflared",
            ConnectRouteKind::Relay,
            "wss://tunnel.example.com/relay",
        ),
    ];
    assert!(
        validate_advertised_routes("ext.connect.cloudflared", false, &allowlist, &ok_routes)
            .is_ok()
    );

    let malicious_urls = [
        "wss://127.0.0.1:8080/e2ee",
        "wss://169.254.169.254/latest/meta-data",
        "wss://100.100.100.200/latest/meta-data",
        "wss://10.0.0.1:8080/e2ee",
        "wss://172.16.0.5:8080/e2ee",
        "wss://192.168.1.10:8080/e2ee",
        "wss://100.64.0.10:8080/e2ee",
        "wss://[::1]:8080/e2ee",
        "wss://[fc00::1]:8080/e2ee",
        "wss://[fe80::1]:8080/e2ee",
        "wss://[::ffff:127.0.0.1]:8080/e2ee",
        "wss://[64:ff9b::169.254.169.254]/e2ee",
        "wss://localhost:8080/e2ee",
        "wss://metadata.google.internal/computeMetadata",
        "wss://myhost.tail1234.ts.net/e2ee",
        "ws://abc123.trycloudflare.com/e2ee",
        "https://abc123.trycloudflare.com/e2ee",
        "wss://evil.attacker.com/e2ee",
    ];
    for url in malicious_urls {
        let res = validate_advertised_routes(
            "ext.connect.cloudflared",
            false,
            &allowlist,
            &[route(
                "ext.connect.cloudflared",
                ConnectRouteKind::DirectWss,
                url,
            )],
        );
        assert!(
            matches!(res, Err(AppError::Forbidden(_))),
            "expected SSRF '{url}' blocked, got {res:?}"
        );
    }

    let spoofed_lan = validate_advertised_routes(
        "ext.connect.cloudflared",
        false,
        &allowlist,
        &[route(
            "ext.connect.cloudflared",
            ConnectRouteKind::Lan,
            "wss://tunnel.example.com/e2ee",
        )],
    );
    assert!(matches!(spoofed_lan, Err(AppError::Forbidden(_))));
}

#[test]
fn builtin_drivers_allow_lan_and_tailscale_but_still_block_imds() {
    assert!(
        validate_advertised_routes(
            "connect.lan",
            true,
            &[],
            &[route(
                "connect.lan",
                ConnectRouteKind::Lan,
                "ws://192.168.1.42:8080"
            )],
        )
        .is_ok()
    );

    let imds_blocked = validate_advertised_routes(
        "connect.lan",
        true,
        &[],
        &[route(
            "connect.lan",
            ConnectRouteKind::Lan,
            "ws://169.254.169.254:8080",
        )],
    );
    assert!(matches!(imds_blocked, Err(AppError::Forbidden(_))));
}
