//! Unified Knowledge Workspace (`core.workspace`) tree node DTOs (ADR-0005 Phase 1).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::ToSchema;

use crate::{OrgId, SpaceId, UserId, WorkspaceNodeId};

/// Distinguishes between an omitted JSON field (`None`), an explicit `null` (`Some(None)`),
/// and a concrete value (`Some(Some(v))`) for nullable PATCH fields.
fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

const fn default_cover_position() -> f64 {
    0.5
}

/// Thin tree skeleton node in `workspace_nodes` referencing a plugin-owned resource via `target_uri`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceNode {
    pub id: WorkspaceNodeId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub parent_id: Option<WorkspaceNodeId>,
    pub position: f64,
    pub provider_plugin: String,
    pub node_kind: String,
    pub target_uri: String,
    pub title_cache: String,
    pub icon: Option<String>,
    #[serde(default)]
    pub cover_url: Option<String>,
    #[serde(default = "default_cover_position")]
    pub cover_position: f64,
    pub is_pinned: bool,
    pub archived_at: Option<DateTime<Utc>>,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Response envelope returning ordered active workspace nodes for a space.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceNodeListResponse {
    pub nodes: Vec<WorkspaceNode>,
}

/// Request payload to create a workspace tree node inside a space.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct CreateWorkspaceNodeRequest {
    #[serde(default)]
    pub parent_id: Option<WorkspaceNodeId>,
    #[serde(default)]
    pub position: Option<f64>,
    pub provider_plugin: String,
    pub node_kind: String,
    pub target_uri: String,
    #[serde(default)]
    pub title_cache: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub cover_url: Option<String>,
    #[serde(default)]
    pub cover_position: Option<f64>,
}

/// Request payload to update a workspace node's placement, cached title/icon/cover, or pin state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct UpdateWorkspaceNodeRequest {
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<WorkspaceNodeId>, nullable = true)]
    pub parent_id: Option<Option<WorkspaceNodeId>>,
    #[serde(default)]
    pub position: Option<f64>,
    #[serde(default)]
    pub title_cache: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub icon: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    #[schema(value_type = Option<String>, nullable = true)]
    pub cover_url: Option<Option<String>>,
    #[serde(default)]
    pub cover_position: Option<f64>,
    #[serde(default)]
    pub is_pinned: Option<bool>,
}

/// Response returned after soft-archiving a workspace node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DeleteWorkspaceNodeResponse {
    pub deleted: bool,
}

/// Single node placement entry within a batch reorder request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceNodeReorderItem {
    pub id: WorkspaceNodeId,
    #[serde(default)]
    pub parent_id: Option<WorkspaceNodeId>,
    pub position: f64,
}

/// Request payload to atomically reorder and/or reparent workspace nodes within a space.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct ReorderWorkspaceNodesRequest {
    pub items: Vec<WorkspaceNodeReorderItem>,
}

/// Visual grouping of a creatable workspace node option in the `+` type picker.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceCreateOptionGroup {
    Core,
    Extension,
}

/// Creation workflow mode executed when the user selects a workspace node option.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceCreateMode {
    InstantPage,
    InstantTable,
    UploadFile,
    PluginResource,
}

/// Single creatable workspace node type discovered dynamically for a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceCreateNodeOption {
    pub provider_plugin: String,
    pub node_kind: String,
    pub group: WorkspaceCreateOptionGroup,
    pub create_mode: WorkspaceCreateMode,
    pub title_zh: String,
    pub title_en: String,
    pub description_zh: String,
    pub description_en: String,
    pub icon: String,
    pub supports_children: bool,
}

/// Starter Markdown page template offered inside empty workspace pages.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkspacePageTemplate {
    pub id: String,
    pub icon: String,
    pub title_zh: String,
    pub title_en: String,
    pub description_zh: String,
    pub description_en: String,
    pub suggested_title_zh: String,
    pub suggested_title_en: String,
    pub content_markdown: String,
}

/// Response returned by `GET /api/v1/spaces/{space_id}/workspace/create-options`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceCreateOptionsResponse {
    pub node_types: Vec<WorkspaceCreateNodeOption>,
    pub page_templates: Vec<WorkspacePageTemplate>,
}
