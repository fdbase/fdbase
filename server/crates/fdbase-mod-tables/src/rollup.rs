//! Pure Rust rollup aggregation (`count|sum|avg|min|max|concat`) and computed cell enrichment
//! for Structured Tables (`W20`).

use std::collections::HashMap;
use std::str::FromStr;

use fdbase_proto::AppError;
use fdbase_proto::dto::tables::{TableFieldView, TableRecordView};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::fields::{StrongFieldType, parse_formula_options, parse_relation_options};
use crate::formula::{evaluate_formula_lossy, f64_to_json_number};

/// Supported aggregation modes for `rollup` fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RollupAgg {
    Count,
    Sum,
    Avg,
    Min,
    Max,
    Concat,
}

impl FromStr for RollupAgg {
    type Err = AppError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "count" => Ok(Self::Count),
            "sum" => Ok(Self::Sum),
            "avg" => Ok(Self::Avg),
            "min" => Ok(Self::Min),
            "max" => Ok(Self::Max),
            "concat" => Ok(Self::Concat),
            other => Err(AppError::BadRequest(format!(
                "invalid rollup agg '{other}' (expected count|sum|avg|min|max|concat)"
            ))),
        }
    }
}

/// Schema configuration for `rollup` fields in `options_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RollupOptions {
    pub relation_field: String,
    #[serde(default)]
    pub target_field: String,
    pub agg: RollupAgg,
}

/// Parses and validates [`RollupOptions`] from `options_json`.
pub fn parse_rollup_options(options_json: &Value) -> Result<RollupOptions, AppError> {
    let Some(obj) = options_json.as_object() else {
        return Err(AppError::BadRequest(
            "rollup options_json must be an object".into(),
        ));
    };
    let relation_field = obj
        .get("relation_field")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest(
                "rollup field requires non-empty options_json.relation_field".into(),
            )
        })?
        .to_string();
    let agg_raw = obj.get("agg").and_then(Value::as_str).ok_or_else(|| {
        AppError::BadRequest(
            "rollup field requires options_json.agg (count|sum|avg|min|max|concat)".into(),
        )
    })?;
    let agg = agg_raw.parse::<RollupAgg>()?;
    let target_field = obj
        .get("target_field")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or_default()
        .to_string();
    if agg != RollupAgg::Count && target_field.is_empty() {
        return Err(AppError::BadRequest(
            "rollup field requires non-empty options_json.target_field for non-count aggregation"
                .into(),
        ));
    }
    Ok(RollupOptions {
        relation_field,
        target_field,
        agg,
    })
}

/// Extracts linked record IDs from a `relation` cell value (string, object `{ id }`, or array).
#[must_use]
pub fn extract_relation_ids(value: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    match value {
        Value::String(s) => {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                ids.push(trimmed.to_string());
            }
        }
        Value::Object(obj) => {
            if let Some(id) = obj
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                ids.push(id.to_string());
            }
        }
        Value::Array(arr) => {
            for item in arr {
                ids.extend(extract_relation_ids(item));
            }
        }
        _ => {}
    }
    ids
}

/// Computes a pure-Rust rollup aggregation (`count|sum|avg|min|max|concat`) over linked row maps.
#[must_use]
pub fn compute_rollup(agg: RollupAgg, linked_rows: &[Value], target_field: &str) -> Value {
    let field_key = target_field.trim();
    let extracted: Vec<&Value> = if field_key.is_empty() {
        Vec::new()
    } else {
        linked_rows
            .iter()
            .filter_map(|row| row.as_object()?.get(field_key))
            .filter(|v| !v.is_null())
            .collect()
    };

    match agg {
        RollupAgg::Count => {
            let count = if field_key.is_empty() {
                linked_rows.len()
            } else {
                extracted.len()
            };
            Value::from(count as i64)
        }
        RollupAgg::Sum => {
            let sum: f64 = extracted.iter().filter_map(|v| extract_f64(v)).sum();
            f64_to_json_number(sum).unwrap_or_else(|_| Value::from(0))
        }
        RollupAgg::Avg => {
            let nums: Vec<f64> = extracted.iter().filter_map(|v| extract_f64(v)).collect();
            if nums.is_empty() {
                return Value::Null;
            }
            let avg = nums.iter().sum::<f64>() / (nums.len() as f64);
            f64_to_json_number(avg).unwrap_or(Value::Null)
        }
        RollupAgg::Min => {
            let nums: Vec<f64> = extracted.iter().filter_map(|v| extract_f64(v)).collect();
            if !nums.is_empty() {
                let min = nums.into_iter().fold(f64::INFINITY, f64::min);
                return f64_to_json_number(min).unwrap_or(Value::Null);
            }
            extracted
                .iter()
                .filter_map(|v| v.as_str())
                .min()
                .map_or(Value::Null, |s| Value::String(s.to_string()))
        }
        RollupAgg::Max => {
            let nums: Vec<f64> = extracted.iter().filter_map(|v| extract_f64(v)).collect();
            if !nums.is_empty() {
                let max = nums.into_iter().fold(f64::NEG_INFINITY, f64::max);
                return f64_to_json_number(max).unwrap_or(Value::Null);
            }
            extracted
                .iter()
                .filter_map(|v| v.as_str())
                .max()
                .map_or(Value::Null, |s| Value::String(s.to_string()))
        }
        RollupAgg::Concat => {
            let joined = extracted
                .iter()
                .map(|v| format_rollup_item(v))
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(", ");
            Value::String(joined)
        }
    }
}

/// Enriches computed `rollup` and `formula` cells on a slice of records in-place.
///
/// `linked_context` maps `target_table_id -> (record_id -> record_data_json)`.
/// When linked context is absent for a rollup, computes a safe empty-set fallback.
pub fn enrich_records_computed_fields(
    fields: &[TableFieldView],
    records: &mut [TableRecordView],
    linked_context: &HashMap<String, HashMap<String, Value>>,
) {
    let has_computed = fields
        .iter()
        .any(|f| StrongFieldType::from_field(f).is_computed());
    if !has_computed {
        return;
    }

    let fields_by_key: HashMap<&str, &TableFieldView> =
        fields.iter().map(|f| (f.key.as_str(), f)).collect();

    for record in records {
        enrich_single_record(fields, &fields_by_key, record, linked_context);
    }
}

fn enrich_single_record(
    fields: &[TableFieldView],
    fields_by_key: &HashMap<&str, &TableFieldView>,
    record: &mut TableRecordView,
    linked_context: &HashMap<String, HashMap<String, Value>>,
) {
    let Some(data_map) = record.data.as_object_mut() else {
        return;
    };

    // Pass 1: evaluate rollup fields first so formulas can reference rollup outputs.
    for field in fields {
        if StrongFieldType::from_field(field) != StrongFieldType::Rollup {
            continue;
        }
        let Ok(opts) = parse_rollup_options(&field.options_json) else {
            data_map.insert(field.key.clone(), Value::Null);
            continue;
        };

        let linked_rows = resolve_linked_rows(data_map, fields_by_key, &opts, linked_context);
        let computed = compute_rollup(opts.agg, &linked_rows, &opts.target_field);
        data_map.insert(field.key.clone(), computed);
    }

    // Pass 2: evaluate formula fields with both `field.key` and `field.name` bindings.
    let mut eval_map = data_map.clone();
    for field in fields {
        if let Some(v) = data_map.get(&field.key)
            && !eval_map.contains_key(&field.name)
        {
            eval_map.insert(field.name.clone(), v.clone());
        }
    }

    for field in fields {
        if StrongFieldType::from_field(field) != StrongFieldType::Formula {
            continue;
        }
        let computed = match parse_formula_options(&field.options_json) {
            Ok(opts) => evaluate_formula_lossy(&opts.expression, &Value::Object(eval_map.clone())),
            Err(_) => Value::Null,
        };
        data_map.insert(field.key.clone(), computed.clone());
        eval_map.insert(field.key.clone(), computed.clone());
        if !field.name.is_empty() {
            eval_map.insert(field.name.clone(), computed);
        }
    }
}

fn resolve_linked_rows(
    data_map: &Map<String, Value>,
    fields_by_key: &HashMap<&str, &TableFieldView>,
    opts: &RollupOptions,
    linked_context: &HashMap<String, HashMap<String, Value>>,
) -> Vec<Value> {
    let Some(rel_cell) = data_map.get(&opts.relation_field) else {
        return Vec::new();
    };
    let Some(rel_field) = fields_by_key.get(opts.relation_field.as_str()) else {
        return Vec::new();
    };
    let Some(rel_opts) = parse_relation_options(&rel_field.options_json) else {
        return Vec::new();
    };
    let Some(target_rows) = linked_context.get(&rel_opts.target_table_id) else {
        return Vec::new();
    };

    extract_relation_ids(rel_cell)
        .into_iter()
        .filter_map(|id| target_rows.get(&id).cloned())
        .collect()
}

fn extract_f64(val: &Value) -> Option<f64> {
    match val {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}

fn format_rollup_item(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(format_rollup_item)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
        Value::Object(_) => val.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{FieldId, FieldType, OrgId, RecordId, SpaceId, TableId};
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
    fn rollup_computes_all_six_aggregations_and_empty_fallbacks() {
        let rows = vec![
            json!({ "amount": 10, "name": "Alpha" }),
            json!({ "amount": 25, "name": "Beta" }),
            json!({ "amount": 5, "name": "Gamma" }),
        ];

        assert_eq!(compute_rollup(RollupAgg::Count, &rows, "amount"), json!(3));
        assert_eq!(compute_rollup(RollupAgg::Count, &rows, ""), json!(3));
        assert_eq!(compute_rollup(RollupAgg::Sum, &rows, "amount"), json!(40));
        assert_eq!(
            compute_rollup(RollupAgg::Avg, &[json!({"v": 10}), json!({"v": 20})], "v"),
            json!(15)
        );
        assert_eq!(compute_rollup(RollupAgg::Min, &rows, "amount"), json!(5));
        assert_eq!(compute_rollup(RollupAgg::Max, &rows, "amount"), json!(25));
        assert_eq!(
            compute_rollup(RollupAgg::Concat, &rows, "name"),
            json!("Alpha, Beta, Gamma")
        );

        // Empty fallback safety
        assert_eq!(compute_rollup(RollupAgg::Count, &[], "amount"), json!(0));
        assert_eq!(compute_rollup(RollupAgg::Sum, &[], "amount"), json!(0));
        assert_eq!(compute_rollup(RollupAgg::Avg, &[], "amount"), Value::Null);
        assert_eq!(compute_rollup(RollupAgg::Min, &[], "amount"), Value::Null);
        assert_eq!(compute_rollup(RollupAgg::Max, &[], "amount"), Value::Null);
        assert_eq!(compute_rollup(RollupAgg::Concat, &[], "name"), json!(""));
    }

    #[test]
    fn enrich_records_computes_rollup_then_formula_and_handles_missing_context() {
        let fields = vec![
            mk_field(
                "tasks",
                "Tasks",
                FieldType::Text,
                json!({
                    "semantic_type": "relation",
                    "target_table_id": "tbl_tasks",
                    "display_field": "title"
                }),
            ),
            mk_field(
                "total_hours",
                "Total Hours",
                FieldType::Text,
                json!({
                    "semantic_type": "rollup",
                    "relation_field": "tasks",
                    "target_field": "hours",
                    "agg": "sum"
                }),
            ),
            mk_field("rate", "Rate", FieldType::Number, json!({})),
            mk_field(
                "cost",
                "Cost",
                FieldType::Text,
                json!({
                    "semantic_type": "formula",
                    "expression": "{Total Hours} * {rate}"
                }),
            ),
        ];

        let mut records = vec![TableRecordView {
            id: RecordId::new(),
            table_id: TableId::new(),
            space_id: SpaceId::new(),
            data: json!({ "tasks": ["t1", "t2"], "rate": 100 }),
            body_markdown: String::new(),
            created_by: None,
            updated_by: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }];

        let mut linked_tasks = HashMap::new();
        linked_tasks.insert("t1".to_string(), json!({ "hours": 3 }));
        linked_tasks.insert("t2".to_string(), json!({ "hours": 5 }));
        let mut context = HashMap::new();
        context.insert("tbl_tasks".to_string(), linked_tasks);

        enrich_records_computed_fields(&fields, &mut records, &context);
        assert_eq!(records[0].data["total_hours"], json!(8));
        assert_eq!(records[0].data["cost"], json!(800));

        // Safe fallback when linked context is absent
        let mut fallback_records = vec![TableRecordView {
            id: RecordId::new(),
            table_id: TableId::new(),
            space_id: SpaceId::new(),
            data: json!({ "tasks": ["t1"], "rate": 50 }),
            body_markdown: String::new(),
            created_by: None,
            updated_by: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }];
        enrich_records_computed_fields(&fields, &mut fallback_records, &HashMap::new());
        assert_eq!(fallback_records[0].data["total_hours"], json!(0));
        assert_eq!(fallback_records[0].data["cost"], json!(0));
    }

    #[test]
    fn rollup_supports_dates_fractional_avg_null_counts_and_relation_id_shapes() {
        let rows = vec![
            json!({ "due": "2026-03-15", "score": 1 }),
            json!({ "due": "2026-01-10", "score": 2 }),
            json!({ "due": null, "score": null }),
        ];
        assert_eq!(
            compute_rollup(RollupAgg::Min, &rows, "due"),
            json!("2026-01-10")
        );
        assert_eq!(
            compute_rollup(RollupAgg::Max, &rows, "due"),
            json!("2026-03-15")
        );
        assert_eq!(compute_rollup(RollupAgg::Avg, &rows, "score"), json!(1.5));
        assert_eq!(compute_rollup(RollupAgg::Count, &rows, "score"), json!(2));
        assert_eq!(compute_rollup(RollupAgg::Count, &rows, ""), json!(3));

        assert_eq!(extract_relation_ids(&json!("rec_1")), vec!["rec_1"]);
        assert_eq!(
            extract_relation_ids(&json!({ "id": "rec_2", "label": "Proj" })),
            vec!["rec_2"]
        );
        assert_eq!(
            extract_relation_ids(&json!(["rec_1", { "id": "rec_2" }, ""])),
            vec!["rec_1", "rec_2"]
        );
    }
}
