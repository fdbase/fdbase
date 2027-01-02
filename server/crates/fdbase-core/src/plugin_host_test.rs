use super::*;
use serde_json::json;

#[test]
fn secret_resolution_debug_never_leaks_plaintext_and_declaration_gate_is_strict() {
    let resolved = PluginSecretResolution::new(
        "WEBHOOK_SECRET".to_string(),
        SecretScopeType::Space,
        "sk-super-sensitive-token-999".to_string(),
    );
    let debug_str = format!("{resolved:?}");
    assert!(!debug_str.contains("sk-super-sensitive-token-999"));
    assert!(debug_str.contains("[REDACTED]"));
    assert_eq!(resolved.expose_plaintext(), "sk-super-sensitive-token-999");

    let declared = vec!["WEBHOOK_SECRET".to_string(), "API_TOKEN".to_string()];
    assert!(is_secret_key_declared(&declared, "WEBHOOK_SECRET"));
    assert!(!is_secret_key_declared(&declared, "UNDECLARED_KEY"));
    assert!(!is_secret_key_declared(&declared, ""));
}

#[test]
fn lock_key_scoping_ttl_clamping_kv_size_and_like_escape() -> Result<(), Box<dyn std::error::Error>>
{
    let s1 = SpaceId::new();
    let s2 = SpaceId::new();
    let k1 = scoped_lock_key("ext.grill", s1, "session:42");
    let k2 = scoped_lock_key("ext.grill", s2, "session:42");
    let k3 = scoped_lock_key("ext.other", s1, "session:42");
    assert_ne!(k1, k2);
    assert_ne!(k1, k3);

    assert_eq!(clamp_lock_ttl(0), 1);
    assert_eq!(clamp_lock_ttl(-5), 1);
    assert_eq!(clamp_lock_ttl(45), 45);
    assert_eq!(clamp_lock_ttl(9999), MAX_PLUGIN_LOCK_TTL_SECS);

    assert_eq!(escape_like_prefix("cfg_100%\\a"), r"cfg\_100\%\\a%");

    validate_kv_value_size(&json!({"ok": true}))?;
    let oversized = Value::String("x".repeat(MAX_PLUGIN_KV_VALUE_BYTES + 1));
    assert!(matches!(
        validate_kv_value_size(&oversized),
        Err(AppError::BadRequest(_))
    ));
    Ok(())
}

#[tokio::test]
async fn pg17_plugin_host_kv_secrets_and_cas_lock_takeover_when_database_url_set()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = crate::tests::pg_test_lock().lock().await;
    let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
        return Ok(());
    };

    let db = DbPool::connect(&database_url, 8).await?;
    let migrations_dir =
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
    db.run_migrations(&migrations_dir, "0.1.0").await?;
    let vault = fdbase_platform::vault::MasterVault::from_bytes([0x3c; 32]);
    let core = crate::CoreServices::new(db.clone(), vault)?;

    let org_id = OrgId::new();
    let user_id = UserId::new();
    let space_id = SpaceId::new();
    let unique = Uuid::new_v4().simple().to_string();

    sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, 'Host Test Org')")
        .bind(org_id.as_uuid())
        .bind(format!("host-org-{unique}"))
        .execute(db.pool())
        .await?;
    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role, status) \
         VALUES ($1, $2, $3, 'Owner', 'hash', 'owner', 'active')",
    )
    .bind(user_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(format!("owner-{unique}@fdbase.local"))
    .execute(db.pool())
    .await?;
    sqlx::query(
        "INSERT INTO spaces (id, org_id, slug, name, is_default, created_by) \
         VALUES ($1, $2, 'main', 'Main', TRUE, $3)",
    )
    .bind(space_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(user_id.as_uuid())
    .execute(db.pool())
    .await?;

    let principal = Principal {
        user_id,
        org_id,
        role: Role::Owner,
        email: format!("owner-{unique}@fdbase.local"),
        display_name: "Owner".to_string(),
        session_id: fdbase_proto::SessionId::new(),
    };

    // 1. KV CRUD + prefix isolation
    let set = core
        .plugin_host
        .kv_set(org_id, space_id, "ext.grill", "survey:1", json!({"v": 1}))
        .await?;
    assert_eq!(set.value, json!({"v": 1}));
    let got = core
        .plugin_host
        .kv_get(org_id, space_id, "ext.grill", "survey:1")
        .await?;
    assert_eq!(got.map(|e| e.value), Some(json!({"v": 1})));
    let list = core
        .plugin_host
        .kv_list(org_id, space_id, "ext.grill", Some("survey:"), 50)
        .await?;
    assert_eq!(list.len(), 1);
    assert!(
        core.plugin_host
            .kv_delete(org_id, space_id, "ext.grill", "survey:1")
            .await?
    );

    // 2. Secrets bind + strict declaration check + zero plaintext echo in metadata
    let bound = core
        .plugin_host
        .bind_secret(
            &principal,
            Some(space_id),
            "ext.grill",
            "HOOK_KEY",
            b"s3cr3t-val",
        )
        .await?;
    assert!(bound.configured);
    assert!(!serde_json::to_string(&bound)?.contains("s3cr3t-val"));

    let undeclared = core
        .plugin_host
        .resolve_secret_for_plugin(
            org_id,
            Some(space_id),
            Some(user_id),
            "ext.grill",
            &["OTHER_KEY".to_string()],
            "HOOK_KEY",
        )
        .await;
    assert!(matches!(undeclared, Err(AppError::Forbidden(_))));

    let resolved = core
        .plugin_host
        .resolve_secret_for_plugin(
            org_id,
            Some(space_id),
            Some(user_id),
            "ext.grill",
            &["HOOK_KEY".to_string()],
            "HOOK_KEY",
        )
        .await?;
    assert_eq!(resolved.expose_plaintext(), "s3cr3t-val");

    // 3. PG17 CAS Lease Lock: acquire -> contention -> renew -> expiry takeover -> release
    let acq1 = core
        .plugin_host
        .lock_acquire(space_id, "ext.grill", "run:1", 30, Some("owner-a"))
        .await?;
    assert!(acq1.acquired);
    let acq_blocked = core
        .plugin_host
        .lock_acquire(space_id, "ext.grill", "run:1", 30, Some("owner-b"))
        .await?;
    assert!(!acq_blocked.acquired);

    let renewed = core
        .plugin_host
        .lock_renew(space_id, "ext.grill", "run:1", "owner-a", 60)
        .await?;
    assert_eq!(renewed.owner_token, "owner-a");

    // Force lease expiration to verify CAS takeover by owner-b
    sqlx::query(
        "UPDATE plugin_locks SET expires_at = now() - interval '5 seconds' WHERE lock_key = $1",
    )
    .bind(scoped_lock_key("ext.grill", space_id, "run:1"))
    .execute(db.pool())
    .await?;
    let takeover = core
        .plugin_host
        .lock_acquire(space_id, "ext.grill", "run:1", 30, Some("owner-b"))
        .await?;
    assert!(takeover.acquired);
    assert_eq!(takeover.owner_token.as_deref(), Some("owner-b"));
    assert!(
        !core
            .plugin_host
            .lock_release(space_id, "ext.grill", "run:1", "owner-a")
            .await?
    );
    assert!(
        core.plugin_host
            .lock_release(space_id, "ext.grill", "run:1", "owner-b")
            .await?
    );

    sqlx::query("DELETE FROM orgs WHERE id = $1")
        .bind(org_id.as_uuid())
        .execute(db.pool())
        .await?;
    Ok(())
}
