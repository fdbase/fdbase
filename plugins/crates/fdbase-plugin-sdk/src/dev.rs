//! Manifest v2 audit/permission parsing and local dev hot-reload handshake helpers.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::error::SdkError;
use crate::manifest::{ManifestV2, NetworkPolicy, PluginDriver, PluginGrade, UiSlot};
use crate::protocol::{ToolRiskLevel, WireFrame};

/// JSON-RPC method used by local dev hot-reload handshakes.
pub const DEV_RELOAD_METHOD: &str = "plugin.dev_reload";

/// Structured permission checklist extracted from a validated [`ManifestV2`].
///
/// Hosts and CLI tools can render this directly in a sandbox permission review dialog
/// before enabling a community or third-party plugin.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionSummary {
    pub plugin_id: String,
    pub slug: String,
    pub version: String,
    pub grade: PluginGrade,
    pub driver: PluginDriver,
    pub required_role: Option<String>,
    pub network_policy: NetworkPolicy,
    pub egress_domains: Vec<String>,
    pub read_scopes: Vec<String>,
    pub write_via_hitl_scopes: Vec<String>,
    pub required_vault_secrets: Vec<String>,
    pub optional_vault_secrets: Vec<String>,
    pub ui_slots: Vec<UiSlot>,
    pub public_routes: Vec<String>,
    pub read_only_tools: Vec<String>,
    pub approval_required_tools: Vec<String>,
    pub requires_hitl_prompt: bool,
}

impl PermissionSummary {
    /// Extracts a normalized [`PermissionSummary`] from a [`ManifestV2`].
    #[must_use]
    pub fn from_manifest(manifest: &ManifestV2) -> Self {
        let default_network = if manifest.permissions.egress_domains.is_empty() {
            NetworkPolicy::None
        } else {
            NetworkPolicy::Allowlist
        };
        let effective_network = manifest.permissions.network.unwrap_or(default_network);

        let mut required_vault_secrets = Vec::new();
        let mut optional_vault_secrets = Vec::new();
        for secret in &manifest.vault_secrets {
            if secret.required {
                required_vault_secrets.push(secret.key.clone());
            } else {
                optional_vault_secrets.push(secret.key.clone());
            }
        }

        let mut read_only_tools = Vec::new();
        let mut approval_required_tools = Vec::new();
        for tool in &manifest.tools {
            match tool.risk_level {
                ToolRiskLevel::ReadOnly => read_only_tools.push(tool.name.clone()),
                ToolRiskLevel::WriteRequiresApproval => {
                    approval_required_tools.push(tool.name.clone());
                }
            }
        }

        let requires_hitl_prompt = !manifest.permissions.write_via_hitl.is_empty()
            || !approval_required_tools.is_empty()
            || effective_network != NetworkPolicy::None
            || !required_vault_secrets.is_empty();

        Self {
            plugin_id: manifest.id.clone(),
            slug: manifest.slug.clone(),
            version: manifest.version.clone(),
            grade: manifest.effective_grade(),
            driver: manifest.effective_driver(),
            required_role: manifest.permissions.required_role.clone(),
            network_policy: effective_network,
            egress_domains: manifest.permissions.egress_domains.clone(),
            read_scopes: manifest.permissions.read.clone(),
            write_via_hitl_scopes: manifest.permissions.write_via_hitl.clone(),
            required_vault_secrets,
            optional_vault_secrets,
            ui_slots: manifest.ui_slots.clone(),
            public_routes: manifest.public_routes.clone(),
            read_only_tools,
            approval_required_tools,
            requires_hitl_prompt,
        }
    }
}

/// Result of parsing and validating a [`ManifestV2`] document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestAuditReport {
    pub manifest: ManifestV2,
    pub permissions: PermissionSummary,
    pub fingerprint: String,
}

/// Parses and validates a [`ManifestV2`] JSON string, returning its audit report.
pub fn validate_manifest_str(raw: &str) -> Result<ManifestAuditReport, SdkError> {
    let manifest: ManifestV2 = serde_json::from_str(raw).map_err(|err| {
        SdkError::InvalidManifest(format!("failed to parse ManifestV2 JSON: {err}"))
    })?;
    manifest.validate()?;
    let permissions = PermissionSummary::from_manifest(&manifest);
    let fingerprint = compute_manifest_fingerprint(&manifest)?;
    Ok(ManifestAuditReport {
        manifest,
        permissions,
        fingerprint,
    })
}

/// Reads, parses, and validates a [`ManifestV2`] JSON file from disk.
pub fn validate_manifest_file(path: &Path) -> Result<ManifestAuditReport, SdkError> {
    let raw = std::fs::read_to_string(path)?;
    validate_manifest_str(&raw)
}

/// Computes a deterministic 64-bit FNV-1a hex fingerprint for a [`ManifestV2`].
///
/// Used by local dev hot-reload workflows to detect manifest or tool-schema changes
/// without pulling in additional crypto dependencies.
pub fn compute_manifest_fingerprint(manifest: &ManifestV2) -> Result<String, SdkError> {
    let canonical = serde_json::to_vec(manifest)
        .map_err(|err| SdkError::Protocol(format!("serialize manifest for fingerprint: {err}")))?;
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in canonical {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    Ok(format!("fnv1a64:{hash:016x}"))
}

/// Payload exchanged during a local dev hot-reload handshake (`plugin.dev_reload`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DevReloadHandshake {
    pub plugin_id: String,
    pub version: String,
    pub revision: u64,
    pub manifest_fingerprint: String,
    pub manifest: ManifestV2,
    pub permissions: PermissionSummary,
}

/// Host acknowledgement returned for a [`DevReloadHandshake`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DevReloadAck {
    pub accepted: bool,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default)]
    pub permissions_reprompt_required: bool,
}

/// Stateful helper tracking local dev reload revisions and manifest drift.
#[derive(Debug, Clone)]
pub struct DevReloadSession {
    plugin_id: String,
    revision: u64,
    last_fingerprint: String,
}

impl DevReloadSession {
    /// Initializes a local dev reload session from an already-validated [`ManifestAuditReport`].
    #[must_use]
    pub fn new(initial: &ManifestAuditReport) -> Self {
        Self {
            plugin_id: initial.manifest.id.clone(),
            revision: 1,
            last_fingerprint: initial.fingerprint.clone(),
        }
    }

    /// Returns the current dev reload revision counter.
    #[must_use]
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// Returns the most recently observed manifest fingerprint.
    #[must_use]
    pub fn last_fingerprint(&self) -> &str {
        &self.last_fingerprint
    }

    /// Evaluates a freshly parsed [`ManifestAuditReport`] and returns a new
    /// [`DevReloadHandshake`] when the manifest fingerprint has changed (or when `force` is true).
    pub fn prepare_reload(
        &mut self,
        updated: &ManifestAuditReport,
        force: bool,
    ) -> Result<Option<DevReloadHandshake>, SdkError> {
        if updated.manifest.id != self.plugin_id {
            return Err(SdkError::InvalidManifest(format!(
                "dev reload manifest id '{}' does not match active session '{}'",
                updated.manifest.id, self.plugin_id
            )));
        }
        if !force && updated.fingerprint == self.last_fingerprint {
            return Ok(None);
        }
        self.revision = self.revision.saturating_add(1);
        self.last_fingerprint = updated.fingerprint.clone();
        Ok(Some(DevReloadHandshake {
            plugin_id: updated.manifest.id.clone(),
            version: updated.manifest.version.clone(),
            revision: self.revision,
            manifest_fingerprint: updated.fingerprint.clone(),
            manifest: updated.manifest.clone(),
            permissions: updated.permissions.clone(),
        }))
    }

    /// Wraps a [`DevReloadHandshake`] into a Wire v2 JSON-RPC 2.0 request frame.
    pub fn build_reload_frame(handshake: &DevReloadHandshake) -> Result<WireFrame, SdkError> {
        let params = serde_json::to_value(handshake)
            .map_err(|err| SdkError::Protocol(format!("serialize dev reload handshake: {err}")))?;
        Ok(WireFrame::request(
            json!(format!("dev-reload-{}", handshake.revision)),
            DEV_RELOAD_METHOD,
            params,
        ))
    }

    /// Parses a host JSON-RPC result value into a [`DevReloadAck`].
    pub fn parse_reload_ack(result: Value) -> Result<DevReloadAck, SdkError> {
        serde_json::from_value(result)
            .map_err(|err| SdkError::Protocol(format!("parse dev reload ack: {err}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_manifest_json(version: &str, network: &str, egress: &str) -> String {
        format!(
            r#"{{
              "schemaVersion": "fdbase.ext/v2",
              "id": "ext.community-demo",
              "slug": "community-demo",
              "version": "{version}",
              "name": {{ "en": "Community Demo" }},
              "license": "Apache-2.0",
              "grade": "G1",
              "driver": "sidecar",
              "capabilitySlots": ["tools", "ui"],
              "uiSlots": ["chat_artifact", "inspector"],
              "runtime": {{
                "tier": "sidecar",
                "transport": "reverse_ws",
                "rpcTimeoutSec": 20
              }},
              "permissions": {{
                "read": ["fdb://<space>/page/*"],
                "writeViaHitl": ["fdb://<space>/table/*"],
                "network": "{network}",
                "egressDomains": {egress}
              }},
              "vaultSecrets": [
                {{ "key": "DEMO_API_KEY", "label": "Demo API Key", "required": true }},
                {{ "key": "DEMO_WEBHOOK_URL", "label": "Optional Webhook", "required": false }}
              ],
              "capabilities": ["tools"],
              "tools": [
                {{
                  "name": "demo_inspect",
                  "module_id": "ext.community-demo",
                  "description": "Inspect workspace item",
                  "risk_level": "read_only",
                  "parameters_schema": {{ "type": "object" }}
                }},
                {{
                  "name": "demo_write",
                  "module_id": "ext.community-demo",
                  "description": "Write structured row via HITL",
                  "risk_level": "write_requires_approval",
                  "parameters_schema": {{ "type": "object" }}
                }}
              ]
            }}"#
        )
    }

    #[test]
    fn validate_manifest_str_extracts_permission_summary() -> Result<(), Box<dyn std::error::Error>>
    {
        let raw = sample_manifest_json("1.0.0", "allowlist", r#"["api.example.com"]"#);
        let report = validate_manifest_str(&raw)?;
        assert_eq!(report.permissions.plugin_id, "ext.community-demo");
        assert_eq!(report.permissions.grade, PluginGrade::G1);
        assert_eq!(report.permissions.driver, PluginDriver::Sidecar);
        assert_eq!(report.permissions.network_policy, NetworkPolicy::Allowlist);
        assert_eq!(report.permissions.egress_domains, vec!["api.example.com"]);
        assert_eq!(report.permissions.read_only_tools, vec!["demo_inspect"]);
        assert_eq!(
            report.permissions.approval_required_tools,
            vec!["demo_write"]
        );
        assert_eq!(
            report.permissions.required_vault_secrets,
            vec!["DEMO_API_KEY"]
        );
        assert_eq!(
            report.permissions.optional_vault_secrets,
            vec!["DEMO_WEBHOOK_URL"]
        );
        assert!(report.permissions.requires_hitl_prompt);
        assert!(report.fingerprint.starts_with("fnv1a64:"));
        Ok(())
    }

    #[test]
    fn dev_reload_session_detects_manifest_changes_and_builds_wire_frame()
    -> Result<(), Box<dyn std::error::Error>> {
        let v1 = validate_manifest_str(&sample_manifest_json("1.0.0", "none", "[]"))?;
        let mut session = DevReloadSession::new(&v1);
        assert_eq!(session.revision(), 1);

        // Identical manifest without force produces no reload frame.
        assert!(session.prepare_reload(&v1, false)?.is_none());

        // Bumping version changes fingerprint and increments revision.
        let v2 = validate_manifest_str(&sample_manifest_json("1.0.1", "none", "[]"))?;
        let handshake = session
            .prepare_reload(&v2, false)?
            .ok_or("expected dev reload handshake")?;
        assert_eq!(handshake.revision, 2);
        assert_eq!(handshake.version, "1.0.1");
        assert_ne!(handshake.manifest_fingerprint, v1.fingerprint);

        let frame = DevReloadSession::build_reload_frame(&handshake)?;
        assert_eq!(frame.method.as_deref(), Some(DEV_RELOAD_METHOD));
        assert_eq!(frame.id, Some(json!("dev-reload-2")));

        let ack = DevReloadSession::parse_reload_ack(json!({
            "accepted": true,
            "revision": 2,
            "message": "reloaded",
            "permissions_reprompt_required": false
        }))?;
        assert!(ack.accepted);
        assert_eq!(ack.revision, 2);
        Ok(())
    }

    #[test]
    fn dev_reload_rejects_mismatched_plugin_id() -> Result<(), Box<dyn std::error::Error>> {
        let v1 = validate_manifest_str(&sample_manifest_json("1.0.0", "none", "[]"))?;
        let mut session = DevReloadSession::new(&v1);

        let other_raw =
            sample_manifest_json("1.0.0", "none", "[]").replace("ext.community-demo", "ext.other");
        let other = validate_manifest_str(&other_raw)?;
        assert!(matches!(
            session.prepare_reload(&other, true),
            Err(SdkError::InvalidManifest(_))
        ));
        Ok(())
    }
}
