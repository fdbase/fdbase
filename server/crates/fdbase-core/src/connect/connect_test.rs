use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::path::PathBuf;

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::connect::{
    CONNECT_DRIVER_CLOUD, CONNECT_DRIVER_LAN, CONNECT_DRIVER_SELF_RELAY, CONNECT_DRIVER_TAILSCALE,
    CORE_CONNECT_PLUGIN_ID, ConnectDriverRuntimeState, DeviceScope, UpdateConnectDriverRequest,
    default_scopes_for_platform,
};
use fdbase_proto::{AppError, OrgId, Principal, Role, SessionId, UserId};
use serde_json::json;
use uuid::Uuid;

use crate::connect::{
    ConnectService, DriverStateMap, HostIdentity, LocalInterface, build_pair_uri, detect_tailscale,
    discover_lan_addresses, evaluate_connect_status, is_container_or_vm_bridge, parse_interfaces,
    reconcile_identity_binding, validate_driver_config, x25519_public_from_secret,
};

fn iface(name: &str, ipv4: Vec<Ipv4Addr>, _is_loopback: bool) -> LocalInterface {
    LocalInterface {
        name: name.into(),
        ipv4,
        is_up: true,
    }
}

#[test]
fn x25519_matches_rfc7748_section_6_1_vectors() -> Result<(), Box<dyn std::error::Error>> {
    let alice_priv: [u8; 32] =
        hex::decode("77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a")?
            .try_into()
            .map_err(|_| "bad len")?;
    assert_eq!(
        hex::encode(x25519_public_from_secret(&alice_priv)),
        "8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a"
    );

    let bob_priv: [u8; 32] =
        hex::decode("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb")?
            .try_into()
            .map_err(|_| "bad len")?;
    assert_eq!(
        hex::encode(x25519_public_from_secret(&bob_priv)),
        "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f"
    );
    Ok(())
}

#[test]
fn identity_json_atomic_0600_and_separate_ed25519_x25519_keys()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = std::env::temp_dir().join(format!("fdbase-id-test-{}", Uuid::new_v4()));
    let id1 = HostIdentity::load_or_create(&dir)?;
    let id2 = HostIdentity::load_or_create(&dir)?;
    assert_eq!(id1.host_id, id2.host_id);
    assert_eq!(id1.sign_public_b64, id2.sign_public_b64);
    assert_eq!(id1.kx_public_b64, id2.kx_public_b64);
    assert_ne!(id1.sign_public_b64, id1.kx_public_b64);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir.join("identity.json"))?
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn lan_discovery_filters_container_vm_bridges_and_excludes_tailscale_from_mdns() {
    let ifaces = vec![
        iface("lo0", vec![Ipv4Addr::new(127, 0, 0, 1)], true),
        iface("docker0", vec![Ipv4Addr::new(172, 17, 0, 1)], false),
        iface("br-8a3f9c01", vec![Ipv4Addr::new(172, 18, 0, 1)], false),
        iface("cni0", vec![Ipv4Addr::new(10, 244, 0, 1)], false),
        iface("podman0", vec![Ipv4Addr::new(10, 88, 0, 1)], false),
        iface("virbr0", vec![Ipv4Addr::new(192, 168, 122, 1)], false),
        iface("vmnet8", vec![Ipv4Addr::new(192, 168, 64, 1)], false),
        iface("utun4", vec![Ipv4Addr::new(100, 101, 22, 33)], false),
        iface(
            "en0",
            vec![
                Ipv4Addr::new(192, 168, 1, 55),
                Ipv4Addr::new(100, 80, 1, 2),
                Ipv4Addr::new(169, 254, 10, 5),
            ],
            false,
        ),
    ];

    for bad in [
        "docker0",
        "br-1234",
        "veth1a2b",
        "podman0",
        "cni0",
        "flannel.1",
        "virbr0",
        "bridge100",
    ] {
        assert!(is_container_or_vm_bridge(bad));
    }
    assert!(!is_container_or_vm_bridge("en0") && !is_container_or_vm_bridge("eth0"));
    assert_eq!(
        discover_lan_addresses(&ifaces),
        vec![Ipv4Addr::new(192, 168, 1, 55)]
    );

    let (ts_ip, ts_dns) = detect_tailscale(&ifaces, Some("macbook.tail1234.ts.net"));
    assert_eq!(ts_ip, Some(Ipv4Addr::new(100, 101, 22, 33)));
    assert_eq!(ts_dns.as_deref(), Some("macbook.tail1234.ts.net"));
}

#[test]
fn bsd_and_linux_interface_parsers_extract_expected_ips() {
    let bsd = "lo0: flags=8049<UP,LOOPBACK,RUNNING> mtu 16384\n\tinet 127.0.0.1 netmask 0xff000000\nen0: flags=8863<UP,BROADCAST,SMART,RUNNING> mtu 1500\n\tinet 10.0.1.12 netmask 0xffffff00\nutun3: flags=8051<UP,POINTOPOINT,RUNNING> mtu 1280\n\tinet 100.77.88.99 --> 100.77.88.99 netmask 0xffffffff\n";
    let parsed_bsd = parse_interfaces(bsd);
    assert_eq!(
        discover_lan_addresses(&parsed_bsd),
        vec![Ipv4Addr::new(10, 0, 1, 12)]
    );
    assert_eq!(
        detect_tailscale(&parsed_bsd, None).0,
        Some(Ipv4Addr::new(100, 77, 88, 99))
    );

    let linux = "1: lo    inet 127.0.0.1/8 scope host lo\n2: eth0    inet 192.168.50.8/24 brd 192.168.50.255 scope global eth0\n3: docker0    inet 172.17.0.1/16 scope global docker0\n4: tailscale0    inet 100.64.5.6/32 scope global tailscale0\n";
    let parsed_linux = parse_interfaces(linux);
    assert_eq!(
        discover_lan_addresses(&parsed_linux),
        vec![Ipv4Addr::new(192, 168, 50, 8)]
    );
    assert_eq!(
        detect_tailscale(&parsed_linux, None).0,
        Some(Ipv4Addr::new(100, 64, 5, 6))
    );
}

#[test]
fn mobile_and_web_default_scopes_exclude_admin_pairing() {
    for plat in ["ios", "android", "mobile", "web"] {
        let scopes = default_scopes_for_platform(plat);
        assert!(scopes.contains(&DeviceScope::Read) && scopes.contains(&DeviceScope::Approve));
        assert!(!scopes.contains(&DeviceScope::AdminPairing));
    }
    assert!(default_scopes_for_platform("cli").contains(&DeviceScope::AdminPairing));
}

#[test]
fn pure_connect_state_machine_enforces_dormant_cascade_offline_uninstall_and_recovery() {
    let identity = HostIdentity::generate_ephemeral();
    let ifaces = vec![
        iface("en0", vec![Ipv4Addr::new(192, 168, 1, 20)], false),
        iface("utun4", vec![Ipv4Addr::new(100, 88, 77, 66)], false),
    ];
    // 1. Fresh install: connect.cloud installed & Dormant-by-Default; ZERO outbound endpoints.
    let st0 = evaluate_connect_status(&identity, None, false, 8114, &HashMap::new(), &ifaces, None);
    assert!(st0.dormant && st0.outbound_endpoints.is_empty());
    let cloud = st0
        .drivers
        .iter()
        .find(|d| d.id == CONNECT_DRIVER_CLOUD)
        .expect("cloud");
    assert!(cloud.installed && cloud.uninstallable && cloud.dormant);
    assert_eq!(cloud.runtime_state, ConnectDriverRuntimeState::Dormant);
    assert_eq!(st0.netcheck["recommended_path"], "direct_tailscale");

    // 2. Parent switch OFF cascades effective_enabled = false to ALL children while keeping child self_enabled.
    let mut parent_off: DriverStateMap = HashMap::new();
    parent_off.insert(CORE_CONNECT_PLUGIN_ID.to_string(), (true, false, json!({})));
    let st_off = evaluate_connect_status(&identity, None, false, 8114, &parent_off, &ifaces, None);
    assert!(!st_off.parent_enabled && st_off.outbound_endpoints.is_empty());
    assert!(st_off.drivers.iter().all(|d| !d.effective_enabled));
    assert!(
        st_off
            .drivers
            .iter()
            .find(|d| d.id == CONNECT_DRIVER_LAN)
            .expect("lan")
            .self_enabled
    );

    // 3. Claimed connect.cloud with relay_url override vs FDBASE_OFFLINE_ONLY=1 hard lock.
    let mut claimed: DriverStateMap = HashMap::new();
    claimed.insert(
        CONNECT_DRIVER_CLOUD.to_string(),
        (
            true,
            true,
            json!({"claimed": true, "relay_url": "wss://relay.self.example/ws"}),
        ),
    );
    let st_claimed = evaluate_connect_status(&identity, None, false, 8114, &claimed, &ifaces, None);
    assert!(!st_claimed.dormant && st_claimed.outbound_endpoints.len() == 2);
    assert!(
        st_claimed
            .outbound_endpoints
            .iter()
            .any(|e| e["endpoint"] == "wss://relay.self.example/ws")
    );

    let st_offline = evaluate_connect_status(&identity, None, true, 8114, &claimed, &ifaces, None);
    assert!(st_offline.offline_only && st_offline.outbound_endpoints.is_empty());
    assert!(st_offline.drivers.iter().all(
        |d| !d.effective_enabled && d.runtime_state == ConnectDriverRuntimeState::OfflineLocked
    ));

    // 4. Uninstalled connect.cloud -> zero outbound endpoints.
    let mut uninstalled: DriverStateMap = HashMap::new();
    uninstalled.insert(CONNECT_DRIVER_CLOUD.to_string(), (false, false, json!({})));
    let st_un = evaluate_connect_status(&identity, None, false, 8114, &uninstalled, &ifaces, None);
    assert!(st_un.outbound_endpoints.is_empty());
    assert_eq!(
        st_un
            .drivers
            .iter()
            .find(|d| d.id == CONNECT_DRIVER_CLOUD)
            .expect("cloud")
            .runtime_state,
        ConnectDriverRuntimeState::Uninstalled
    );

    // 5. Identity mismatch -> RecoveryLocked with zero outbound endpoints.
    let st_rec = evaluate_connect_status(
        &identity,
        Some("fdb_host_other"),
        false,
        8114,
        &claimed,
        &ifaces,
        None,
    );
    assert!(st_rec.identity_recovery_required && st_rec.outbound_endpoints.is_empty());
    assert!(
        st_rec
            .drivers
            .iter()
            .all(|d| d.runtime_state == ConnectDriverRuntimeState::RecoveryLocked)
    );

    // 6. Pairing URI v=2 & relay_url config validation.
    let uri = build_pair_uri(
        &identity.host_id,
        &identity.sign_public_b64,
        "ABCD-2345",
        &["ws://192.168.1.20:8114".into()],
    );
    assert!(
        uri.starts_with("fdb://pair?v=2&id=")
            && uri.contains("&sk=")
            && uri.contains("&code=ABCD-2345")
            && uri.contains("&urls=")
    );
    assert!(
        validate_driver_config(
            CONNECT_DRIVER_CLOUD,
            &json!({"relay_url": "wss://relay.example.com"})
        )
        .is_ok()
    );
    assert!(
        validate_driver_config(
            CONNECT_DRIVER_CLOUD,
            &json!({"relay_url": "http://relay.example.com"})
        )
        .is_err()
    );
    assert!(
        validate_driver_config(
            CONNECT_DRIVER_CLOUD,
            &json!({"relay_url": "wss://169.254.169.254/latest"})
        )
        .is_err()
    );
}

#[tokio::test]
async fn pg17_connect_service_full_lifecycle_cascade_offline_uninstall_and_recovery()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = crate::tests::pg_test_lock().lock().await;
    let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
        return Ok(());
    };
    let db = DbPool::connect(&database_url, 4).await?;
    let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
    db.run_migrations(&migrations_dir, "0.1.0").await?;
    sqlx::query("DELETE FROM host_identity_binding")
        .execute(db.pool())
        .await?;
    sqlx::query("DELETE FROM connect_driver_states")
        .execute(db.pool())
        .await?;

    let (org_id, owner_id, member_id) = (OrgId::new(), UserId::new(), UserId::new());
    let unique = Uuid::new_v4().simple().to_string();
    sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, 'Connect Test Org')")
        .bind(org_id.as_uuid())
        .bind(format!("conn-org-{unique}"))
        .execute(db.pool())
        .await?;
    for (uid, role, email) in [
        (owner_id, "owner", format!("owner-{unique}@fdbase.local")),
        (member_id, "member", format!("member-{unique}@fdbase.local")),
    ] {
        sqlx::query("INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) VALUES ($1,$2,$3,'Tester','hash',$4,'active')")
            .bind(uid.as_uuid()).bind(org_id.as_uuid()).bind(email).bind(role).execute(db.pool()).await?;
    }
    let owner = Principal {
        user_id: owner_id,
        org_id,
        role: Role::Owner,
        email: format!("owner-{unique}@fdbase.local"),
        display_name: "Owner".into(),
        session_id: SessionId::new(),
    };
    let member = Principal {
        user_id: member_id,
        org_id,
        role: Role::Member,
        email: format!("member-{unique}@fdbase.local"),
        display_name: "Member".into(),
        session_id: SessionId::new(),
    };
    let id_primary = HostIdentity::generate_ephemeral();
    let ifaces = vec![
        iface("en0", vec![Ipv4Addr::new(192, 168, 10, 20)], false),
        iface("utun4", vec![Ipv4Addr::new(100, 99, 1, 2)], false),
    ];
    let mut svc = ConnectService::new(db.clone(), id_primary.clone(), "127.0.0.1:8114", false);
    svc.ifaces = Some(ifaces.clone());

    let st0 = svc.get_status(&owner).await?;
    assert!(st0.dormant && st0.outbound_endpoints.is_empty());
    let dev = svc
        .register_authorized_device(
            Uuid::new_v4(),
            &member,
            ("iPhone", "ios", "ed25519:testkey", "sas"),
            Some(Uuid::new_v4()),
        )
        .await?;
    assert!(!dev.scopes.contains(&DeviceScope::AdminPairing));

    svc.update_driver(
        &owner,
        CONNECT_DRIVER_CLOUD,
        UpdateConnectDriverRequest {
            uninstall: Some(true),
            ..Default::default()
        },
    )
    .await?;
    assert!(
        svc.list_devices(&owner)
            .await?
            .devices
            .iter()
            .any(|d| d.device_id == dev.device_id)
    );
    assert!(matches!(
        svc.update_driver(
            &owner,
            CORE_CONNECT_PLUGIN_ID,
            UpdateConnectDriverRequest {
                uninstall: Some(true),
                ..Default::default()
            }
        )
        .await,
        Err(AppError::BadRequest(_))
    ));
    assert!(matches!(
        svc.update_driver(
            &member,
            CONNECT_DRIVER_LAN,
            UpdateConnectDriverRequest {
                enabled: Some(false),
                ..Default::default()
            }
        )
        .await,
        Err(AppError::Forbidden(_))
    ));

    let pair = svc.create_pair(&owner, Some(999)).await?;
    assert!(pair.uri.starts_with("fdb://pair?v=2&id="));

    let sse = svc.subscribe_device_session(dev.device_id);
    assert_eq!(
        svc.exit_device(&member, dev.device_id, false).await?,
        (true, true, false, false)
    );
    assert!(!sse.is_cancelled());
    assert_eq!(
        svc.exit_device(&owner, dev.device_id, true).await?,
        (true, false, true, true)
    );
    assert!(sse.is_cancelled());

    let cloned = HostIdentity::generate_ephemeral();
    assert!(reconcile_identity_binding(&db, &cloned).await?.is_some());

    sqlx::query("DELETE FROM orgs WHERE id = $1")
        .bind(org_id.as_uuid())
        .execute(db.pool())
        .await?;
    sqlx::query("DELETE FROM host_identity_binding")
        .execute(db.pool())
        .await?;
    sqlx::query("DELETE FROM connect_driver_states")
        .execute(db.pool())
        .await?;
    let _ = (CONNECT_DRIVER_SELF_RELAY, CONNECT_DRIVER_TAILSCALE);
    Ok(())
}
