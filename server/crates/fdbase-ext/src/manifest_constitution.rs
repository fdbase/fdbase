//! ADR-0002 / ADR-0008 / ADR-0009 ManifestV2 plugin constitution re-exports and `AppError`
//! adapters backed by [`fdbase_ext_schema`] (SSOT, ADR-0013).

use fdbase_proto::AppError;

pub use fdbase_ext_schema::{
    MAX_DEPENDS_ON, ManifestV2, NetworkPolicy, PluginCapabilitySlot, PluginDriver, PluginGrade,
    UiSlot,
};

/// Validates ADR-0002 / ADR-0008 / ADR-0009 constitution invariants on a [`ManifestV2`].
pub fn validate_constitution(manifest: &ManifestV2) -> Result<(), AppError> {
    fdbase_ext_schema::validate_constitution(manifest).map_err(AppError::from)
}

/// Validates ADR-0008 two-layer `parent_plugin` declaration on a single manifest.
pub fn validate_parent_plugin(
    manifest_id: &str,
    parent_plugin: Option<&str>,
) -> Result<(), AppError> {
    fdbase_ext_schema::validate_parent_plugin(manifest_id, parent_plugin).map_err(AppError::from)
}

/// Validates strict two-layer (`depth <= 2`) `parent_plugin` relationships across a set of manifests.
pub fn validate_manifest_parent_hierarchy(manifests: &[&ManifestV2]) -> Result<(), AppError> {
    fdbase_ext_schema::validate_manifest_parent_hierarchy(manifests).map_err(AppError::from)
}
