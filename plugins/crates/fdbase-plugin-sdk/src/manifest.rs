//! Canonical `fdbase-extension.json` v2 manifest schema and security validator.
//!
//! All schema types and validation invariants are re-exported from [`fdbase_ext_schema`]
//! (single SSOT shared with `fdbase-ext`, ADR-0013).

pub use fdbase_ext_schema::{
    EventHooksSpec, MANIFEST_SCHEMA_VERSION_V2, MAX_DEPENDS_ON, MAX_PUBLIC_ROUTES, ManifestV2,
    NetworkPolicy, PermissionsSpec, PgIsolationMode, PluginCapabilitySlot, PluginDriver,
    PluginGrade, PluginWidgetDecl, PluginWidgetQuickActions, ResourceQuotaSpec, RuntimeSpec,
    RuntimeTier, SchemaError, TransportType, UiSlot, VaultSecretDecl, validate_constitution,
    validate_egress_domain, validate_manifest_parent_hierarchy, validate_parent_plugin,
};

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::error::SdkError;

    #[test]
    fn sdk_uses_ssot_manifest_and_converts_schema_error_to_sdk_error()
    -> Result<(), Box<dyn std::error::Error>> {
        let raw = json!({
            "schemaVersion": "fdbase.ext/v2",
            "id": "ext.sample-sidecar",
            "slug": "sample-sidecar",
            "version": "1.0.0",
            "name": { "en": "Sample Sidecar" },
            "license": "Apache-2.0",
            "grade": "g1",
            "driver": "sidecar",
            "capabilitySlots": ["data", "tools", "ui"],
            "uiSlots": ["context_action", "home_widget", "workspace_node", "editor_embed"],
            "dependsOn": ["core.workspace"],
            "parentPlugin": "core.workspace",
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
        let parsed: ManifestV2 = serde_json::from_value(raw)?;
        parsed.validate().map_err(SdkError::from)?;
        assert_eq!(parsed.effective_grade(), PluginGrade::G1);
        assert_eq!(parsed.effective_driver(), PluginDriver::Sidecar);
        assert_eq!(UiSlot::ALL.len(), 9);

        let mut bad = parsed;
        bad.permissions.egress_domains = vec!["1.1.1.1".to_string()];
        let err = SdkError::from(
            bad.validate()
                .err()
                .ok_or("expected raw IP egress domain to fail")?,
        );
        assert!(matches!(err, SdkError::InvalidManifest(_)));
        Ok(())
    }
}
