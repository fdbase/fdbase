//! ADR-0002 ManifestV2 plugin constitution types, inference helpers, and invariants.
//!
//! Kept in a dedicated module alongside `manifest.rs` to respect the file-size ratchet while
//! preserving 100% backward compatibility with existing `fdbase-extension.json` v2 manifests.

use std::collections::HashSet;

use fdbase_proto::AppError;
use fdbase_proto::dto::plugins::module_id_for_plugin;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::manifest::{ManifestV2, RuntimeTier, TransportType, is_valid_manifest_id};

/// Hard upper bound on flat `depends_on` declarations in a single manifest.
pub const MAX_DEPENDS_ON: usize = 32;

/// Four-tier plugin freedom and stability grade defined by ADR-0002 §5.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
pub enum PluginGrade {
    /// Zero-code declarative templates, themes, `SKILL.md`, and MCP recipes.
    #[serde(alias = "g0")]
    G0,
    /// Sandboxed compute with declarative UI JSON (auto-adapted across all clients).
    #[serde(alias = "g1")]
    G1,
    /// Sandboxed free canvas (`iframe`/`WebView` via `@fdbase/ui-bridge`).
    #[serde(alias = "g2")]
    G2,
    /// High-privilege infrastructure driver or local CLI harness (admin-only visibility).
    #[serde(alias = "g3")]
    G3,
}

impl PluginGrade {
    /// Returns the canonical uppercase string representation (`G0`..=`G3`).
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::G0 => "G0",
            Self::G1 => "G1",
            Self::G2 => "G2",
            Self::G3 => "G3",
        }
    }
}

/// Runtime carrier/driver executing a plugin under ADR-0002 §4.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PluginDriver {
    Skill,
    Mcp,
    Harness,
    Sidecar,
    Wasm,
    Builtin,
}

impl PluginDriver {
    /// Returns the canonical `snake_case` string representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Skill => "skill",
            Self::Mcp => "mcp",
            Self::Harness => "harness",
            Self::Sidecar => "sidecar",
            Self::Wasm => "wasm",
            Self::Builtin => "builtin",
        }
    }
}

/// Five canonical plugin capability slots defined by ADR-0002 §4.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PluginCapabilitySlot {
    Data,
    Tools,
    Agent,
    Memory,
    Ui,
}

impl PluginCapabilitySlot {
    /// Returns the canonical `snake_case` string representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Data => "data",
            Self::Tools => "tools",
            Self::Agent => "agent",
            Self::Memory => "memory",
            Self::Ui => "ui",
        }
    }
}

/// Controlled frontend UI mount slots defined by ADR-0002 §5, ADR-0004 §6 & ADR-0005 §2.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum UiSlot {
    ContextAction,
    FileRenderer,
    TableView,
    ChatArtifact,
    Inspector,
    StandalonePage,
    HomeWidget,
    WorkspaceNode,
    EditorEmbed,
}

impl UiSlot {
    /// Returns the canonical `snake_case` string representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::ContextAction => "context_action",
            Self::FileRenderer => "file_renderer",
            Self::TableView => "table_view",
            Self::ChatArtifact => "chat_artifact",
            Self::Inspector => "inspector",
            Self::StandalonePage => "standalone_page",
            Self::HomeWidget => "home_widget",
            Self::WorkspaceNode => "workspace_node",
            Self::EditorEmbed => "editor_embed",
        }
    }
}

/// Outbound network egress policy declared inside [`crate::manifest::PermissionsSpec`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum NetworkPolicy {
    None,
    Allowlist,
    Unrestricted,
}

impl NetworkPolicy {
    /// Returns the canonical `snake_case` string representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Allowlist => "allowlist",
            Self::Unrestricted => "unrestricted",
        }
    }
}

impl ManifestV2 {
    /// Resolves the effective [`PluginDriver`], falling back to `runtime.tier` / `runtime.transport`
    /// when legacy v2 manifests omit the explicit `driver` field.
    #[must_use]
    pub fn effective_driver(&self) -> PluginDriver {
        if let Some(driver) = self.driver {
            return driver;
        }
        match self.runtime.tier {
            RuntimeTier::Declarative => match self.runtime.transport {
                TransportType::StreamableHttp => PluginDriver::Mcp,
                _ => PluginDriver::Skill,
            },
            RuntimeTier::InProcess => match self.runtime.transport {
                TransportType::Builtin => PluginDriver::Builtin,
                _ => PluginDriver::Wasm,
            },
            RuntimeTier::Sidecar | RuntimeTier::Container => PluginDriver::Sidecar,
        }
    }

    /// Resolves the effective [`PluginGrade`], inferring a conservative default from
    /// [`Self::effective_driver`] when legacy v2 manifests omit `grade`.
    #[must_use]
    pub fn effective_grade(&self) -> PluginGrade {
        if let Some(grade) = self.grade {
            return grade;
        }
        match self.effective_driver() {
            PluginDriver::Skill | PluginDriver::Mcp => PluginGrade::G0,
            PluginDriver::Harness => PluginGrade::G3,
            PluginDriver::Sidecar | PluginDriver::Wasm | PluginDriver::Builtin => PluginGrade::G1,
        }
    }

    /// Resolves the effective [`NetworkPolicy`], deriving `Allowlist` when `egress_domains` is
    /// populated and `network` is omitted.
    #[must_use]
    pub fn effective_network_policy(&self) -> NetworkPolicy {
        if let Some(policy) = self.permissions.network {
            return policy;
        }
        if self.permissions.egress_domains.is_empty() {
            NetworkPolicy::None
        } else {
            NetworkPolicy::Allowlist
        }
    }
}

/// Validates ADR-0002 constitution invariants on a [`ManifestV2`].
pub fn validate_constitution(manifest: &ManifestV2) -> Result<(), AppError> {
    if manifest.permissions.network == Some(NetworkPolicy::None)
        && !manifest.permissions.egress_domains.is_empty()
    {
        return Err(AppError::BadRequest(
            "permissions.network='none' cannot be combined with non-empty permissions.egress_domains"
                .into(),
        ));
    }

    let driver = manifest.effective_driver();
    if manifest.grade == Some(PluginGrade::G0)
        && matches!(
            driver,
            PluginDriver::Sidecar | PluginDriver::Wasm | PluginDriver::Harness
        )
    {
        return Err(AppError::BadRequest(format!(
            "grade 'G0' is reserved for declarative/builtin plugins and cannot use driver '{}'",
            driver.as_str()
        )));
    }

    if manifest.grade == Some(PluginGrade::G1)
        && manifest.permissions.network == Some(NetworkPolicy::Unrestricted)
    {
        return Err(AppError::BadRequest(
            "grade 'G1' plugins cannot declare permissions.network='unrestricted'".into(),
        ));
    }

    if manifest.grade == Some(PluginGrade::G3) {
        let role = manifest.permissions.required_role.as_deref().map(str::trim);
        if !matches!(role, Some("admin" | "owner")) {
            return Err(AppError::BadRequest(
                "grade 'G3' infrastructure plugins require permissions.required_role to be 'admin' or 'owner'"
                    .into(),
            ));
        }
    }

    for pattern in &manifest.permissions.read {
        validate_permission_pattern("permissions.read", pattern)?;
    }

    for pattern in &manifest.permissions.write_via_hitl {
        validate_permission_pattern("permissions.write_via_hitl", pattern)?;
    }

    validate_depends_on(&manifest.id, &manifest.depends_on)?;

    Ok(())
}

/// Validates flat `depends_on` declarations without recursive plugin trees (ADR-0005 §2).
fn validate_depends_on(manifest_id: &str, depends_on: &[String]) -> Result<(), AppError> {
    if depends_on.len() > MAX_DEPENDS_ON {
        return Err(AppError::BadRequest(format!(
            "depends_on exceeds maximum of {MAX_DEPENDS_ON} entries"
        )));
    }

    let mut seen = HashSet::with_capacity(depends_on.len());
    for dep in depends_on {
        if dep.is_empty() || dep != dep.trim() || !is_valid_manifest_id(dep) {
            return Err(AppError::BadRequest(format!(
                "invalid depends_on plugin id '{dep}': must match ^[a-z0-9][a-z0-9._-]{{1,127}}$"
            )));
        }
        if dep.starts_with('.') || dep.ends_with('.') || dep.contains("..") || !dep.contains('.') {
            return Err(AppError::BadRequest(format!(
                "invalid depends_on plugin id '{dep}': must be a dot-namespaced plugin id (e.g. 'core.workspace')"
            )));
        }
        if dep == manifest_id {
            return Err(AppError::BadRequest(format!(
                "depends_on must not reference self ('{manifest_id}')"
            )));
        }
        if dep.starts_with("core.") && module_id_for_plugin(dep).is_none() {
            return Err(AppError::BadRequest(format!(
                "depends_on references unknown core plugin '{dep}'"
            )));
        }
        if !seen.insert(dep.as_str()) {
            return Err(AppError::BadRequest(format!(
                "duplicate depends_on plugin id '{dep}'"
            )));
        }
    }

    Ok(())
}

fn validate_permission_pattern(field: &str, pattern: &str) -> Result<(), AppError> {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(format!(
            "{field} must not contain blank entries"
        )));
    }
    if trimmed.contains("..") {
        return Err(AppError::BadRequest(format!(
            "{field} entry '{pattern}' must not contain '..' path traversal"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use fdbase_proto::serde_json::{self, json};

    use super::*;
    use crate::manifest::{
        MANIFEST_SCHEMA_VERSION_V2, PermissionsSpec, RuntimeSpec, RuntimeTier, TransportType,
    };

    fn base_manifest(tier: RuntimeTier, transport: TransportType) -> ManifestV2 {
        let mut name = HashMap::new();
        name.insert("en".to_string(), "Matrix Extractor".to_string());
        ManifestV2 {
            schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
            id: "ext.matrix-extractor".to_string(),
            slug: "matrix-extractor".to_string(),
            version: "1.0.0".to_string(),
            name,
            description: None,
            license: "Apache-2.0".to_string(),
            runtime: RuntimeSpec {
                tier,
                transport,
                endpoint: None,
                healthcheck: None,
                rpc_timeout_sec: None,
            },
            permissions: PermissionsSpec::default(),
            vault_secrets: Vec::new(),
            events: None,
            public_routes: Vec::new(),
            resources: None,
            capabilities: Vec::new(),
            tools: Vec::new(),
            grade: None,
            driver: None,
            capability_slots: Vec::new(),
            ui_slots: Vec::new(),
            widgets: Vec::new(),
            depends_on: Vec::new(),
        }
    }

    #[test]
    fn constitution_enums_serialize_and_deserialize_with_aliases()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(serde_json::to_string(&PluginGrade::G0)?, "\"G0\"");
        assert_eq!(serde_json::to_string(&PluginGrade::G3)?, "\"G3\"");
        assert_eq!(
            serde_json::from_str::<PluginGrade>("\"g1\"")?,
            PluginGrade::G1
        );
        assert_eq!(
            serde_json::from_str::<PluginGrade>("\"g2\"")?,
            PluginGrade::G2
        );

        assert_eq!(
            serde_json::to_string(&PluginDriver::Sidecar)?,
            "\"sidecar\""
        );
        assert_eq!(
            serde_json::to_string(&PluginCapabilitySlot::Memory)?,
            "\"memory\""
        );
        assert_eq!(
            serde_json::to_string(&UiSlot::StandalonePage)?,
            "\"standalone_page\""
        );
        assert_eq!(
            serde_json::to_string(&UiSlot::HomeWidget)?,
            "\"home_widget\""
        );
        assert_eq!(UiSlot::HomeWidget.as_str(), "home_widget");
        assert_eq!(
            serde_json::from_str::<UiSlot>("\"home_widget\"")?,
            UiSlot::HomeWidget
        );
        assert_eq!(
            serde_json::to_string(&UiSlot::WorkspaceNode)?,
            "\"workspace_node\""
        );
        assert_eq!(
            serde_json::to_string(&UiSlot::EditorEmbed)?,
            "\"editor_embed\""
        );
        assert_eq!(
            serde_json::from_str::<UiSlot>("\"workspace_node\"")?,
            UiSlot::WorkspaceNode
        );
        assert_eq!(
            serde_json::from_str::<UiSlot>("\"editor_embed\"")?,
            UiSlot::EditorEmbed
        );
        assert_eq!(UiSlot::WorkspaceNode.as_str(), "workspace_node");
        assert_eq!(UiSlot::EditorEmbed.as_str(), "editor_embed");
        assert_eq!(
            serde_json::to_string(&NetworkPolicy::Allowlist)?,
            "\"allowlist\""
        );
        Ok(())
    }

    #[test]
    fn legacy_manifest_without_constitution_fields_remains_valid_and_infers_defaults()
    -> Result<(), Box<dyn std::error::Error>> {
        let legacy_json = json!({
            "schema_version": "fdbase.ext/v2",
            "id": "com.fdbase.legacy-sidecar",
            "slug": "legacy-sidecar",
            "version": "1.0.0",
            "name": { "en": "Legacy Sidecar" },
            "license": "Apache-2.0",
            "runtime": {
                "tier": "sidecar",
                "transport": "reverse_ws"
            },
            "permissions": {
                "egress_domains": ["api.example.com"]
            }
        });
        let parsed: ManifestV2 = serde_json::from_value(legacy_json)?;
        parsed.validate()?;
        assert_eq!(parsed.grade, None);
        assert_eq!(parsed.driver, None);
        assert_eq!(parsed.effective_driver(), PluginDriver::Sidecar);
        assert_eq!(parsed.effective_grade(), PluginGrade::G1);
        assert_eq!(parsed.effective_network_policy(), NetworkPolicy::Allowlist);
        assert!(parsed.permissions.read.is_empty());
        assert!(parsed.permissions.write_via_hitl.is_empty());
        Ok(())
    }

    #[test]
    fn valid_constitution_manifests_pass_validation() -> Result<(), Box<dyn std::error::Error>> {
        let g1_raw = json!({
            "schema_version": "fdbase.ext/v2",
            "id": "ext.matrix-extractor",
            "slug": "matrix-extractor",
            "version": "1.0.0",
            "name": { "en": "Matrix Extractor" },
            "license": "Apache-2.0",
            "grade": "G1",
            "driver": "sidecar",
            "capabilitySlots": ["data", "ui"],
            "uiSlots": ["context_action", "chat_artifact", "inspector"],
            "runtime": {
                "tier": "sidecar",
                "transport": "reverse_ws"
            },
            "permissions": {
                "read": ["fdb://<space>/file/*"],
                "writeViaHitl": ["fdb://<space>/table/*"],
                "network": "none"
            }
        });
        let g1: ManifestV2 = serde_json::from_value(g1_raw)?;
        g1.validate()?;
        assert_eq!(g1.effective_grade(), PluginGrade::G1);
        assert_eq!(g1.effective_driver(), PluginDriver::Sidecar);
        assert_eq!(
            g1.capability_slots,
            vec![PluginCapabilitySlot::Data, PluginCapabilitySlot::Ui]
        );
        assert_eq!(
            g1.ui_slots,
            vec![
                UiSlot::ContextAction,
                UiSlot::ChatArtifact,
                UiSlot::Inspector
            ]
        );

        let mut g3 = base_manifest(RuntimeTier::Sidecar, TransportType::ReverseWs);
        g3.grade = Some(PluginGrade::G3);
        g3.driver = Some(PluginDriver::Harness);
        g3.permissions.required_role = Some("admin".to_string());
        g3.permissions.network = Some(NetworkPolicy::Unrestricted);
        g3.validate()?;

        let mut g0_skill = base_manifest(RuntimeTier::Declarative, TransportType::None);
        g0_skill.grade = Some(PluginGrade::G0);
        g0_skill.driver = Some(PluginDriver::Skill);
        g0_skill.validate()?;
        Ok(())
    }

    #[test]
    fn rejects_invalid_constitution_combinations() {
        // 1. network == none with non-empty egress_domains
        let mut m = base_manifest(RuntimeTier::Sidecar, TransportType::ReverseWs);
        m.permissions.network = Some(NetworkPolicy::None);
        m.permissions.egress_domains = vec!["api.example.com".to_string()];
        assert!(m.validate().is_err());

        // 2. G0 with Sidecar / Wasm / Harness driver
        for bad_driver in [
            PluginDriver::Sidecar,
            PluginDriver::Wasm,
            PluginDriver::Harness,
        ] {
            let mut m = base_manifest(RuntimeTier::Sidecar, TransportType::ReverseWs);
            m.grade = Some(PluginGrade::G0);
            m.driver = Some(bad_driver);
            assert!(
                m.validate().is_err(),
                "expected G0 with driver {} to be rejected",
                bad_driver.as_str()
            );
        }

        // 3. G1 with unrestricted network
        let mut m = base_manifest(RuntimeTier::Sidecar, TransportType::ReverseWs);
        m.grade = Some(PluginGrade::G1);
        m.permissions.network = Some(NetworkPolicy::Unrestricted);
        assert!(m.validate().is_err());

        // 4. G3 without admin or owner required_role
        for bad_role in [None, Some("member"), Some("viewer"), Some("")] {
            let mut m = base_manifest(RuntimeTier::Sidecar, TransportType::ReverseWs);
            m.grade = Some(PluginGrade::G3);
            m.driver = Some(PluginDriver::Harness);
            m.permissions.required_role = bad_role.map(str::to_string);
            assert!(
                m.validate().is_err(),
                "expected G3 with required_role={bad_role:?} to be rejected"
            );
        }

        // 5. Blank or path-traversal patterns in permissions.read and permissions.write_via_hitl
        for bad_pattern in ["", "   ", "fdb://<space>/../secret", "../etc/passwd"] {
            let mut m = base_manifest(RuntimeTier::Declarative, TransportType::None);
            m.permissions.read = vec![bad_pattern.to_string()];
            assert!(
                m.validate().is_err(),
                "expected permissions.read '{bad_pattern}' to be rejected"
            );

            let mut m2 = base_manifest(RuntimeTier::Declarative, TransportType::None);
            m2.permissions.write_via_hitl = vec![bad_pattern.to_string()];
            assert!(
                m2.validate().is_err(),
                "expected permissions.write_via_hitl '{bad_pattern}' to be rejected"
            );
        }
    }

    #[test]
    fn depends_on_validates_flat_workspace_dependencies_and_rejects_self_unknown_and_malformed_ids()
    -> Result<(), Box<dyn std::error::Error>> {
        let valid_json = json!({
            "schema_version": "fdbase.ext/v2",
            "id": "ext.videos",
            "slug": "videos",
            "version": "1.0.0",
            "name": { "en": "Videos", "zh-CN": "视频" },
            "license": "Apache-2.0",
            "grade": "G1",
            "driver": "sidecar",
            "dependsOn": ["core.workspace", "core.tables", "ext.media-core"],
            "capability_slots": ["data", "ui"],
            "ui_slots": ["workspace_node", "editor_embed"],
            "runtime": {
                "tier": "sidecar",
                "transport": "reverse_ws"
            }
        });
        let parsed: ManifestV2 = serde_json::from_value(valid_json)?;
        parsed.validate()?;
        assert_eq!(
            parsed.depends_on,
            vec!["core.workspace", "core.tables", "ext.media-core"]
        );
        assert_eq!(
            parsed.ui_slots,
            vec![UiSlot::WorkspaceNode, UiSlot::EditorEmbed]
        );

        // Self-dependency must be rejected.
        let mut self_dep = base_manifest(RuntimeTier::Sidecar, TransportType::ReverseWs);
        self_dep.depends_on = vec![self_dep.id.clone()];
        assert!(self_dep.validate().is_err());

        // Unknown core.* plugin IDs must be rejected.
        for unknown_core in ["core.nonexistent", "core.does_not_exist", "core.unknown"] {
            let mut m = base_manifest(RuntimeTier::Sidecar, TransportType::ReverseWs);
            m.depends_on = vec![unknown_core.to_string()];
            assert!(
                m.validate().is_err(),
                "expected unknown core plugin '{unknown_core}' to be rejected"
            );
        }

        // Malformed / un-namespaced / whitespace / duplicate IDs must be rejected.
        for bad_dep in [
            "",
            "   ",
            " core.workspace",
            "core.workspace ",
            "workspace",
            "Core.Workspace",
            "core..workspace",
            ".core.workspace",
            "core.workspace.",
            "ext/videos",
        ] {
            let mut m = base_manifest(RuntimeTier::Sidecar, TransportType::ReverseWs);
            m.depends_on = vec![bad_dep.to_string()];
            assert!(
                m.validate().is_err(),
                "expected malformed depends_on '{bad_dep}' to be rejected"
            );
        }

        let mut dup = base_manifest(RuntimeTier::Sidecar, TransportType::ReverseWs);
        dup.depends_on = vec!["core.workspace".to_string(), "core.workspace".to_string()];
        assert!(dup.validate().is_err());

        Ok(())
    }
}
