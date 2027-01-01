//! Strong typed field schema validation and serialization (`W20`).
//!
//! 100% backward compatible with PostgreSQL `table_fields.field_type` (`FieldType`):
//! extended strong types (`date_range`, `member`, `relation`, `rollup`, `formula`) are declared
//! via `options_json.semantic_type` or `options_json.kind`, while `multi_select` supports both
//! rich `{ label, color }` options and legacy string `choices` / `options` arrays.

use std::fmt;
use std::str::FromStr;

use fdbase_proto::dto::tables::TableFieldView;
use fdbase_proto::{AppError, FieldType};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::formula::validate_formula_syntax;
pub use crate::rollup::{
    RollupAgg, RollupOptions, compute_rollup, enrich_records_computed_fields, extract_relation_ids,
    parse_rollup_options,
};

/// Unified field kind covering both legacy base [`FieldType`] variants and W20 strong field types.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StrongFieldType {
    Text,
    Number,
    Boolean,
    Date,
    Select,
    MultiSelect,
    Url,
    Email,
    DateRange,
    Member,
    Relation,
    Rollup,
    Formula,
}

impl StrongFieldType {
    /// Returns the canonical `snake_case` identifier for this strong field type.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Number => "number",
            Self::Boolean => "boolean",
            Self::Date => "date",
            Self::Select => "select",
            Self::MultiSelect => "multi_select",
            Self::Url => "url",
            Self::Email => "email",
            Self::DateRange => "date_range",
            Self::Member => "member",
            Self::Relation => "relation",
            Self::Rollup => "rollup",
            Self::Formula => "formula",
        }
    }

    /// Maps a [`StrongFieldType`] onto its backward-compatible PG17 storage [`FieldType`].
    #[must_use]
    pub const fn to_storage_field_type(self) -> FieldType {
        match self {
            Self::Text | Self::Member | Self::Relation | Self::Rollup | Self::Formula => {
                FieldType::Text
            }
            Self::Number => FieldType::Number,
            Self::Boolean => FieldType::Boolean,
            Self::Date | Self::DateRange => FieldType::Date,
            Self::Select => FieldType::Select,
            Self::MultiSelect => FieldType::MultiSelect,
            Self::Url => FieldType::Url,
            Self::Email => FieldType::Email,
        }
    }

    /// Resolves the effective [`StrongFieldType`] from a storage [`FieldType`] and `options_json`.
    #[must_use]
    pub fn resolve(field_type: FieldType, options_json: &Value) -> Self {
        let semantic = options_json
            .get("semantic_type")
            .or_else(|| options_json.get("kind"))
            .and_then(Value::as_str)
            .map(str::trim);

        if let Some(raw) = semantic
            && let Ok(parsed) = raw.parse::<Self>()
        {
            return parsed;
        }

        if options_json.get("expression").is_some() {
            return Self::Formula;
        }
        if options_json.get("relation_field").is_some() && options_json.get("agg").is_some() {
            return Self::Rollup;
        }
        if options_json.get("target_table_id").is_some()
            || options_json.get("relation_target").is_some()
        {
            return Self::Relation;
        }

        Self::from(field_type)
    }

    /// Resolves the effective [`StrongFieldType`] for a [`TableFieldView`].
    #[must_use]
    pub fn from_field(field: &TableFieldView) -> Self {
        Self::resolve(field.field_type, &field.options_json)
    }

    /// Returns `true` for dynamically computed fields (`rollup` and `formula`).
    #[must_use]
    pub const fn is_computed(self) -> bool {
        matches!(self, Self::Rollup | Self::Formula)
    }
}

impl From<FieldType> for StrongFieldType {
    fn from(value: FieldType) -> Self {
        match value {
            FieldType::Text => Self::Text,
            FieldType::Number => Self::Number,
            FieldType::Boolean => Self::Boolean,
            FieldType::Date => Self::Date,
            FieldType::Select => Self::Select,
            FieldType::MultiSelect => Self::MultiSelect,
            FieldType::Url => Self::Url,
            FieldType::Email => Self::Email,
        }
    }
}

impl fmt::Display for StrongFieldType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for StrongFieldType {
    type Err = AppError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "text" => Ok(Self::Text),
            "number" => Ok(Self::Number),
            "boolean" | "checkbox" => Ok(Self::Boolean),
            "date" => Ok(Self::Date),
            "select" | "single_select" => Ok(Self::Select),
            "multi_select" => Ok(Self::MultiSelect),
            "url" => Ok(Self::Url),
            "email" => Ok(Self::Email),
            "date_range" => Ok(Self::DateRange),
            "member" | "person" => Ok(Self::Member),
            "relation" => Ok(Self::Relation),
            "rollup" => Ok(Self::Rollup),
            "formula" => Ok(Self::Formula),
            other => Err(AppError::BadRequest(format!(
                "unsupported field type '{other}'"
            ))),
        }
    }
}

/// Option entry for `select` / `multi_select` fields with optional color token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SelectOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
}

/// Cell payload for `date_range` fields (`start`, optional `end`, optional `reminder_at`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DateRangeValue {
    pub start: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reminder_at: Option<String>,
}

/// Schema configuration for `relation` fields in `options_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelationOptions {
    pub target_table_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multiple: Option<bool>,
}

/// Schema configuration for `formula` fields in `options_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FormulaOptions {
    pub expression: String,
}

// ============================================================================
// Options Schema Validation & Extraction
// ============================================================================

/// Validates field `options_json` metadata for both base and extended strong field types.
pub fn validate_field_options(field_type: FieldType, options_json: &Value) -> Result<(), AppError> {
    let Some(obj) = options_json.as_object() else {
        return Err(AppError::BadRequest(
            "field options_json must be a JSON object".into(),
        ));
    };

    if let Some(raw_semantic) = obj.get("semantic_type").or_else(|| obj.get("kind")) {
        let s = raw_semantic.as_str().ok_or_else(|| {
            AppError::BadRequest("options_json semantic_type/kind must be a string".into())
        })?;
        let _ = s.parse::<StrongFieldType>()?;
    }

    match StrongFieldType::resolve(field_type, options_json) {
        StrongFieldType::Select | StrongFieldType::MultiSelect => validate_select_options(obj)?,
        StrongFieldType::DateRange => validate_date_range_options(obj)?,
        StrongFieldType::Member => {
            if let Some(v) = obj.get("multiple")
                && !v.is_boolean()
            {
                return Err(AppError::BadRequest(
                    "member options_json.multiple must be a boolean".into(),
                ));
            }
        }
        StrongFieldType::Relation => validate_relation_options(obj)?,
        StrongFieldType::Rollup => {
            let _ = parse_rollup_options(options_json)?;
        }
        StrongFieldType::Formula => {
            let parsed = parse_formula_options(options_json)?;
            validate_formula_syntax(&parsed.expression)?;
        }
        StrongFieldType::Text
        | StrongFieldType::Number
        | StrongFieldType::Boolean
        | StrongFieldType::Date
        | StrongFieldType::Url
        | StrongFieldType::Email => {}
    }

    Ok(())
}

/// Extracts typed [`SelectOption`] entries from `options_json` (supports `options: [{label, color}]`,
/// `options: ["..."]`, and legacy `choices: ["..."]`).
#[must_use]
pub fn extract_select_options(options_json: &Value) -> Vec<SelectOption> {
    let mut out = Vec::new();
    if let Some(arr) = options_json.get("options").and_then(Value::as_array) {
        for item in arr {
            if let Some(s) = item.as_str() {
                if !s.trim().is_empty() {
                    out.push(SelectOption {
                        label: s.to_string(),
                        color: None,
                    });
                }
            } else if let Some(obj) = item.as_object()
                && let Some(label) = obj.get("label").and_then(Value::as_str)
                && !label.trim().is_empty()
            {
                let color = obj
                    .get("color")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|c| !c.is_empty())
                    .map(str::to_string);
                out.push(SelectOption {
                    label: label.to_string(),
                    color,
                });
            }
        }
    }
    if out.is_empty()
        && let Some(arr) = options_json.get("choices").and_then(Value::as_array)
    {
        for item in arr {
            if let Some(s) = item.as_str()
                && !s.trim().is_empty()
            {
                out.push(SelectOption {
                    label: s.to_string(),
                    color: None,
                });
            }
        }
    }
    out
}

/// Extracts [`RelationOptions`] when `target_table_id` (or legacy `relation_target`) is configured.
#[must_use]
pub fn parse_relation_options(options_json: &Value) -> Option<RelationOptions> {
    let obj = options_json.as_object()?;
    let target_table_id = obj
        .get("target_table_id")
        .or_else(|| obj.get("relation_target"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let display_field = obj
        .get("display_field")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let multiple = obj.get("multiple").and_then(Value::as_bool);
    Some(RelationOptions {
        target_table_id,
        display_field,
        multiple,
    })
}

/// Parses and validates [`FormulaOptions`] from `options_json`.
pub fn parse_formula_options(options_json: &Value) -> Result<FormulaOptions, AppError> {
    let Some(obj) = options_json.as_object() else {
        return Err(AppError::BadRequest(
            "formula options_json must be an object".into(),
        ));
    };
    let expression = obj
        .get("expression")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("formula field requires non-empty options_json.expression".into())
        })?
        .to_string();
    Ok(FormulaOptions { expression })
}

fn validate_date_range_options(obj: &Map<String, Value>) -> Result<(), AppError> {
    if let Some(v) = obj.get("include_time")
        && !v.is_boolean()
    {
        return Err(AppError::BadRequest(
            "date_range options_json.include_time must be a boolean".into(),
        ));
    }
    if let Some(v) = obj.get("reminder_at")
        && !v.is_null()
        && !v.is_string()
    {
        return Err(AppError::BadRequest(
            "date_range options_json.reminder_at must be a string".into(),
        ));
    }
    Ok(())
}

fn validate_select_options(obj: &Map<String, Value>) -> Result<(), AppError> {
    if let Some(opts) = obj.get("options") {
        let Some(arr) = opts.as_array() else {
            return Err(AppError::BadRequest(
                "options_json.options must be an array".into(),
            ));
        };
        for item in arr {
            if let Some(s) = item.as_str() {
                if s.trim().is_empty() {
                    return Err(AppError::BadRequest(
                        "select option label must not be empty".into(),
                    ));
                }
            } else if let Some(entry) = item.as_object() {
                let _ = entry
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| {
                        AppError::BadRequest(
                            "select option object requires non-empty string 'label'".into(),
                        )
                    })?;
                if let Some(color) = entry.get("color")
                    && !color.is_null()
                    && color.as_str().map(str::trim).is_none_or(str::is_empty)
                {
                    return Err(AppError::BadRequest(
                        "select option 'color' must be a non-empty string".into(),
                    ));
                }
            } else {
                return Err(AppError::BadRequest(
                    "select option must be a string or { label, color? } object".into(),
                ));
            }
        }
    }
    if let Some(choices) = obj.get("choices") {
        let Some(arr) = choices.as_array() else {
            return Err(AppError::BadRequest(
                "options_json.choices must be an array of strings".into(),
            ));
        };
        for item in arr {
            if item.as_str().is_none() {
                return Err(AppError::BadRequest(
                    "options_json.choices items must be strings".into(),
                ));
            }
        }
    }
    Ok(())
}

fn validate_relation_options(obj: &Map<String, Value>) -> Result<(), AppError> {
    if let Some(target) = obj
        .get("target_table_id")
        .or_else(|| obj.get("relation_target"))
        && !target.is_null()
        && target.as_str().map(str::trim).is_none_or(str::is_empty)
    {
        return Err(AppError::BadRequest(
            "relation options_json.target_table_id must be a non-empty string".into(),
        ));
    }
    if let Some(display) = obj.get("display_field")
        && !display.is_null()
        && display.as_str().map(str::trim).is_none_or(str::is_empty)
    {
        return Err(AppError::BadRequest(
            "relation options_json.display_field must be a non-empty string".into(),
        ));
    }
    Ok(())
}

// ============================================================================
// Cell Value Validation
// ============================================================================

/// Validates a non-null cell value against a [`TableFieldView`], supporting both base
/// [`FieldType`]s and extended W20 strong field types.
pub fn validate_strong_cell_value(field: &TableFieldView, value: &Value) -> Result<(), AppError> {
    let key = &field.key;
    match StrongFieldType::from_field(field) {
        StrongFieldType::Text | StrongFieldType::Date => {
            if !value.is_string() {
                return Err(AppError::BadRequest(format!(
                    "field '{key}' expects a string ({})",
                    field.field_type
                )));
            }
        }
        StrongFieldType::Number => {
            if !value.is_number() {
                return Err(AppError::BadRequest(format!(
                    "field '{key}' expects a number"
                )));
            }
        }
        StrongFieldType::Boolean => {
            if !value.is_boolean() {
                return Err(AppError::BadRequest(format!(
                    "field '{key}' expects a boolean"
                )));
            }
        }
        StrongFieldType::Url => {
            let s = value.as_str().ok_or_else(|| {
                AppError::BadRequest(format!("field '{key}' expects a URL string"))
            })?;
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                let parsed = url::Url::parse(trimmed).map_err(|_| {
                    AppError::BadRequest(format!("field '{key}' has invalid URL '{trimmed}'"))
                })?;
                if !matches!(parsed.scheme(), "http" | "https") {
                    return Err(AppError::BadRequest(format!(
                        "field '{key}' URL must use http or https scheme"
                    )));
                }
            }
        }
        StrongFieldType::Email => {
            let s = value.as_str().ok_or_else(|| {
                AppError::BadRequest(format!("field '{key}' expects an email string"))
            })?;
            let trimmed = s.trim();
            if !trimmed.is_empty() && !is_valid_email(trimmed) {
                return Err(AppError::BadRequest(format!(
                    "field '{key}' has invalid email '{trimmed}'"
                )));
            }
        }
        StrongFieldType::Select => {
            let s = value.as_str().ok_or_else(|| {
                AppError::BadRequest(format!("field '{key}' expects a string choice"))
            })?;
            if !s.is_empty() {
                let opts = extract_select_options(&field.options_json);
                if !opts.is_empty() && !opts.iter().any(|o| o.label == s) {
                    return Err(AppError::BadRequest(format!(
                        "field '{key}' value '{s}' is not in allowed choices"
                    )));
                }
            }
        }
        StrongFieldType::MultiSelect => {
            let arr = value.as_array().ok_or_else(|| {
                AppError::BadRequest(format!("field '{key}' expects an array of strings"))
            })?;
            let opts = extract_select_options(&field.options_json);
            for item in arr {
                let s = item.as_str().ok_or_else(|| {
                    AppError::BadRequest(format!(
                        "field '{key}' multi_select items must be strings"
                    ))
                })?;
                if !opts.is_empty() && !opts.iter().any(|o| o.label == s) {
                    return Err(AppError::BadRequest(format!(
                        "field '{key}' choice '{s}' is not in allowed choices"
                    )));
                }
            }
        }
        StrongFieldType::DateRange => validate_date_range_cell(key, value)?,
        StrongFieldType::Member => validate_member_cell(key, &field.options_json, value)?,
        StrongFieldType::Relation => validate_relation_cell(key, value)?,
        StrongFieldType::Rollup | StrongFieldType::Formula => {}
    }
    Ok(())
}

fn validate_date_range_cell(key: &str, value: &Value) -> Result<(), AppError> {
    if value.is_string() {
        return Ok(());
    }
    let Some(obj) = value.as_object() else {
        return Err(AppError::BadRequest(format!(
            "field '{key}' date_range expects a date string or {{ start, end?, reminder_at? }} object"
        )));
    };
    let start = obj
        .get("start")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest(format!(
                "field '{key}' date_range requires non-empty string 'start'"
            ))
        })?;

    if let Some(end_val) = obj.get("end")
        && !end_val.is_null()
    {
        let end = end_val.as_str().map(str::trim).ok_or_else(|| {
            AppError::BadRequest(format!("field '{key}' date_range 'end' must be a string"))
        })?;
        if !end.is_empty() && end < start {
            return Err(AppError::BadRequest(format!(
                "field '{key}' date_range 'end' ({end}) cannot be before 'start' ({start})"
            )));
        }
    }

    if let Some(rem) = obj.get("reminder_at")
        && !rem.is_null()
        && !rem.is_string()
    {
        return Err(AppError::BadRequest(format!(
            "field '{key}' date_range 'reminder_at' must be a string"
        )));
    }
    Ok(())
}

fn validate_member_cell(key: &str, options_json: &Value, value: &Value) -> Result<(), AppError> {
    let multiple_allowed = options_json
        .get("multiple")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    if let Some(arr) = value.as_array() {
        if !multiple_allowed {
            return Err(AppError::BadRequest(format!(
                "field '{key}' member does not allow multiple values"
            )));
        }
        for item in arr {
            validate_single_member_item(key, item)?;
        }
        return Ok(());
    }
    validate_single_member_item(key, value)
}

fn validate_single_member_item(key: &str, item: &Value) -> Result<(), AppError> {
    if let Some(s) = item.as_str() {
        if s.trim().is_empty() {
            return Err(AppError::BadRequest(format!(
                "field '{key}' member identifier must not be empty"
            )));
        }
        return Ok(());
    }
    if let Some(obj) = item.as_object()
        && obj
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
    {
        return Ok(());
    }
    Err(AppError::BadRequest(format!(
        "field '{key}' member expects a user ID string or {{ id, name? }} object"
    )))
}

fn validate_relation_cell(key: &str, value: &Value) -> Result<(), AppError> {
    if let Some(arr) = value.as_array() {
        for item in arr {
            validate_single_relation_item(key, item)?;
        }
        return Ok(());
    }
    validate_single_relation_item(key, value)
}

fn validate_single_relation_item(key: &str, item: &Value) -> Result<(), AppError> {
    if item.is_string() {
        return Ok(());
    }
    if let Some(obj) = item.as_object()
        && obj
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
    {
        return Ok(());
    }
    Err(AppError::BadRequest(format!(
        "field '{key}' relation expects record ID string(s) or {{ id, label? }} object(s)"
    )))
}

fn is_valid_email(email: &str) -> bool {
    if email.chars().any(char::is_whitespace) {
        return false;
    }
    let mut parts = email.split('@');
    let Some(local) = parts.next() else {
        return false;
    };
    let Some(domain) = parts.next() else {
        return false;
    };
    if parts.next().is_some() || local.is_empty() || domain.is_empty() {
        return false;
    }
    domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.')
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{FieldId, OrgId, SpaceId, TableId};
    use serde_json::json;

    use super::*;

    fn mk_field(
        key: &str,
        name: &str,
        field_type: FieldType,
        options_json: Value,
    ) -> TableFieldView {
        TableFieldView {
            id: FieldId::new(),
            table_id: TableId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            key: key.to_string(),
            name: name.to_string(),
            field_type,
            required: false,
            options_json,
            position: 0,
            width_px: 180,
            created_at: Utc::now(),
        }
    }

    #[test]
    fn strong_field_options_and_cells_validate_correctly() {
        // multi_select with label/color
        let tags_opts = json!({
            "options": [
                { "label": "P0", "color": "red" },
                { "label": "Backend", "color": "blue" }
            ]
        });
        assert!(validate_field_options(FieldType::MultiSelect, &tags_opts).is_ok());
        let extracted = extract_select_options(&tags_opts);
        assert_eq!(extracted.len(), 2);
        assert_eq!(extracted[0].color.as_deref(), Some("red"));

        let tags_field = mk_field("tags", "Tags", FieldType::MultiSelect, tags_opts);
        assert!(validate_strong_cell_value(&tags_field, &json!(["P0", "Backend"])).is_ok());
        assert!(validate_strong_cell_value(&tags_field, &json!(["Unknown"])).is_err());

        // date_range
        let dr_opts = json!({ "semantic_type": "date_range", "include_time": true });
        assert!(validate_field_options(FieldType::Date, &dr_opts).is_ok());
        let dr_field = mk_field("schedule", "Schedule", FieldType::Date, dr_opts);
        assert!(
            validate_strong_cell_value(
                &dr_field,
                &json!({
                    "start": "2026-05-01",
                    "end": "2026-05-10",
                    "reminder_at": "2026-04-30T09:00:00Z"
                })
            )
            .is_ok()
        );
        assert!(
            validate_strong_cell_value(
                &dr_field,
                &json!({ "start": "2026-05-10", "end": "2026-05-01" })
            )
            .is_err()
        );

        // member
        let member_field = mk_field(
            "owner",
            "Owner",
            FieldType::Text,
            json!({ "semantic_type": "member", "multiple": false }),
        );
        assert!(validate_strong_cell_value(&member_field, &json!("usr_1")).is_ok());
        assert!(
            validate_strong_cell_value(&member_field, &json!({ "id": "usr_1", "name": "Alice" }))
                .is_ok()
        );
        assert!(validate_strong_cell_value(&member_field, &json!(["usr_1", "usr_2"])).is_err());

        // relation
        let rel_opts = json!({
            "semantic_type": "relation",
            "target_table_id": "tbl_projects",
            "display_field": "title"
        });
        assert!(validate_field_options(FieldType::Text, &rel_opts).is_ok());
        let rel_field = mk_field("project", "Project", FieldType::Text, rel_opts);
        assert!(validate_strong_cell_value(&rel_field, &json!(["rec_1", "rec_2"])).is_ok());

        // rollup
        let rollup_opts = json!({
            "semantic_type": "rollup",
            "relation_field": "project",
            "target_field": "budget",
            "agg": "sum"
        });
        assert!(validate_field_options(FieldType::Text, &rollup_opts).is_ok());
        assert!(
            validate_field_options(
                FieldType::Text,
                &json!({ "semantic_type": "rollup", "relation_field": "project", "agg": "median" })
            )
            .is_err()
        );

        // formula
        let formula_opts = json!({
            "semantic_type": "formula",
            "expression": "ROUND({total_budget} * 0.1, 2)"
        });
        assert!(validate_field_options(FieldType::Text, &formula_opts).is_ok());
        assert!(
            validate_field_options(
                FieldType::Text,
                &json!({ "semantic_type": "formula", "expression": "BADFUNC(1)" })
            )
            .is_err()
        );
    }

    #[test]
    fn strong_field_type_resolution_and_backward_compat_work() {
        assert_eq!(
            StrongFieldType::resolve(FieldType::Text, &json!({ "expression": "1+1" })),
            StrongFieldType::Formula
        );
        assert_eq!(
            StrongFieldType::resolve(
                FieldType::Text,
                &json!({ "relation_field": "rel", "agg": "count" })
            ),
            StrongFieldType::Rollup
        );
        assert_eq!(
            StrongFieldType::resolve(FieldType::Text, &json!({ "relation_target": "tbl_1" })),
            StrongFieldType::Relation
        );
        assert_eq!(
            StrongFieldType::DateRange.to_storage_field_type(),
            FieldType::Date
        );

        // Legacy plain date string stays valid on date_range field
        let dr_field = mk_field(
            "due",
            "Due",
            FieldType::Date,
            json!({ "semantic_type": "date_range" }),
        );
        assert!(validate_strong_cell_value(&dr_field, &json!("2026-06-01")).is_ok());

        // Legacy choices array still works on multi_select
        let legacy_ms = mk_field(
            "tags",
            "Tags",
            FieldType::MultiSelect,
            json!({ "choices": ["Alpha", "Beta"] }),
        );
        assert!(validate_strong_cell_value(&legacy_ms, &json!(["Alpha"])).is_ok());
        assert!(validate_strong_cell_value(&legacy_ms, &json!(["Gamma"])).is_err());

        // Computed fields do not block required record validation when omitted
        let mut computed_formula = mk_field(
            "total",
            "Total",
            FieldType::Text,
            json!({ "semantic_type": "formula", "expression": "{a} + 1" }),
        );
        computed_formula.required = true;
        let fields = vec![
            mk_field("a", "A", FieldType::Number, json!({})),
            computed_formula,
        ];
        assert!(crate::domain::validate_record_data(&fields, &json!({ "a": 5 }), true).is_ok());
    }
}
