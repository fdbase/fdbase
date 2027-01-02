//! Canonical `fdbase-extension.json` v2 manifest schema types, constitution enums,
//! widget declarations, and tool descriptors.

use std::collections::HashMap;
use std::fmt;
use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::validate::SchemaError;

/// Canonical schema version string for `fdbase-extension.json` v2 manifests.
pub const MANIFEST_SCHEMA_VERSION_V2: &str = "fdbase.ext/v2";

/// Hard upper bound on `public_routes` entries declared by a single extension.
pub const MAX_PUBLIC_ROUTES: usize = 32;

/// Hard upper bound on flat `depends_on` declarations in a single manifest.
pub const MAX_DEPENDS_ON: usize = 32;

/// Risk classification for an agent tool determining whether HITL approval is required.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum ToolRiskLevel {
    ReadOnly,
    WriteRequiresApproval,
}

impl ToolRiskLevel {
    /// Returns the canonical `snake_case` string representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::WriteRequiresApproval => "write_requires_approval",
        }
    }
}

impl fmt::Display for ToolRiskLevel {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for ToolRiskLevel {
    type Err = SchemaError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "read_only" => Ok(Self::ReadOnly),
            "write_requires_approval" => Ok(Self::WriteRequiresApproval),
            other => Err(SchemaError::InvalidManifest(format!(
                "invalid ToolRiskLevel value '{other}'"
            ))),
        }
    }
}

/// Static descriptor advertising a registered agent tool and its JSON parameter schema.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
pub struct ToolDescriptor {
    pub name: String,
    #[serde(default)]
    #[cfg_attr(feature = "utoipa", schema(required = true))]
    pub module_id: String,
    pub description: String,
    pub risk_level: ToolRiskLevel,
    pub parameters_schema: serde_json::Value,
}

/// Optional quick actions advertised on a plugin's home widget chrome (ADR-0004 §6).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
pub struct PluginWidgetQuickActions {
    #[serde(
        default,
        alias = "createCommand",
        skip_serializing_if = "Option::is_none"
    )]
    pub create_command: Option<String>,
    #[serde(default, alias = "openRoute", skip_serializing_if = "Option::is_none")]
    pub open_route: Option<String>,
}

fn default_widget_render_mode() -> String {
    "declarative".to_string()
}

fn default_widget_size() -> String {
    "1x1".to_string()
}

/// Declarative home widget contribution advertised by a plugin manifest (ADR-0004 §6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
pub struct PluginWidgetDecl {
    pub id: String,
    pub title: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<HashMap<String, String>>,
    #[serde(default = "default_widget_render_mode", alias = "renderMode")]
    pub render_mode: String,
    #[serde(default, alias = "supportedSizes")]
    pub supported_sizes: Vec<String>,
    #[serde(default = "default_widget_size", alias = "defaultSize")]
    pub default_size: String,
    #[serde(
        default,
        alias = "quickActions",
        skip_serializing_if = "Option::is_none"
    )]
    pub quick_actions: Option<PluginWidgetQuickActions>,
    #[serde(
        default,
        alias = "configSchema",
        skip_serializing_if = "Option::is_none"
    )]
    pub config_schema: Option<serde_json::Value>,
    #[serde(
        default,
        alias = "dataEndpoint",
        skip_serializing_if = "Option::is_none"
    )]
    pub data_endpoint: Option<String>,
}

/// Execution isolation tier of an FDBase extension.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum RuntimeTier {
    Declarative,
    InProcess,
    #[default]
    Sidecar,
    Container,
}

/// Wire/RPC transport binding for an FDBase extension.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum TransportType {
    #[default]
    None,
    Builtin,
    ReverseWs,
    HttpWebhook,
    StreamableHttp,
    UnixSocket,
    Container,
}

/// PostgreSQL storage isolation mode granted to an extension.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PgIsolationMode {
    #[default]
    None,
    ModuleNamespace,
    AppSchema,
    SeparateDb,
}

/// Four-tier plugin freedom and stability grade defined by ADR-0002 §5.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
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

/// Canonical plugin capability slots defined by ADR-0002 §4 and ADR-0009.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PluginCapabilitySlot {
    Data,
    Tools,
    Agent,
    Memory,
    Ui,
    ConnectTransport,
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
            Self::ConnectTransport => "connect_transport",
        }
    }
}

/// Controlled frontend UI mount slots defined by ADR-0002 §5, ADR-0004 §6 & ADR-0005 §2.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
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
    /// All 9 canonical UI mount slots in declaration order.
    pub const ALL: [Self; 9] = [
        Self::ContextAction,
        Self::FileRenderer,
        Self::TableView,
        Self::ChatArtifact,
        Self::Inspector,
        Self::StandalonePage,
        Self::HomeWidget,
        Self::WorkspaceNode,
        Self::EditorEmbed,
    ];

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

/// Outbound network egress policy declared inside [`PermissionsSpec`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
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

/// Runtime tier, transport, and healthcheck specification inside [`ManifestV2`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
pub struct RuntimeSpec {
    pub tier: RuntimeTier,
    #[serde(default)]
    pub transport: TransportType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub healthcheck: Option<String>,
    #[serde(
        default,
        alias = "rpcTimeoutSec",
        skip_serializing_if = "Option::is_none"
    )]
    pub rpc_timeout_sec: Option<u32>,
}

/// Vault v2 secret declaration required or optionally consumed by an extension.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
pub struct VaultSecretDecl {
    pub key: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Role, capability scope, and outbound network egress policy for an extension.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
pub struct PermissionsSpec {
    #[serde(
        default,
        alias = "requiredRole",
        skip_serializing_if = "Option::is_none"
    )]
    pub required_role: Option<String>,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default, alias = "egressDomains")]
    pub egress_domains: Vec<String>,
    #[serde(default)]
    pub read: Vec<String>,
    #[serde(default, alias = "writeViaHitl")]
    pub write_via_hitl: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<NetworkPolicy>,
}

/// Event subscription and emission declarations for an extension.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
pub struct EventHooksSpec {
    #[serde(default)]
    pub subscribes: Vec<String>,
    #[serde(default)]
    pub emits: Vec<String>,
}

/// Compute and lifecycle resource quotas for sidecar/container extensions.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
pub struct ResourceQuotaSpec {
    #[serde(default, alias = "cpuMillis", skip_serializing_if = "Option::is_none")]
    pub cpu_millis: Option<u32>,
    #[serde(default, alias = "memoryMib", skip_serializing_if = "Option::is_none")]
    pub memory_mib: Option<u32>,
    #[serde(default, alias = "maxPids", skip_serializing_if = "Option::is_none")]
    pub max_pids: Option<u32>,
    #[serde(
        default,
        alias = "idleTimeoutSec",
        skip_serializing_if = "Option::is_none"
    )]
    pub idle_timeout_sec: Option<u32>,
}

/// Canonical `fdbase-extension.json` v2 manifest descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "utoipa", derive(utoipa::ToSchema))]
pub struct ManifestV2 {
    #[serde(alias = "schemaVersion")]
    pub schema_version: String,
    pub id: String,
    pub slug: String,
    pub version: String,
    pub name: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<HashMap<String, String>>,
    pub license: String,
    pub runtime: RuntimeSpec,
    #[serde(default)]
    pub permissions: PermissionsSpec,
    #[serde(default, alias = "vaultSecrets")]
    pub vault_secrets: Vec<VaultSecretDecl>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub events: Option<EventHooksSpec>,
    #[serde(default, alias = "publicRoutes")]
    pub public_routes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resources: Option<ResourceQuotaSpec>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub tools: Vec<ToolDescriptor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grade: Option<PluginGrade>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver: Option<PluginDriver>,
    #[serde(
        default,
        alias = "capabilitySlots",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub capability_slots: Vec<PluginCapabilitySlot>,
    #[serde(default, alias = "uiSlots", skip_serializing_if = "Vec::is_empty")]
    pub ui_slots: Vec<UiSlot>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub widgets: Vec<PluginWidgetDecl>,
    #[serde(default, alias = "dependsOn", skip_serializing_if = "Vec::is_empty")]
    pub depends_on: Vec<String>,
    /// Optional ADR-0008 parent plugin ID (depth <= 2; must target a top-level container plugin
    /// such as `core.workspace`, `core.agent` / `core.chat`, or `core.connect`).
    #[serde(
        default,
        alias = "parentPlugin",
        skip_serializing_if = "Option::is_none"
    )]
    pub parent_plugin: Option<String>,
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
