//! Single-source-of-truth (SSOT) extension manifest schema, `WhenEvaluator`, and constitution
//! validator shared by `fdbase-proto`, `fdbase-ext`, and `fdbase-plugin-sdk` (ADR-0013).

pub mod semver;
pub mod types;
pub mod v3;
pub mod validate;
pub mod when;

pub use semver::{SemVer, SemVerRange};
pub use types::{
    EventHooksSpec, MANIFEST_SCHEMA_VERSION_V2, MAX_DEPENDS_ON, MAX_PUBLIC_ROUTES, ManifestV2,
    NetworkPolicy, PermissionsSpec, PgIsolationMode, PluginCapabilitySlot, PluginDriver,
    PluginGrade, PluginWidgetDecl, PluginWidgetQuickActions, ResourceQuotaSpec, RuntimeSpec,
    RuntimeTier, ToolDescriptor, ToolRiskLevel, TransportType, UiSlot, VaultSecretDecl,
};
pub use v3::{
    ChatParticipantContribution, CommandContribution, ContributesSpec, EditorEmbedContribution,
    EnginesSpec, HostApisSpec, HostLlmSlotDecl, HostLocksSpec, HostPublicRoutesSpec,
    HostStorageSpec, MANIFEST_SCHEMA_VERSION_V3, MAX_ACTIVATION_EVENTS, MAX_EXTENSION_PACK,
    MAX_OPTIONAL_DEPENDS_ON, ManifestAny, ManifestV3, MenuContribution, PublicRouteContribution,
    StandalonePageContribution, ViewContribution, WorkspaceNodeContribution,
};
pub use validate::{
    CORE_CONNECT_PLUGIN_ID, MAX_CPU_MILLIS, MAX_IDLE_TIMEOUT_SEC, MAX_MEMORY_MIB, MAX_PIDS,
    SchemaError, is_valid_manifest_id, normalize_core_plugin_id, validate_constitution,
    validate_egress_domain, validate_manifest_parent_hierarchy, validate_parent_plugin,
};
pub use when::{
    MAX_WHEN_ARRAY_ITEMS, MAX_WHEN_DEPTH, MAX_WHEN_EXPR_LENGTH, MAX_WHEN_TOKENS, WhenContext,
    WhenError, WhenErrorCode, WhenEvaluator, WhenExpr, WhenValue,
};
