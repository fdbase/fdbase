//! L3 business module for Developer Studio probes (`core.devstudio`).
//!
//! `fdbase-mod-devstudio` depends strictly on `fdbase-proto` and `fdbase-platform` — never
//! on other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
mod repo;
pub mod service;

pub use domain::{
    PROBE_KIND_FITOUT_PREVIEW, PROBE_KIND_MANIFEST, PROBE_KIND_WEBHOOK_SIGNATURE,
    PROBE_KIND_WIRE_FRAME, ProbeOutcome, constant_time_eq, evaluate_probe, sign_webhook_payload,
    validate_probe_kind,
};
pub use fdbase_proto::dto::devstudio::{DevStudioProbeSummary, RunDevStudioProbeRequest};
pub use service::DevStudioService;

use fdbase_proto::{FdbModule, ModuleMeta};

/// Static metadata for the DevStudio module.
pub const DEVSTUDIO_MODULE_META: ModuleMeta = ModuleMeta {
    id: "devstudio",
    name: "DevStudio",
    version: env!("CARGO_PKG_VERSION"),
};

/// L3 module handle for Developer Studio.
#[derive(Debug, Default, Clone, Copy)]
pub struct DevStudioModule;

impl DevStudioModule {
    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for DevStudioModule {
    fn meta(&self) -> ModuleMeta {
        DEVSTUDIO_MODULE_META
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use fdbase_platform::db::DbPool;
    use fdbase_proto::{AppError, OrgId, Principal, Role, SessionId, SpaceId, UserId};
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    #[test]
    fn devstudio_module_meta_is_stable() {
        let module = DevStudioModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "devstudio");
        assert_eq!(
            fdbase_proto::dto::plugins::plugin_id_for_module(meta.id),
            Some(fdbase_proto::dto::plugins::CORE_PLUGIN_DEVSTUDIO)
        );
        assert!(module.on_shutdown().is_ok());
    }

    #[test]
    fn domain_probes_cover_all_four_kinds_without_leaking_secret()
    -> Result<(), Box<dyn std::error::Error>> {
        // 1. manifest
        let m_ok = evaluate_probe(
            "manifest",
            &json!({"id": "ext.demo", "name": "Demo", "version": "1.0.0", "capabilities": ["read"]}),
            None,
            None,
        )?;
        assert!(m_ok.ok);
        let m_bad = evaluate_probe("manifest", &json!({"id": ""}), None, None)?;
        assert!(!m_bad.ok);
        assert!(!m_bad.diagnostics.is_empty());

        // 2. webhook_signature
        let payload = json!({"event": "record.created", "id": 42});
        let secret = "ephemeral-devstudio-secret-do-not-store";
        let sig = sign_webhook_payload(secret.as_bytes(), &payload)?;
        let wh_ok = evaluate_probe(
            "webhook_signature",
            &payload,
            Some(&format!("sha256={sig}")),
            Some(secret),
        )?;
        assert!(wh_ok.ok);
        assert!(!wh_ok.summary.contains(secret));
        assert!(wh_ok.diagnostics.iter().all(|d| !d.contains(secret)));

        let wh_bad = evaluate_probe(
            "webhook_signature",
            &payload,
            Some("sha256=deadbeef"),
            Some(secret),
        )?;
        assert!(!wh_bad.ok);
        assert!(wh_bad.diagnostics.iter().all(|d| !d.contains(secret)));

        // 3. wire_frame
        let wf_ok = evaluate_probe(
            "wire_frame",
            &json!({"jsonrpc": "2.0", "method": "tools/list", "id": 1}),
            None,
            None,
        )?;
        assert!(wf_ok.ok);
        let wf_bad = evaluate_probe("wire_frame", &json!({"foo": "bar"}), None, None)?;
        assert!(!wf_bad.ok);

        // 4. fitout_preview
        let fp_ok = evaluate_probe(
            "fitout_preview",
            &json!({"id": "fitout.sales", "theme": {"primary": "#112233"}}),
            None,
            None,
        )?;
        assert!(fp_ok.ok);
        let fp_bad = evaluate_probe("fitout_preview", &json!({"id": "fitout.empty"}), None, None)?;
        assert!(!fp_bad.ok);

        // Unsupported probe_kind rejected.
        assert!(matches!(
            evaluate_probe("unknown_kind", &json!({}), None, None),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[tokio::test]
    async fn pg17_devstudio_probes_persist_without_secret_leakage()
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
        let slug = format!("test-devstudio-{}", Uuid::new_v4().simple());

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(&slug)
            .bind("DevStudio Test Org")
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
        .bind("DevStudio Space")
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
        let svc = DevStudioService::new(db.clone());

        let secret = "never-persist-this-secret-999";
        let payload = json!({"hello": "world"});
        let sig = sign_webhook_payload(secret.as_bytes(), &payload)?;

        let p1 = svc
            .run_probe(
                &principal,
                RunDevStudioProbeRequest {
                    space_id,
                    probe_kind: "manifest".into(),
                    payload_json: json!({"id": "ext.crm", "name": "CRM", "version": "0.1.0"}),
                    signature_header: None,
                    test_secret: None,
                },
            )
            .await?;
        assert!(p1.ok);

        let p2 = svc
            .run_probe(
                &principal,
                RunDevStudioProbeRequest {
                    space_id,
                    probe_kind: "webhook_signature".into(),
                    payload_json: payload,
                    signature_header: Some(sig),
                    test_secret: Some(secret.into()),
                },
            )
            .await?;
        assert!(p2.ok);

        let p3 = svc
            .run_probe(
                &principal,
                RunDevStudioProbeRequest {
                    space_id,
                    probe_kind: "wire_frame".into(),
                    payload_json: json!({"jsonrpc": "2.0", "method": "ping"}),
                    signature_header: None,
                    test_secret: None,
                },
            )
            .await?;
        assert!(p3.ok);

        let p4 = svc
            .run_probe(
                &principal,
                RunDevStudioProbeRequest {
                    space_id,
                    probe_kind: "fitout_preview".into(),
                    payload_json: json!({"name": "Starter Pack", "spaces": [{"slug": "ops"}]}),
                    signature_header: None,
                    test_secret: None,
                },
            )
            .await?;
        assert!(p4.ok);

        // Verify test_secret is NEVER stored anywhere in devstudio_probes.
        let leaked_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM devstudio_probes \
             WHERE org_id = $1 AND (summary LIKE $2 OR diagnostics_json::text LIKE $2)",
        )
        .bind(org_id.as_uuid())
        .bind(format!("%{secret}%"))
        .fetch_one(db.pool())
        .await?;
        assert_eq!(leaked_count, 0);

        let listed = svc.list_probes(&principal, space_id, Some(20)).await?;
        assert_eq!(listed.len(), 4);

        assert_eq!(svc.delete_space_devstudio(org_id, space_id).await?, 4);

        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(org_id.as_uuid())
            .execute(db.pool())
            .await?;
        Ok(())
    }
}
