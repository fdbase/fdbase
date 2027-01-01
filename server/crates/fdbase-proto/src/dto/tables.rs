//! Structured multi-dimensional tables, typed fields, and records DTOs.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

pub use super::tables_actions::{
    AggregateMode, AggregateScatterPoint, AggregateWordFrequency, AiFillRecordResponse,
    BatchAiFillFailure, BatchAiFillRequest, BatchAiFillResponse, PublicFormFieldView,
    PublicFormSubmitRequest, PublicFormSubmitResponse, PublicFormViewResponse,
    TriggerTableButtonRequest, TriggerTableButtonResponse,
};
use crate::{FieldId, FieldType, OrgId, RecordId, SpaceId, TableId, UserId};

/// Visual presentation mode for a structured table view.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TableViewKind {
    Grid,
    Kanban,
    Calendar,
    Gallery,
    Gantt,
    Form,
    Dashboard,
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
    pub end_date_field: Option<String>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hierarchy_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_user_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden_fields: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field_widths: Option<BTreeMap<String, i32>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub form_config: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dashboard_config: Option<serde_json::Value>,
}

fn default_views_json() -> serde_json::Value {
    serde_json::Value::Array(Vec::new())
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
    #[serde(default = "default_views_json")]
    pub views_json: serde_json::Value,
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

/// Request payload for `PATCH /api/v1/tables/{id}/views` to persist saved view configs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateTableViewsRequest {
    pub views: serde_json::Value,
}

/// Response payload for `PATCH /api/v1/tables/{id}/views`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateTableViewsResponse {
    pub table_id: TableId,
    pub views: serde_json::Value,
}

const fn default_record_version() -> i64 {
    1
}

const fn is_false(value: &bool) -> bool {
    !*value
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
    #[serde(default = "default_record_version")]
    pub version: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_seq: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_record_id: Option<Uuid>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_record_id: Option<Uuid>,
}

/// Request payload to patch-merge validated cell values onto an existing record.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct UpdateRecordRequest {
    pub data: serde_json::Value,
    #[serde(default)]
    pub body_markdown: Option<String>,
    #[serde(default)]
    pub expected_version: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_record_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear_parent: Option<bool>,
}

/// Single record update entry inside [`BatchUpdateRecordsRequest`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BatchUpdateRecordItem {
    pub record_id: RecordId,
    pub data: serde_json::Value,
    #[serde(default)]
    pub body_markdown: Option<String>,
    #[serde(default)]
    pub expected_version: Option<i64>,
}

/// Request payload for atomic batch record updates (up to 500 rows per batch).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BatchUpdateRecordsRequest {
    pub records: Vec<BatchUpdateRecordItem>,
}

/// Result payload for an atomic batch record update operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BatchUpdateRecordsResponse {
    pub records: Vec<TableRecordView>,
}

/// Request payload for atomic batch record deletion (up to 500 rows per batch).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BatchDeleteRecordsRequest {
    pub record_ids: Vec<RecordId>,
}

/// Result summary for an atomic batch record deletion operation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BatchDeleteRecordsResponse {
    pub deleted: i64,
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
    #[serde(default, skip_serializing_if = "is_false")]
    pub truncated: bool,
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

/// Filter comparison operator for `POST /api/v1/tables/{id}/aggregate`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AggregateFilterOp {
    Eq,
    Neq,
    Gt,
    Gte,
    Lt,
    Lte,
    Contains,
}

/// Single filter predicate for table aggregation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AggregateFilter {
    pub field: String,
    pub op: AggregateFilterOp,
    pub value: serde_json::Value,
}

/// Time bucketing granularity for date/timestamp `group_by` columns.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AggregateTimeBucket {
    Day,
    Week,
    Month,
}

/// Grouping specification for table aggregation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AggregateGroupBy {
    pub field: String,
    #[serde(default)]
    pub time_bucket: Option<AggregateTimeBucket>,
}

/// Aggregation metric function.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AggregateMetricOp {
    Count,
    Sum,
    Avg,
    Min,
    Max,
}

/// Single metric definition inside `TableAggregateRequest`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AggregateMetric {
    pub alias: String,
    pub op: AggregateMetricOp,
    #[serde(default)]
    pub field: Option<String>,
}

/// Sort direction for aggregated rows.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AggregateSortDir {
    Asc,
    #[default]
    Desc,
}

/// Sort clause for aggregated rows (`by` matches a metric alias or `"group"`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AggregateSort {
    pub by: String,
    #[serde(default)]
    pub dir: Option<AggregateSortDir>,
}

/// Request payload for `POST /api/v1/tables/{id}/aggregate`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TableAggregateRequest {
    #[serde(default)]
    pub filters: Vec<AggregateFilter>,
    #[serde(default)]
    pub group_by: Option<AggregateGroupBy>,
    #[serde(default)]
    pub metrics: Vec<AggregateMetric>,
    #[serde(default)]
    pub sort: Option<AggregateSort>,
    #[serde(default)]
    pub limit: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<AggregateMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_field: Option<String>,
}

/// Single aggregated group row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TableAggregateRow {
    pub group: serde_json::Value,
    pub metrics: std::collections::BTreeMap<String, serde_json::Value>,
}

/// Response payload for `POST /api/v1/tables/{id}/aggregate`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct TableAggregateResponse {
    pub table_id: TableId,
    pub rows: Vec<TableAggregateRow>,
    pub total_groups: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scatter_points: Option<Vec<AggregateScatterPoint>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub word_frequencies: Option<Vec<AggregateWordFrequency>>,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn table_dtos_preserve_wire_defaults_dashboard_kind_version_and_truncated()
    -> Result<(), Box<dyn std::error::Error>> {
        // Dashboard view kind serializes/deserializes as snake_case
        let kind: TableViewKind = serde_json::from_value(json!("dashboard"))?;
        assert_eq!(kind, TableViewKind::Dashboard);
        assert_eq!(serde_json::to_value(kind)?, json!("dashboard"));

        // Older TableRecordView JSON without `version` defaults to 1
        let now = Utc::now();
        let rec: TableRecordView = serde_json::from_value(json!({
            "id": RecordId::new(),
            "table_id": TableId::new(),
            "space_id": SpaceId::new(),
            "data": { "title": "Legacy" },
            "created_by": null,
            "updated_by": null,
            "created_at": now,
            "updated_at": now
        }))?;
        assert_eq!(rec.version, 1);

        // UpdateRecordRequest omits expected_version cleanly
        let upd: UpdateRecordRequest = serde_json::from_value(json!({
            "data": { "title": "Updated" }
        }))?;
        assert_eq!(upd.expected_version, None);

        // QueryRecordsResponse omits `truncated` when false, includes when true
        let not_trunc = serde_json::to_value(QueryRecordsResponse {
            records: Vec::new(),
            total: 0,
            truncated: false,
        })?;
        assert!(not_trunc.get("truncated").is_none());

        let trunc = serde_json::to_value(QueryRecordsResponse {
            records: Vec::new(),
            total: 5000,
            truncated: true,
        })?;
        assert_eq!(trunc.get("truncated"), Some(&json!(true)));

        Ok(())
    }
}
