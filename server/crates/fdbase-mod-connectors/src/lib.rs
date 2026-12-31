//! L3 business module for external Connectors (`core.connectors`).
//!
//! `fdbase-mod-connectors` depends strictly on `fdbase-proto` and `fdbase-platform` — never
//! on other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
mod repo;
pub mod service;

pub use domain::{
    ANTILOOP_ORIGIN_FDBASE, DEFAULT_RATE_LIMIT_RPM, MAX_CONNECTOR_KIND_LEN,
    MAX_IDEMPOTENCY_KEY_LEN, MAX_NAME_LEN, MAX_PLUGIN_ID_LEN, MAX_RATE_LIMIT_RPM,
    MIN_RATE_LIMIT_RPM, compute_echo_token, is_self_origin_echo, validate_connector_kind,
    validate_idempotency_key, validate_name, validate_plugin_id, validate_rate_limit_rpm,
    validate_target_external_id,
};
pub use fdbase_proto::dto::connectors::{
    ConnectorInboundSyncRequest, ConnectorSummary, ConnectorSyncResult, ConnectorSyncRunSummary,
    ConnectorWritebackRequest, CreateConnectorRequest, UpdateConnectorRequest,
};
pub use service::ConnectorsService;

use fdbase_proto::{FdbModule, ModuleMeta};

/// Static metadata for the Connectors module.
pub const CONNECTORS_MODULE_META: ModuleMeta = ModuleMeta {
    id: "connectors",
    name: "Connectors",
    version: env!("CARGO_PKG_VERSION"),
};

/// L3 module handle for external Connectors.
#[derive(Debug, Default, Clone, Copy)]
pub struct ConnectorsModule;

impl ConnectorsModule {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for ConnectorsModule {
    fn meta(&self) -> ModuleMeta {
        CONNECTORS_MODULE_META
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use fdbase_platform::db::DbPool;
    use fdbase_proto::{
        ApprovalId, ConnectorDirection, ConnectorId, ConnectorStatus, ConnectorSyncStatus, OrgId,
        Principal, Role, SessionId, SpaceId, UserId,
    };
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    #[test]
    fn connectors_module_meta_is_stable() {
        let module = ConnectorsModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "connectors");
        assert_eq!(
            fdbase_proto::dto::plugins::plugin_id_for_module(meta.id),
            Some(fdbase_proto::dto::plugins::CORE_PLUGIN_CONNECTORS)
        );
        assert!(module.on_shutdown().is_ok());
    }

    #[test]
    fn domain_validators_and_antiloop_echo_token() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(validate_name("  Jira Sync  ")?, "Jira Sync");
        assert!(validate_name("   ").is_err());

        assert_eq!(validate_connector_kind("Jira_Cloud")?, "jira_cloud");
        assert!(validate_connector_kind("bad kind!").is_err());

        assert_eq!(validate_plugin_id("ext.jira-v1")?, "ext.jira-v1");
        assert!(validate_plugin_id("").is_err());

        assert_eq!(validate_idempotency_key("evt-123")?, "evt-123");
        assert!(validate_idempotency_key("").is_err());

        assert_eq!(validate_rate_limit_rpm(1)?, 1);
        assert_eq!(validate_rate_limit_rpm(6000)?, 6000);
        assert!(validate_rate_limit_rpm(0).is_err());
        assert!(validate_rate_limit_rpm(6001).is_err());

        assert!(is_self_origin_echo(Some("fdbase")));
        assert!(is_self_origin_echo(Some("  FDBASE  ")));
        assert!(is_self_origin_echo(Some("origin_echo")));
        assert!(is_self_origin_echo(Some("fdbase:abc123")));
        assert!(!is_self_origin_echo(Some("external-jira")));
        assert!(!is_self_origin_echo(None));

        let cid = ConnectorId::new();
        let tok1 = compute_echo_token(cid, "idem-1", "ext-42");
        let tok2 = compute_echo_token(cid, "idem-1", "ext-42");
        let tok3 = compute_echo_token(cid, "idem-2", "ext-42");
        assert_eq!(tok1, tok2);
        assert_ne!(tok1, tok3);
        assert!(tok1.starts_with("fdbase:"));
        assert!(is_self_origin_echo(Some(&tok1)));
        Ok(())
    }

    #[tokio::test]
    async fn pg17_connectors_antiloop_rate_limit_and_hitl_roundtrip()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        db.run_migrations(&migrations_dir, "0.1.0").await?;

        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let slug = format!("test-conn-{}", Uuid::new_v4().simple());

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(&slug)
            .bind("Connectors Test Org")
            .execute(db.pool())
            .await?;
        sqlx::query(
            "INSERT INTO users (id, org_id, email, password_hash, display_name, role, status) \
             VALUES ($1, $2, $3, 'hash', 'Tester', 'owner', 'active')",
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("{slug}@fdbase.local"))
        .execute(db.pool())
        .await?;
        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("sp-{slug}"))
        .bind("Connectors Space")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        let principal = Principal {
            user_id,
            org_id,
            role: Role::Owner,
            email: format!("{slug}@fdbase.local"),
            display_name: "Tester".into(),
            session_id: SessionId::new(),
        };
        let svc = ConnectorsService::new(db.clone());

        // 1. Create connector requiring writeback approval with generous RPM first.
        let conn = svc
            .create_connector(
                &principal,
                CreateConnectorRequest {
                    space_id,
                    name: "CRM Sync".into(),
                    connector_kind: "crm_webhook".into(),
                    plugin_id: "ext.crm".into(),
                    rate_limit_rpm: Some(10),
                    require_writeback_approval: Some(true),
                    config_json: Some(json!({"endpoint": "https://crm.example.test"})),
                },
            )
            .await?;
        assert_eq!(conn.status, ConnectorStatus::Active);
        assert!(conn.require_writeback_approval);

        // 2. Normal inbound sync advances cursor.
        let inbound_ok = svc
            .process_inbound_sync(
                &principal,
                conn.id,
                ConnectorInboundSyncRequest {
                    idempotency_key: "in-001".into(),
                    origin_echo: Some("external-crm".into()),
                    next_cursor_json: Some(json!({"page": 2})),
                    records_json: vec![json!({"id": 1}), json!({"id": 2})],
                },
            )
            .await?;
        assert!(!inbound_ok.antiloop_blocked);
        assert!(!inbound_ok.rate_limited);
        assert_eq!(inbound_ok.run.status, ConnectorSyncStatus::Succeeded);
        assert_eq!(inbound_ok.run.records_processed, 2);
        assert_eq!(inbound_ok.connector.cursor_json, json!({"page": 2}));

        // 3. Outbound writeback with HITL approval records echo token and returns PendingApproval.
        let wb = svc
            .request_writeback(
                &principal,
                conn.id,
                ConnectorWritebackRequest {
                    idempotency_key: "wb-001".into(),
                    target_external_id: "deal-99".into(),
                    payload_json: json!({"stage": "closed_won"}),
                    note: Some("Close deal 99".into()),
                },
            )
            .await?;
        assert!(wb.requires_approval);
        assert_eq!(wb.run.direction, ConnectorDirection::Outbound);
        assert_eq!(wb.run.status, ConnectorSyncStatus::PendingApproval);
        let echo_token = wb
            .outbound_echo_token
            .clone()
            .ok_or("missing outbound_echo_token")?;

        // Attach a real kernel approval row and complete approval.
        let approval_id = ApprovalId::new();
        sqlx::query(
            "INSERT INTO approvals (id, org_id, space_id, requested_by, action_kind, title, summary) \
             VALUES ($1, $2, $3, $4, 'connector.writeback', 'Approve writeback', 'CRM deal update')",
        )
        .bind(approval_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        let attached = svc
            .attach_writeback_approval(org_id, wb.run.id, approval_id)
            .await?;
        assert_eq!(attached.approval_id, Some(approval_id));

        let completed = svc
            .complete_writeback_approval(org_id, wb.run.id, true, Some("approved by admin"))
            .await?;
        assert_eq!(completed.status, ConnectorSyncStatus::Succeeded);
        assert_eq!(completed.records_processed, 1);

        // 4. Echoed inbound webhook carrying outbound_echo_token is 100% blocked by antiloop,
        // and cursor MUST NOT advance.
        let blocked_echo = svc
            .process_inbound_sync(
                &principal,
                conn.id,
                ConnectorInboundSyncRequest {
                    idempotency_key: "in-echo-1".into(),
                    origin_echo: Some(echo_token.clone()),
                    next_cursor_json: Some(json!({"page": 999})),
                    records_json: vec![json!({"id": 999})],
                },
            )
            .await?;
        assert!(blocked_echo.antiloop_blocked);
        assert_eq!(
            blocked_echo.run.status,
            ConnectorSyncStatus::BlockedAntiloop
        );
        assert_eq!(blocked_echo.run.records_processed, 0);
        assert_eq!(blocked_echo.connector.cursor_json, json!({"page": 2}));

        // 5. Echoed inbound carrying the token in idempotency_key (with origin_echo=None) is also blocked.
        let blocked_idem = svc
            .process_inbound_sync(
                &principal,
                conn.id,
                ConnectorInboundSyncRequest {
                    idempotency_key: echo_token,
                    origin_echo: None,
                    next_cursor_json: Some(json!({"page": 1000})),
                    records_json: vec![json!({"id": 1000})],
                },
            )
            .await?;
        assert!(blocked_idem.antiloop_blocked);
        assert_eq!(blocked_idem.connector.cursor_json, json!({"page": 2}));

        // 6. Rate-limit test: lower rate_limit_rpm to 1 and verify next inbound sync is rate-limited.
        let lowered = svc
            .update_connector(
                &principal,
                conn.id,
                UpdateConnectorRequest {
                    name: None,
                    status: None,
                    rate_limit_rpm: Some(1),
                    require_writeback_approval: Some(false),
                    cursor_json: None,
                },
            )
            .await?;
        assert_eq!(lowered.rate_limit_rpm, 1);

        let limited = svc
            .process_inbound_sync(
                &principal,
                conn.id,
                ConnectorInboundSyncRequest {
                    idempotency_key: "in-ratelimited".into(),
                    origin_echo: None,
                    next_cursor_json: Some(json!({"page": 3})),
                    records_json: vec![json!({"id": 3})],
                },
            )
            .await?;
        assert!(limited.rate_limited);
        assert!(!limited.antiloop_blocked);
        assert_eq!(limited.run.status, ConnectorSyncStatus::RateLimited);
        assert_eq!(limited.connector.cursor_json, json!({"page": 2}));

        let runs = svc.list_sync_runs(&principal, conn.id, Some(20)).await?;
        assert_eq!(runs.len(), 5);

        assert_eq!(svc.delete_space_connectors(org_id, space_id).await?, 1);

        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;
        Ok(())
    }
}
