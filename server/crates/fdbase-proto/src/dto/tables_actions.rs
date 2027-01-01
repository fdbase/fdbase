//! Extended Structured Table DTOs for Feishu Bitable 1:1 parity:
//! Button action execution, AI Auto-Fill, Public Form View submission, and BI scatter/wordcloud aggregation.

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

use super::tables::TableRecordView;
use crate::{FieldType, RecordId};

/// Aggregation execution mode for `POST /api/v1/tables/{id}/aggregate`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AggregateMode {
    #[default]
    Grouped,
    Wordcloud,
    Scatter,
}

/// Single `(x, y)` data point returned when `mode == "scatter"`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
pub struct AggregateScatterPoint {
    pub x: f64,
    pub y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Single token frequency bucket returned when `mode == "wordcloud"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AggregateWordFrequency {
    pub word: String,
    pub count: i64,
}

/// Request payload for `POST /api/v1/tables/{id}/records/{record_id}/button/{field_key}`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TriggerTableButtonRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<serde_json::Value>,
}

/// Response payload for `POST /api/v1/tables/{id}/records/{record_id}/button/{field_key}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct TriggerTableButtonResponse {
    pub ok: bool,
    pub action_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_code: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub record: Option<TableRecordView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Response payload for `POST /api/v1/tables/{id}/records/{record_id}/ai-fill/{field_key}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AiFillRecordResponse {
    pub record: TableRecordView,
    pub field_key: String,
    pub value: serde_json::Value,
}

/// Request payload for `POST /api/v1/tables/{id}/ai-fill/{field_key}` (max 50 records).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BatchAiFillRequest {
    pub record_ids: Vec<RecordId>,
}

/// Single failed row item in [`BatchAiFillResponse`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BatchAiFillFailure {
    pub record_id: RecordId,
    pub error: String,
}

/// Response payload for `POST /api/v1/tables/{id}/ai-fill/{field_key}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct BatchAiFillResponse {
    pub field_key: String,
    pub updated: Vec<TableRecordView>,
    pub failed: Vec<BatchAiFillFailure>,
}

/// Sanitized editable field metadata exposed by `GET /api/v1/shares/{token}/form`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PublicFormFieldView {
    pub key: String,
    pub name: String,
    pub field_type: FieldType,
    pub required: bool,
    pub options_json: serde_json::Value,
}

/// Sanitized public form definition returned by `GET /api/v1/shares/{token}/form`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PublicFormViewResponse {
    pub table_name: String,
    pub view_id: String,
    pub form_config: serde_json::Value,
    pub fields: Vec<PublicFormFieldView>,
}

/// Request payload for `POST /api/v1/shares/{token}/form`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PublicFormSubmitRequest {
    pub data: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub passcode: Option<String>,
}

/// Response payload for `POST /api/v1/shares/{token}/form`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PublicFormSubmitResponse {
    pub record_id: RecordId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_seq: Option<i64>,
    pub success_message: String,
}
