//! Canonical `fdbase-extension.json` v2 manifest schema and security validator.
//!
//! All schema types and validation logic are sourced from [`fdbase_ext_schema`] (SSOT, ADR-0013).

pub use fdbase_ext_schema::{
    EventHooksSpec, MANIFEST_SCHEMA_VERSION_V2, MAX_DEPENDS_ON, MAX_PUBLIC_ROUTES, ManifestV2,
    NetworkPolicy, PermissionsSpec, PgIsolationMode, PluginCapabilitySlot, PluginDriver,
    PluginGrade, PluginWidgetDecl, PluginWidgetQuickActions, ResourceQuotaSpec, RuntimeSpec,
    RuntimeTier, SchemaError, TransportType, UiSlot, VaultSecretDecl, validate_egress_domain,
};

pub use crate::manifest_constitution::{
    validate_constitution, validate_manifest_parent_hierarchy, validate_parent_plugin,
};

#[cfg(test)]
#[path = "manifest_test.rs"]
mod security_tests;
