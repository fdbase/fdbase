//! Ontology (`core.ontology`) DTOs: Object Types, Link Types, Kinetic Action Types,
//! Object/Link instances, Action Runs, and explicit OSP/PSP security policy schemas.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    ApprovalId, ApprovalRiskLevel, OntologyActionRunId, OntologyActionStatus, OntologyActionTypeId,
    OntologyLinkId, OntologyLinkTypeId, OntologyObjectId, OntologyObjectTypeId,
    OntologyPspMaskKind, OrgId, SpaceId, UserId,
};

/// Property-level Security Policy (PSP) rule governing field visibility and masking.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OntologyPspRule {
    #[serde(default)]
    pub allowed_roles: Vec<String>,
    pub mask_kind: OntologyPspMaskKind,
    pub mask_replacement: Option<String>,
}

/// Schema specification for a single property on an ontology object type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OntologyPropertySpec {
    pub key: String,
    pub name: String,
    pub prop_type: String,
    #[serde(default)]
    pub required: bool,
    pub psp: Option<OntologyPspRule>,
}

/// Object-level Security Policy (OSP) rule governing row visibility and owner scoping.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OntologyOspRule {
    #[serde(default)]
    pub allowed_roles: Vec<String>,
    #[serde(default)]
    pub restrict_to_owner_for_roles: Vec<String>,
    pub owner_field: Option<String>,
}

/// Summary of an ontology object type definition and its OSP/PSP security policies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OntologyObjectTypeSummary {
    pub id: OntologyObjectTypeId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub api_name: String,
    pub display_name: String,
    pub description: String,
    pub primary_key_field: String,
    pub properties: Vec<OntologyPropertySpec>,
    pub osp_policy: OntologyOspRule,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create an ontology object type in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateOntologyObjectTypeRequest {
    pub space_id: SpaceId,
    pub api_name: String,
    pub display_name: String,
    pub description: Option<String>,
    pub primary_key_field: Option<String>,
    #[serde(default)]
    pub properties: Vec<OntologyPropertySpec>,
    pub osp_policy: Option<OntologyOspRule>,
}

/// Request payload to update an ontology object type definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateOntologyObjectTypeRequest {
    pub display_name: Option<String>,
    pub description: Option<String>,
    pub properties: Option<Vec<OntologyPropertySpec>>,
    pub osp_policy: Option<OntologyOspRule>,
}

/// Summary of a typed relationship (link type) between two ontology object types.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OntologyLinkTypeSummary {
    pub id: OntologyLinkTypeId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub api_name: String,
    pub display_name: String,
    pub source_type_id: OntologyObjectTypeId,
    pub target_type_id: OntologyObjectTypeId,
    pub cardinality: String,
    pub created_at: DateTime<Utc>,
}

/// Request payload to define a new link type between source and target object types.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateOntologyLinkTypeRequest {
    pub space_id: SpaceId,
    pub api_name: String,
    pub display_name: String,
    pub source_type_id: OntologyObjectTypeId,
    pub target_type_id: OntologyObjectTypeId,
    pub cardinality: Option<String>,
}

/// Summary of a kinetic action type operating on an ontology object type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OntologyActionTypeSummary {
    pub id: OntologyActionTypeId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub api_name: String,
    pub display_name: String,
    pub description: String,
    pub target_type_id: OntologyObjectTypeId,
    pub requires_approval: bool,
    pub risk_level: ApprovalRiskLevel,
    pub allowed_roles: Vec<String>,
    pub allowed_patch_fields: Vec<String>,
    pub created_at: DateTime<Utc>,
}

/// Request payload to define a new kinetic action type.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateOntologyActionTypeRequest {
    pub space_id: SpaceId,
    pub api_name: String,
    pub display_name: String,
    pub description: Option<String>,
    pub target_type_id: OntologyObjectTypeId,
    pub requires_approval: Option<bool>,
    pub risk_level: Option<ApprovalRiskLevel>,
    pub allowed_roles: Option<Vec<String>>,
    pub allowed_patch_fields: Option<Vec<String>>,
}

/// Policy-projected summary of an ontology object instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OntologyObjectSummary {
    pub id: OntologyObjectId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub object_type_id: OntologyObjectTypeId,
    pub object_type_api_name: String,
    pub external_key: String,
    pub title: String,
    pub owner_user_id: Option<UserId>,
    pub properties: serde_json::Value,
    #[serde(default)]
    pub masked_fields: Vec<String>,
    #[serde(default)]
    pub hidden_fields: Vec<String>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to create an ontology object instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateOntologyObjectRequest {
    pub space_id: SpaceId,
    pub object_type_id: OntologyObjectTypeId,
    pub external_key: Option<String>,
    pub title: String,
    pub owner_user_id: Option<UserId>,
    pub properties: serde_json::Value,
}

/// Request payload to update an ontology object instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateOntologyObjectRequest {
    pub title: Option<String>,
    pub owner_user_id: Option<UserId>,
    pub properties: Option<serde_json::Value>,
}

/// Request payload to query ontology objects with optional type and text filters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct QueryOntologyObjectsRequest {
    pub space_id: SpaceId,
    pub object_type_id: Option<OntologyObjectTypeId>,
    pub object_type_api_name: Option<String>,
    pub q: Option<String>,
    pub limit: Option<usize>,
}

/// Policy-enforced query response for ontology object instances.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct QueryOntologyObjectsResponse {
    pub objects: Vec<OntologyObjectSummary>,
    pub total: usize,
    pub policy_applied: bool,
}

/// Summary of an instantiated link between two ontology objects.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OntologyLinkSummary {
    pub id: OntologyLinkId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub link_type_id: OntologyLinkTypeId,
    pub source_object_id: OntologyObjectId,
    pub target_object_id: OntologyObjectId,
    pub metadata_json: serde_json::Value,
    pub created_at: DateTime<Utc>,
}

/// Request payload to create a link instance between two ontology objects.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateOntologyLinkRequest {
    pub space_id: SpaceId,
    pub link_type_id: OntologyLinkTypeId,
    pub source_object_id: OntologyObjectId,
    pub target_object_id: OntologyObjectId,
    pub metadata_json: Option<serde_json::Value>,
}

/// Request payload to execute a kinetic action against a target ontology object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ExecuteOntologyActionRequest {
    pub target_object_id: OntologyObjectId,
    pub params_json: serde_json::Value,
    pub note: Option<String>,
}

/// Execution record of a kinetic ontology action run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct OntologyActionRunSummary {
    pub id: OntologyActionRunId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub action_type_id: OntologyActionTypeId,
    pub target_object_id: OntologyObjectId,
    pub status: OntologyActionStatus,
    pub params_json: serde_json::Value,
    pub result_json: serde_json::Value,
    pub approval_id: Option<ApprovalId>,
    pub requested_by: UserId,
    pub error_message: Option<String>,
    pub created_at: DateTime<Utc>,
    pub executed_at: Option<DateTime<Utc>>,
}
