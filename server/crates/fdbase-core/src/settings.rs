//! Instance-wide and organization-scoped system settings backed by `system_settings`,
//! including role-based model routing (`default`/`title`/`compact`/`subagent`).

use fdbase_platform::db::DbPool;
use fdbase_platform::netsec;
use fdbase_proto::dto::gateway::{GatewayModelEntry, GatewayModelsResponse};
use fdbase_proto::dto::settings::{
    ModelRoleAssignments, ModelRoleKind, ModelRoleTarget, SystemSettingsView,
    UpdateSystemSettingsRequest,
};
use fdbase_proto::{AppError, OrgId, Principal, Role, UserId};
use serde_json::json;
use sqlx::{Postgres, Row, Transaction};

use crate::audit::AuditService;

pub const DEFAULT_SITE_NAME: &str = "FDBase";
pub const DEFAULT_THEME: &str = "system";
pub const DEFAULT_UPDATE_CHANNEL: &str = "stable";

/// Validates and normalizes an update channel name (`"stable"` or `"beta"`).
pub fn normalize_update_channel(raw: &str) -> Result<String, AppError> {
    let normalized = raw.trim().to_ascii_lowercase();
    if matches!(normalized.as_str(), "stable" | "beta") {
        Ok(normalized)
    } else {
        Err(AppError::BadRequest(format!(
            "invalid update_channel '{normalized}' (expected stable or beta)"
        )))
    }
}

/// Validates and normalizes role-based model routing assignments.
pub fn sanitize_model_roles(roles: ModelRoleAssignments) -> Result<ModelRoleAssignments, AppError> {
    Ok(ModelRoleAssignments {
        default: sanitize_role_target(roles.default)?,
        title: sanitize_role_target(roles.title)?,
        compact: sanitize_role_target(roles.compact)?,
        subagent: sanitize_role_target(roles.subagent)?,
    })
}

fn sanitize_role_target(
    target: Option<ModelRoleTarget>,
) -> Result<Option<ModelRoleTarget>, AppError> {
    let Some(mut t) = target else {
        return Ok(None);
    };
    t.model = t
        .model
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty());
    if let Some(ref eff) = t.reasoning_effort {
        let normalized = eff.trim().to_ascii_lowercase();
        if normalized.is_empty() {
            t.reasoning_effort = None;
        } else if !matches!(
            normalized.as_str(),
            "off" | "low" | "medium" | "high" | "auto"
        ) {
            return Err(AppError::BadRequest(format!(
                "invalid reasoning_effort '{normalized}' in model_roles"
            )));
        } else {
            t.reasoning_effort = Some(normalized);
        }
    }
    if t.is_empty() { Ok(None) } else { Ok(Some(t)) }
}

/// Resolves the effective model entry for `role` against the active enabled catalog,
/// gracefully falling back to `default` role, catalog default model, or first available model
/// if the assigned provider/model was deleted or disabled.
#[must_use]
pub fn resolve_role_model<'a>(
    assignments: &ModelRoleAssignments,
    role: ModelRoleKind,
    catalog: &'a GatewayModelsResponse,
) -> Option<&'a GatewayModelEntry> {
    let primary = match role {
        ModelRoleKind::Default => assignments.default.as_ref(),
        ModelRoleKind::Title => assignments.title.as_ref(),
        ModelRoleKind::Compact => assignments.compact.as_ref(),
        ModelRoleKind::Subagent => assignments.subagent.as_ref(),
    };

    if let Some(found) = primary.and_then(|t| find_matching_catalog_entry(t, catalog)) {
        return Some(found);
    }

    if role != ModelRoleKind::Default
        && let Some(found) = assignments
            .default
            .as_ref()
            .and_then(|t| find_matching_catalog_entry(t, catalog))
    {
        return Some(found);
    }

    catalog
        .models
        .iter()
        .find(|m| m.is_default)
        .or_else(|| catalog.models.first())
}

fn find_matching_catalog_entry<'a>(
    target: &ModelRoleTarget,
    catalog: &'a GatewayModelsResponse,
) -> Option<&'a GatewayModelEntry> {
    let pid_str = target.provider_id.map(|id| id.to_string());
    let model_str = target
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match (pid_str.as_deref(), model_str) {
        (Some(pid), Some(mid)) => catalog
            .models
            .iter()
            .find(|m| m.provider_id == pid && m.id == mid),
        (Some(pid), None) => catalog
            .models
            .iter()
            .find(|m| m.provider_id == pid && m.is_default)
            .or_else(|| catalog.models.iter().find(|m| m.provider_id == pid)),
        (None, Some(mid)) => catalog.models.iter().find(|m| m.id == mid),
        (None, None) => None,
    }
}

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
            model_roles: ModelRoleAssignments::default(),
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
            current.update_channel = normalize_update_channel(&channel)?;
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

        if let Some(roles) = req.model_roles {
            current.model_roles = sanitize_model_roles(roles)?;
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
            model_roles: ModelRoleAssignments::default(),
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

#[cfg(test)]
mod tests {
    use fdbase_proto::ProviderId;
    use fdbase_proto::dto::gateway::ModelCapabilities;

    use super::*;

    fn sample_catalog(p1: ProviderId, p2: ProviderId) -> GatewayModelsResponse {
        GatewayModelsResponse {
            models: vec![
                GatewayModelEntry {
                    id: "claude-sonnet-4-5".to_string(),
                    display_name: "Claude Sonnet 4.5".to_string(),
                    provider_id: p1.to_string(),
                    provider_name: "Anthropic".to_string(),
                    provider_kind: "anthropic".to_string(),
                    capabilities: ModelCapabilities {
                        thinking: true,
                        vision: true,
                        tool_use: true,
                    },
                    context_window: 200_000,
                    max_output_tokens: None,
                    supported_effort_levels: vec![
                        "off".into(),
                        "low".into(),
                        "medium".into(),
                        "high".into(),
                    ],
                    default_effort: Some("medium".into()),
                    is_default: true,
                    has_override: false,
                },
                GatewayModelEntry {
                    id: "gpt-4o-mini".to_string(),
                    display_name: "GPT-4o mini".to_string(),
                    provider_id: p2.to_string(),
                    provider_name: "OpenAI".to_string(),
                    provider_kind: "openai".to_string(),
                    capabilities: ModelCapabilities {
                        thinking: false,
                        vision: true,
                        tool_use: true,
                    },
                    context_window: 128_000,
                    max_output_tokens: None,
                    supported_effort_levels: Vec::new(),
                    default_effort: None,
                    is_default: false,
                    has_override: false,
                },
            ],
        }
    }

    #[test]
    fn resolves_role_models_and_falls_back_gracefully_when_deleted() {
        let p1 = ProviderId::new();
        let p2 = ProviderId::new();
        let deleted_provider = ProviderId::new();
        let catalog = sample_catalog(p1, p2);

        let assignments = ModelRoleAssignments {
            default: Some(ModelRoleTarget {
                provider_id: Some(p1),
                model: Some("claude-sonnet-4-5".to_string()),
                reasoning_effort: Some("medium".to_string()),
            }),
            title: Some(ModelRoleTarget {
                provider_id: Some(p2),
                model: Some("gpt-4o-mini".to_string()),
                reasoning_effort: None,
            }),
            compact: Some(ModelRoleTarget {
                provider_id: Some(deleted_provider),
                model: Some("removed-model".to_string()),
                reasoning_effort: None,
            }),
            subagent: None,
        };

        assert_eq!(
            resolve_role_model(&assignments, ModelRoleKind::Title, &catalog).map(|m| m.id.as_str()),
            Some("gpt-4o-mini")
        );
        // Deleted provider/model falls back cleanly to default role -> catalog default
        assert_eq!(
            resolve_role_model(&assignments, ModelRoleKind::Compact, &catalog)
                .map(|m| m.id.as_str()),
            Some("claude-sonnet-4-5")
        );
        assert_eq!(
            resolve_role_model(&assignments, ModelRoleKind::Subagent, &catalog)
                .map(|m| m.id.as_str()),
            Some("claude-sonnet-4-5")
        );
    }

    #[test]
    fn sanitize_model_roles_rejects_invalid_effort() {
        let bad = ModelRoleAssignments {
            default: Some(ModelRoleTarget {
                provider_id: None,
                model: Some("gpt-5".to_string()),
                reasoning_effort: Some("ultra".to_string()),
            }),
            ..ModelRoleAssignments::default()
        };
        assert!(matches!(
            sanitize_model_roles(bad),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn normalize_update_channel_accepts_stable_and_beta_and_rejects_legacy_values()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(normalize_update_channel("stable")?, "stable");
        assert_eq!(normalize_update_channel("  BETA ")?, "beta");

        for invalid in ["", "   ", "canary", "nightly", "lts"] {
            assert!(
                matches!(
                    normalize_update_channel(invalid),
                    Err(AppError::BadRequest(_))
                ),
                "expected '{invalid}' to be rejected"
            );
        }
        Ok(())
    }
}
