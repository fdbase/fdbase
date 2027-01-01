//! Instance-wide and organization-scoped system settings backed by `system_settings`.

use fdbase_platform::db::DbPool;
use fdbase_platform::netsec;
use fdbase_proto::dto::gateway::GatewayModelsResponse;
use fdbase_proto::dto::settings::{
    ModelRoleBinding, ModelRolesConfig, SystemSettingsView, UpdateSystemSettingsRequest,
};
use fdbase_proto::{AppError, OrgId, Principal, Role, UserId};
use serde_json::json;
use sqlx::{Postgres, Row, Transaction};

use crate::audit::AuditService;

pub const DEFAULT_SITE_NAME: &str = "FDBase";
pub const DEFAULT_THEME: &str = "system";
pub const DEFAULT_UPDATE_CHANNEL: &str = "stable";

/// Resolves the effective `(provider_id, model_id)` for a functional role (`default_chat`,
/// `fast_auxiliary`, `compaction`, `subagent`), gracefully falling back if the bound provider
/// or model has been deleted or disabled.
#[must_use]
pub fn resolve_model_role(
    roles: &ModelRolesConfig,
    role: &str,
    catalog: &GatewayModelsResponse,
) -> Option<(String, String)> {
    let active_models: Vec<_> = catalog.models.iter().filter(|m| !m.disabled).collect();
    if active_models.is_empty() {
        return None;
    }

    let match_binding = |binding: &ModelRoleBinding| -> Option<(String, String)> {
        let target_model = binding
            .model
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        let target_provider = binding
            .provider_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        active_models
            .iter()
            .find(|entry| {
                entry.id == target_model
                    && target_provider.is_none_or(|pid| entry.provider_id == pid)
            })
            .map(|entry| (entry.provider_id.clone(), entry.id.clone()))
    };

    let requested_binding = match role.trim().to_ascii_lowercase().as_str() {
        "default_chat" => roles.default_chat.as_ref(),
        "fast_auxiliary" => roles.fast_auxiliary.as_ref(),
        "compaction" => roles.compaction.as_ref(),
        "subagent" => roles.subagent.as_ref(),
        _ => None,
    };

    if let Some(binding) = requested_binding
        && let Some(resolved) = match_binding(binding)
    {
        return Some(resolved);
    }

    // Fallback 1: default_chat role binding (when a specialized role points to a deleted model).
    if let Some(default_chat) = roles.default_chat.as_ref()
        && let Some(resolved) = match_binding(default_chat)
    {
        return Some(resolved);
    }

    // Fallback 2: catalog default model, or first active model.
    active_models
        .iter()
        .find(|m| m.is_default)
        .or_else(|| active_models.first())
        .map(|entry| (entry.provider_id.clone(), entry.id.clone()))
}

fn sanitize_role_binding(binding: Option<ModelRoleBinding>) -> Option<ModelRoleBinding> {
    let b = binding?;
    let provider_id = b
        .provider_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let model = b
        .model
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if provider_id.is_none() && model.is_none() {
        None
    } else {
        Some(ModelRoleBinding { provider_id, model })
    }
}

fn sanitize_model_roles(roles: ModelRolesConfig) -> ModelRolesConfig {
    ModelRolesConfig {
        default_chat: sanitize_role_binding(roles.default_chat),
        fast_auxiliary: sanitize_role_binding(roles.fast_auxiliary),
        compaction: sanitize_role_binding(roles.compaction),
        subagent: sanitize_role_binding(roles.subagent),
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
            model_roles: ModelRolesConfig::default(),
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

        if let Some(model_roles) = req.model_roles {
            current.model_roles = sanitize_model_roles(model_roles);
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
            model_roles: ModelRolesConfig::default(),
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
    use fdbase_proto::dto::gateway::{GatewayModelEntry, ModelCapabilities};

    use super::*;

    fn sample_catalog() -> GatewayModelsResponse {
        GatewayModelsResponse {
            models: vec![
                GatewayModelEntry {
                    id: "claude-sonnet-4-5".to_string(),
                    display_name: "Claude Sonnet 4.5".to_string(),
                    provider_id: "prov-1".to_string(),
                    provider_name: "Anthropic".to_string(),
                    provider_kind: "anthropic".to_string(),
                    capabilities: ModelCapabilities {
                        thinking: true,
                        vision: true,
                        tool_use: true,
                    },
                    context_window: 200_000,
                    supported_effort_levels: vec![],
                    default_effort: None,
                    is_default: true,
                    disabled: false,
                    has_override: false,
                },
                GatewayModelEntry {
                    id: "gpt-4o-mini".to_string(),
                    display_name: "GPT-4o mini".to_string(),
                    provider_id: "prov-2".to_string(),
                    provider_name: "OpenAI".to_string(),
                    provider_kind: "openai".to_string(),
                    capabilities: ModelCapabilities {
                        thinking: false,
                        vision: true,
                        tool_use: true,
                    },
                    context_window: 128_000,
                    supported_effort_levels: vec![],
                    default_effort: None,
                    is_default: false,
                    disabled: false,
                    has_override: false,
                },
            ],
        }
    }

    #[test]
    fn resolve_model_role_gracefully_falls_back_when_model_deleted() {
        let catalog = sample_catalog();
        let roles = ModelRolesConfig {
            default_chat: Some(ModelRoleBinding {
                provider_id: Some("prov-2".to_string()),
                model: Some("gpt-4o-mini".to_string()),
            }),
            fast_auxiliary: Some(ModelRoleBinding {
                provider_id: Some("prov-deleted".to_string()),
                model: Some("deleted-model".to_string()),
            }),
            compaction: None,
            subagent: Some(ModelRoleBinding {
                provider_id: Some("prov-1".to_string()),
                model: Some("claude-sonnet-4-5".to_string()),
            }),
        };

        // Direct hit
        assert_eq!(
            resolve_model_role(&roles, "subagent", &catalog),
            Some(("prov-1".to_string(), "claude-sonnet-4-5".to_string()))
        );
        // Deleted model in fast_auxiliary falls back to valid default_chat
        assert_eq!(
            resolve_model_role(&roles, "fast_auxiliary", &catalog),
            Some(("prov-2".to_string(), "gpt-4o-mini".to_string()))
        );
        // When default_chat is also deleted, falls back to catalog default model
        let broken_roles = ModelRolesConfig {
            default_chat: Some(ModelRoleBinding {
                provider_id: Some("gone".to_string()),
                model: Some("gone".to_string()),
            }),
            ..ModelRolesConfig::default()
        };
        assert_eq!(
            resolve_model_role(&broken_roles, "compaction", &catalog),
            Some(("prov-1".to_string(), "claude-sonnet-4-5".to_string()))
        );
    }
}
