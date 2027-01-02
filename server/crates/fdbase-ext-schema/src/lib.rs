//! Single-source-of-truth (SSOT) extension manifest schema and constitution validator
//! shared by `fdbase-proto`, `fdbase-ext`, and `fdbase-plugin-sdk` (ADR-0013).

pub mod types;
pub mod validate;

pub use types::{
    EventHooksSpec, MANIFEST_SCHEMA_VERSION_V2, MAX_DEPENDS_ON, MAX_PUBLIC_ROUTES, ManifestV2,
    NetworkPolicy, PermissionsSpec, PgIsolationMode, PluginCapabilitySlot, PluginDriver,
    PluginGrade, PluginWidgetDecl, PluginWidgetQuickActions, ResourceQuotaSpec, RuntimeSpec,
    RuntimeTier, ToolDescriptor, ToolRiskLevel, TransportType, UiSlot, VaultSecretDecl,
};
pub use validate::{
    CORE_CONNECT_PLUGIN_ID, MAX_CPU_MILLIS, MAX_IDLE_TIMEOUT_SEC, MAX_MEMORY_MIB, MAX_PIDS,
    SchemaError, is_valid_manifest_id, validate_constitution, validate_egress_domain,
    validate_manifest_parent_hierarchy, validate_parent_plugin,
};
