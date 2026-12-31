//! Fitout & RFC 7396 Overlay DTOs: template/theme/fitout manifests, installs, L4/L5 overlay
//! patches, upgrade reports, and revision history.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    FitoutAssetKind, FitoutInstallId, FitoutInstallStatus, OrgId, OverlayLayerKind,
    OverlayRevisionId, SpaceId,
};

/// Declarative manifest specification for an importable template, theme, or fitout pack.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FitoutManifestSpec {
    pub pack_id: String,
    pub name: String,
    pub version: String,
    pub asset_kind: FitoutAssetKind,
    #[serde(default)]
    pub requires_plugins: Vec<String>,
    #[serde(default)]
    pub theme_tokens: BTreeMap<String, String>,
    #[serde(default)]
    pub config_json: serde_json::Value,
}

/// Public summary of a space-scoped fitout installation and its merged effective configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FitoutInstallSummary {
    pub id: FitoutInstallId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub pack_id: String,
    pub pack_name: String,
    pub version: String,
    pub asset_kind: FitoutAssetKind,
    pub status: FitoutInstallStatus,
    pub effective_json: serde_json::Value,
    pub l5_custom_keys: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to import and install a fitout manifest into a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ImportFitoutRequest {
    pub space_id: SpaceId,
    pub manifest: FitoutManifestSpec,
}

/// Request payload to apply an RFC 7396 merge patch at the L4 vendor or L5 tenant overlay layer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ApplyOverlayPatchRequest {
    pub layer: OverlayLayerKind,
    pub version_tag: String,
    pub patch_json: serde_json::Value,
}

/// Result returned when upgrading or re-merging an overlay installation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OverlayUpgradeResult {
    pub install: FitoutInstallSummary,
    pub version_before: String,
    pub version_after: String,
    pub vendor_keys_applied: Vec<String>,
    pub tenant_l5_keys_preserved: Vec<String>,
}

/// Persisted revision entry for an L4 vendor or L5 tenant RFC 7396 overlay patch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OverlayRevisionSummary {
    pub id: OverlayRevisionId,
    pub install_id: FitoutInstallId,
    pub layer: OverlayLayerKind,
    pub version_tag: String,
    pub patch_json: serde_json::Value,
    pub created_at: DateTime<Utc>,
}
