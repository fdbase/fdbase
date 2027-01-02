//! Installed external extension (`ext.*`) lookup and parent-cascade evaluation helpers
//! for [`super::PluginService`] (ADR-0013 P0-2).

use std::collections::HashMap;

use fdbase_proto::AppError;
use fdbase_proto::dto::plugins::{PluginSummary, normalize_core_plugin_id};
use sqlx::Row;

use super::{PluginService, StoredPluginState, build_summary, find_core_plugin};

#[derive(Debug, Clone)]
pub(super) struct InstalledExtensionMeta {
    pub(super) id: String,
    pub(super) slug: String,
    pub(super) name: String,
    pub(super) description: String,
    pub(super) parent_plugin: Option<String>,
}

impl PluginService {
    pub(super) async fn find_installed_extension(
        &self,
        plugin_id_or_slug: &str,
    ) -> Result<Option<InstalledExtensionMeta>, AppError> {
        let row = sqlx::query(
            r#"
            SELECT id, slug, manifest_json
            FROM installed_extensions
            WHERE id = $1 OR slug = $1
            LIMIT 1
            "#,
        )
        .bind(plugin_id_or_slug)
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed querying installed_extensions: {err}"))
        })?;

        let Some(row) = row else {
            return Ok(None);
        };
        let id: String = row
            .try_get("id")
            .map_err(|e| AppError::Internal(format!("read installed_extensions.id: {e}")))?;
        let slug: String = row
            .try_get("slug")
            .map_err(|e| AppError::Internal(format!("read installed_extensions.slug: {e}")))?;
        let manifest: serde_json::Value = row.try_get("manifest_json").map_err(|e| {
            AppError::Internal(format!("read installed_extensions.manifest_json: {e}"))
        })?;
        let localized = |field: &str| {
            manifest
                .get(field)
                .and_then(|v| v.as_object())
                .and_then(|m| {
                    m.get("en")
                        .or_else(|| m.values().next())
                        .and_then(|v| v.as_str())
                        .map(str::to_string)
                })
        };
        let name = localized("name").unwrap_or_else(|| id.clone());
        let description = localized("description").unwrap_or_default();
        let parent_plugin = manifest
            .get("parent_plugin")
            .or_else(|| manifest.get("parentPlugin"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| normalize_core_plugin_id(s).to_string());
        Ok(Some(InstalledExtensionMeta {
            id,
            slug,
            name,
            description,
            parent_plugin,
        }))
    }
}

pub(super) fn eval_parent_enabled(
    parent_id: &str,
    org_states: &HashMap<String, StoredPluginState>,
    space_states: &HashMap<String, StoredPluginState>,
) -> bool {
    if let Some(parent_spec) = find_core_plugin(parent_id) {
        return build_summary(parent_spec, org_states, space_states).effective_enabled;
    }
    let org_enabled = org_states.get(parent_id).is_none_or(|r| r.enabled);
    let space_enabled = space_states.get(parent_id).is_none_or(|r| r.enabled);
    org_enabled && space_enabled
}

pub(super) fn build_extension_summary(
    ext: InstalledExtensionMeta,
    org_states: &HashMap<String, StoredPluginState>,
    space_states: &HashMap<String, StoredPluginState>,
) -> PluginSummary {
    let org_row = org_states.get(&ext.id);
    let space_row = space_states.get(&ext.id);
    let org_enabled = org_row.is_none_or(|r| r.enabled);
    let space_override = space_row.map(|r| r.enabled);
    let self_enabled = org_enabled && space_override.unwrap_or(true);
    let parent_enabled = ext
        .parent_plugin
        .as_deref()
        .is_none_or(|p| eval_parent_enabled(p, org_states, space_states));
    let effective_enabled = parent_enabled && self_enabled;
    PluginSummary {
        id: ext.id,
        module_id: format!("ext:{}", ext.slug),
        parent_id: ext.parent_plugin,
        name: ext.name,
        description: ext.description,
        category: "extension".to_string(),
        default_enabled: true,
        org_enabled,
        space_override,
        self_enabled,
        effective_enabled,
        enabled: effective_enabled,
        updated_at: space_row
            .map(|r| r.updated_at)
            .or_else(|| org_row.map(|r| r.updated_at)),
    }
}

#[cfg(test)]
#[path = "plugins_ext_test.rs"]
mod tests;
