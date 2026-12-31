//! Structured multi-dimensional tables, typed fields, and records DTOs.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{FieldId, FieldType, OrgId, RecordId, SpaceId, TableId, UserId};

/// Visual presentation mode for a structured table view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TableViewKind {
    Grid,
    Kanban,
    Calendar,
    Gallery,
}

/// Persisted multi-view configuration on a structured table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TableViewConfig {
    pub id: String,
    pub name: String,
    pub kind: TableViewKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_by_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cover_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filter_value: Option<String>,
}

/// Summary view of a structured data table within a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TableSummary {
    pub id: TableId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub slug: String,
    pub name: String,
    pub description: String,
    pub icon: String,
    #[serde(default)]
    pub views: Vec<TableViewConfig>,
    pub record_count: i64,
    pub field_count: i64,
    pub created_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Full structured table metadata paired with its ordered field schema.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TableDetail {
    pub table: TableSummary,
    pub fields: Vec<TableFieldView>,
}

/// Single typed column/field definition belonging to a structured table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TableFieldView {
    pub id: FieldId,
    pub table_id: TableId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub key: String,
    pub name: String,
    pub field_type: FieldType,
    pub required: bool,
    pub options_json: serde_json::Value,
    pub position: i32,
    pub width_px: i32,
    pub created_at: DateTime<Utc>,
}

/// Request payload to create a new typed field on a table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateFieldRequest {
    pub key: Option<String>,
    pub name: String,
    pub field_type: FieldType,
    pub required: Option<bool>,
    pub options_json: Option<serde_json::Value>,
    pub position: Option<i32>,
    pub width_px: Option<i32>,
}

/// Request payload to update an existing field's label, constraints, options, order, or width.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateFieldRequest {
    pub name: Option<String>,
    pub field_type: Option<FieldType>,
    pub required: Option<bool>,
    pub options_json: Option<serde_json::Value>,
    pub position: Option<i32>,
    pub width_px: Option<i32>,
}

/// Request payload to create a new structured table in a space.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateTableRequest {
    pub space_id: SpaceId,
    pub name: String,
    pub description: Option<String>,
    pub icon: Option<String>,
    pub fields: Option<Vec<CreateFieldRequest>>,
    #[serde(default)]
    pub views: Option<Vec<TableViewConfig>>,
}

/// Request payload to update a structured table's metadata.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateTableRequest {
    pub name: Option<String>,
    pub description: Option<String>,
    pub icon: Option<String>,
    #[serde(default)]
    pub views: Option<Vec<TableViewConfig>>,
}

/// Single persisted record (row) in a structured table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TableRecordView {
    pub id: RecordId,
    pub table_id: TableId,
    pub space_id: SpaceId,
    pub data: serde_json::Value,
    #[serde(default)]
    pub body_markdown: String,
    pub created_by: Option<UserId>,
    pub updated_by: Option<UserId>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

/// Request payload to insert a single validated record into a table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CreateRecordRequest {
    pub data: serde_json::Value,
    #[serde(default)]
    pub body_markdown: Option<String>,
}

/// Request payload to patch-merge validated cell values onto an existing record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateRecordRequest {
    pub data: serde_json::Value,
    #[serde(default)]
    pub body_markdown: Option<String>,
}

/// Lossless Obsidian-compatible Markdown + YAML Frontmatter projection for a single table record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RecordMarkdownProjection {
    pub record_id: RecordId,
    pub filename: String,
    pub source_uri: String,
    pub markdown: String,
}

/// Lossless Obsidian Markdown + YAML Frontmatter export bundle for an entire table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TableObsidianExportResponse {
    pub table_id: TableId,
    pub table_slug: String,
    pub table_name: String,
    pub files: Vec<RecordMarkdownProjection>,
}

/// Query parameters for searching, filtering, sorting, and paginating table records.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct QueryRecordsRequest {
    pub q: Option<String>,
    pub filter_field: Option<String>,
    pub filter_value: Option<String>,
    pub sort_field: Option<String>,
    pub sort_dir: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

/// Paginated response for querying table records.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct QueryRecordsResponse {
    pub records: Vec<TableRecordView>,
    pub total: i64,
}

/// Request payload for atomic bulk record import (up to 500 rows per batch).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BulkImportRecordsRequest {
    pub records: Vec<serde_json::Value>,
}

/// Result summary for a bulk record import operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BulkImportRecordsResponse {
    pub inserted: i64,
}
