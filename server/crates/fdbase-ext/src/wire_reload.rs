//! Wire v2 `plugin.dev_reload` handshake and connected manifest/tool hot-refresh helpers
//! for [`super::WireHub`] (ADR-0013 P0-2).

use chrono::Utc;
use fdbase_proto::AppError;
use fdbase_proto::serde_json::{self, Value, json};

use super::{WireFrame, WireHub};
use crate::manifest::ManifestV2;

impl WireHub {
    /// Refreshes a connected plugin's cached manifest/tools and dispatches `plugin.dev_reload`.
    pub async fn notify_dev_reload(
        &self,
        plugin_id: &str,
        manifest: Option<&ManifestV2>,
    ) -> Result<Value, AppError> {
        if let Some(updated) = manifest {
            updated.validate()?;
            self.refresh_connected_manifest(
                plugin_id,
                Some(updated.version.clone()),
                updated.clone(),
            )
            .await?;
        }
        let params = json!({
            "plugin_id": plugin_id,
            "manifest": manifest,
            "reloaded_at": Utc::now().to_rfc3339(),
        });
        self.call_plugin(plugin_id, "plugin.dev_reload", params)
            .await
    }

    pub(super) async fn refresh_connected_manifest(
        &self,
        plugin_id: &str,
        version: Option<String>,
        manifest: ManifestV2,
    ) -> Result<bool, AppError> {
        let mut guard = self.plugins.write().await;
        let plugin = guard.get_mut(plugin_id).ok_or_else(|| {
            AppError::NotFound(format!("wire plugin '{plugin_id}' is not connected"))
        })?;
        let permissions_changed = plugin
            .manifest
            .as_ref()
            .is_some_and(|prev| prev.permissions != manifest.permissions);
        let mut seen_names = std::collections::HashSet::with_capacity(manifest.tools.len());
        for desc in &manifest.tools {
            let name = desc.name.trim();
            if name.is_empty() || !seen_names.insert(name) {
                return Err(AppError::Conflict(format!(
                    "invalid or duplicate tool name '{name}' in reload manifest"
                )));
            }
            if let Some(existing) = self.tools.get(name)
                && existing.descriptor().module_id != plugin.module_id
            {
                return Err(AppError::Conflict(format!(
                    "tool '{name}' collides with another module"
                )));
            }
        }
        for prev_tool in plugin.registered_tools.iter().rev() {
            let _ = self.tools.unregister(prev_tool);
        }
        let next_tools = self.register_plugin_tools(
            &plugin.module_id,
            manifest.tools.clone(),
            &plugin.outbound_tx,
            &plugin.pending,
        )?;
        plugin.info.tools = next_tools.clone();
        plugin.registered_tools = next_tools;
        if let Some(v) = version.filter(|s| !s.trim().is_empty()) {
            plugin.info.version = v;
        }
        if !manifest.capabilities.is_empty() {
            plugin.info.capabilities = manifest.capabilities.clone();
        }
        plugin.manifest = Some(manifest);
        plugin.info.last_heartbeat_at = Some(Utc::now());
        Ok(permissions_changed)
    }

    pub(super) async fn handle_dev_reload(
        &self,
        session_plugin_id: Option<&str>,
        frame: WireFrame,
    ) -> WireFrame {
        let Some(active_id) = session_plugin_id else {
            return WireFrame::err_result(frame.id, -32001, "wire session is not registered");
        };
        let Some(raw) = frame.params else {
            return WireFrame::err_result(frame.id, -32602, "missing plugin.dev_reload params");
        };
        let target_id = raw
            .get("plugin_id")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or(active_id);
        if target_id != active_id {
            return WireFrame::err_result(
                frame.id,
                -32003,
                format!(
                    "cross-plugin dev_reload forbidden: session '{active_id}', got '{target_id}'"
                ),
            );
        }
        let revision = raw.get("revision").and_then(Value::as_u64).unwrap_or(1);
        let version = raw
            .get("version")
            .and_then(Value::as_str)
            .map(str::to_string);
        let permissions_changed = if let Some(raw_m) = raw.get("manifest").filter(|v| !v.is_null())
        {
            let manifest: ManifestV2 = match serde_json::from_value(raw_m.clone()) {
                Ok(m) => m,
                Err(err) => {
                    return WireFrame::err_result(
                        frame.id,
                        -32602,
                        format!("invalid manifest: {err}"),
                    );
                }
            };
            if let Err(err) = manifest.validate() {
                return WireFrame::err_result(frame.id, -32602, format!("invalid manifest: {err}"));
            }
            if manifest.id != active_id && manifest.slug != active_id {
                return WireFrame::err_result(
                    frame.id,
                    -32602,
                    format!(
                        "manifest id '{}' / slug '{}' does not match '{active_id}'",
                        manifest.id, manifest.slug
                    ),
                );
            }
            match self
                .refresh_connected_manifest(active_id, version, manifest)
                .await
            {
                Ok(changed) => changed,
                Err(err) => return WireFrame::err_result(frame.id, -32000, err.to_string()),
            }
        } else {
            false
        };
        WireFrame::ok_result(
            frame.id,
            json!({
                "accepted": true,
                "revision": revision,
                "message": "reloaded",
                "permissions_reprompt_required": permissions_changed,
            }),
        )
    }
}

#[cfg(test)]
#[path = "wire_reload_test.rs"]
mod tests;
