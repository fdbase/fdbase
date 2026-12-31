//! Instance-wide and organization-scoped system settings backed by `system_settings`.

use fdbase_platform::db::DbPool;
use fdbase_platform::netsec;
use fdbase_proto::dto::settings::{SystemSettingsView, UpdateSystemSettingsRequest};
use fdbase_proto::{AppError, OrgId, Principal, Role, UserId};
use serde_json::json;
use sqlx::{Postgres, Row, Transaction};

use crate::audit::AuditService;

pub const DEFAULT_SITE_NAME: &str = "FDBase";
pub const DEFAULT_THEME: &str = "system";
pub const DEFAULT_UPDATE_CHANNEL: &str = "stable";

/// Service managing editable runtime settings in `system_settings`.
#[derive(Debug, Clone)]
pub struct SettingsService {
    db: DbPool,
    audit: AuditService,
}

impl SettingsService {
    #[must_use]
    pub const fn new(db: DbPool, audit: AuditService) -> Self {
        Self { db, audit }
    }

    fn org_settings_key(org_id: OrgId) -> String {
        format!("org:{org_id}:settings")
    }

    /// Reads the current [`SystemSettingsView`] for `org_id`, falling back to defaults.
    pub async fn get_settings(&self, org_id: OrgId) -> Result<SystemSettingsView, AppError> {
        let key = Self::org_settings_key(org_id);
        let row = sqlx::query("SELECT value_json FROM system_settings WHERE key = $1")
            .bind(&key)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed to read system_settings: {err}")))?;

        if let Some(row) = row {
            let value: serde_json::Value = row.try_get("value_json").map_err(|err| {
                AppError::Internal(format!("failed reading system_settings.value_json: {err}"))
            })?;
            if let Ok(parsed) = serde_json::from_value::<SystemSettingsView>(value) {
                return Ok(parsed);
            }
        }

        // Fall back to global site_name key if present.
        let global_site: Option<String> = sqlx::query_scalar(
            "SELECT value_json #>> '{}' FROM system_settings WHERE key = 'site_name'",
        )
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed reading site_name: {err}")))?
        .flatten();

        Ok(SystemSettingsView {
            site_name: global_site
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| DEFAULT_SITE_NAME.to_string()),
            default_theme: DEFAULT_THEME.to_string(),
            update_channel: DEFAULT_UPDATE_CHANNEL.to_string(),
            update_manifest_url: None,
        })
    }

    /// Updates editable settings for `principal.org_id` (Owner/Admin only) and records an audit log.
    pub async fn update_settings(
        &self,
        principal: &Principal,
        req: UpdateSystemSettingsRequest,
    ) -> Result<SystemSettingsView, AppError> {
        if !matches!(principal.role, Role::Owner | Role::Admin) {
            return Err(AppError::Forbidden(
                "only organization owners and admins can update system settings".into(),
            ));
        }

        let mut current = self.get_settings(principal.org_id).await?;

        if let Some(site_name) = req.site_name {
            let trimmed = site_name.trim();
            if trimmed.is_empty() {
                return Err(AppError::BadRequest("site_name must not be empty".into()));
            }
            current.site_name = trimmed.to_string();
        }

        if let Some(theme) = req.default_theme {
            let normalized = theme.trim().to_ascii_lowercase();
            if !matches!(normalized.as_str(), "light" | "dark" | "system") {
                return Err(AppError::BadRequest(format!(
                    "invalid default_theme '{normalized}' (expected light, dark, or system)"
                )));
            }
            current.default_theme = normalized;
        }

        if let Some(channel) = req.update_channel {
            let normalized = channel.trim().to_ascii_lowercase();
            if !matches!(normalized.as_str(), "stable" | "beta" | "canary") {
                return Err(AppError::BadRequest(format!(
                    "invalid update_channel '{normalized}' (expected stable, beta, or canary)"
                )));
            }
            current.update_channel = normalized;
        }

        if let Some(manifest_url) = req.update_manifest_url {
            let trimmed = manifest_url.trim();
            if trimmed.is_empty() {
                current.update_manifest_url = None;
            } else {
                netsec::validate_outbound_url(trimmed, false)?;
                current.update_manifest_url = Some(trimmed.to_string());
            }
        }

        let value_json = serde_json::to_value(&current).map_err(|err| {
            AppError::Internal(format!("failed serializing system settings: {err}"))
        })?;
        let key = Self::org_settings_key(principal.org_id);

        sqlx::query(
            r#"
            INSERT INTO system_settings (key, value_json, updated_by, updated_at)
            VALUES ($1, $2, $3, now())
            ON CONFLICT (key) DO UPDATE SET
                value_json = EXCLUDED.value_json,
                updated_by = EXCLUDED.updated_by,
                updated_at = now()
            "#,
        )
        .bind(&key)
        .bind(&value_json)
        .bind(principal.user_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to save system_settings: {err}")))?;

        // Keep global site_name key synchronized for unauthenticated setup status checks.
        sqlx::query(
            r#"
            INSERT INTO system_settings (key, value_json, updated_by, updated_at)
            VALUES ('site_name', $1, $2, now())
            ON CONFLICT (key) DO UPDATE SET
                value_json = EXCLUDED.value_json,
                updated_by = EXCLUDED.updated_by,
                updated_at = now()
            "#,
        )
        .bind(json!(current.site_name))
        .bind(principal.user_id.as_uuid())
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to update global site_name: {err}")))?;

        self.audit
            .record(
                principal.org_id,
                None,
                Some(principal.user_id),
                "settings.updated",
                "system_settings",
                Some(&principal.org_id.to_string()),
                value_json,
                None,
            )
            .await?;

        Ok(current)
    }

    /// Initializes `system_settings` rows inside an active setup transaction.
    pub(crate) async fn init_settings_in_tx(
        tx: &mut Transaction<'_, Postgres>,
        org_id: OrgId,
        site_name: &str,
        updated_by: UserId,
    ) -> Result<SystemSettingsView, AppError> {
        let view = SystemSettingsView {
            site_name: site_name.to_string(),
            default_theme: DEFAULT_THEME.to_string(),
            update_channel: DEFAULT_UPDATE_CHANNEL.to_string(),
            update_manifest_url: None,
        };
        let value_json = serde_json::to_value(&view).map_err(|err| {
            AppError::Internal(format!("failed serializing initial settings: {err}"))
        })?;
        let key = Self::org_settings_key(org_id);

        sqlx::query(
            r#"
            INSERT INTO system_settings (key, value_json, updated_by, updated_at)
            VALUES ($1, $2, $3, now())
            ON CONFLICT (key) DO UPDATE SET
                value_json = EXCLUDED.value_json,
                updated_by = EXCLUDED.updated_by,
                updated_at = now()
            "#,
        )
        .bind(&key)
        .bind(&value_json)
        .bind(updated_by.as_uuid())
        .execute(&mut **tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed inserting org settings: {err}")))?;

        sqlx::query(
            r#"
            INSERT INTO system_settings (key, value_json, updated_by, updated_at)
            VALUES ('site_name', $1, $2, now())
            ON CONFLICT (key) DO UPDATE SET
                value_json = EXCLUDED.value_json,
                updated_by = EXCLUDED.updated_by,
                updated_at = now()
            "#,
        )
        .bind(json!(site_name))
        .bind(updated_by.as_uuid())
        .execute(&mut **tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed inserting site_name setting: {err}")))?;

        Ok(view)
    }
}
