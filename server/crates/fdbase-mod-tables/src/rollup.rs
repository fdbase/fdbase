//! Pure Rust rollup aggregation (`count|sum|avg|min|max|concat`) and computed cell enrichment
//! for Structured Tables (`W20`).

use std::collections::{HashMap, HashSet, VecDeque};
use std::str::FromStr;

use fdbase_proto::AppError;
use fdbase_proto::dto::tables::{TableFieldView, TableRecordView};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::fields::{StrongFieldType, parse_formula_options, parse_relation_options};
use crate::fields_feishu::{format_auto_number, parse_auto_number_options, parse_lookup_options};
use crate::formula::{CompiledFormula, compile_formula, f64_to_json_number};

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

/// Extracts deduplicated linked record IDs from a `relation` cell value.
///
/// Accepts plain UUID/ID strings, `{ id, label? }` objects, legacy
/// `"Title|fdb://.../records/<uuid>"` (or `.../record/<uuid>`) strings, and arrays thereof.
#[must_use]
pub fn extract_relation_ids(value: &Value) -> Vec<String> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    extract_relation_ids_inner(value, &mut ids, &mut seen);
    ids
}

fn extract_relation_ids_inner(value: &Value, ids: &mut Vec<String>, seen: &mut HashSet<String>) {
    match value {
        Value::String(s) => {
            if let Some(id) = parse_relation_id_str(s)
                && seen.insert(id.clone())
            {
                ids.push(id);
            }
        }
        Value::Object(obj) => {
            if let Some(raw) = obj.get("id").and_then(Value::as_str)
                && let Some(id) = parse_relation_id_str(raw)
                && seen.insert(id.clone())
            {
                ids.push(id);
            }
        }
        Value::Array(arr) => {
            for item in arr {
                extract_relation_ids_inner(item, ids, seen);
            }
        }
        _ => {}
    }
}

fn parse_relation_id_str(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Legacy `"Title|fdb://.../records/<uuid>"` or bare `"fdb://.../record/<uuid>"`
    let uri_candidate = trimmed
        .split_once("fdb://")
        .map(|(_, rest)| rest)
        .or_else(|| {
            trimmed
                .rsplit_once('|')
                .and_then(|(_, right)| right.trim().strip_prefix("fdb://"))
        });

    if let Some(uri_body) = uri_candidate {
        let without_query = uri_body.split(['?', '#']).next().unwrap_or(uri_body);
        let segment = without_query
            .rsplit_once("/records/")
            .or_else(|| without_query.rsplit_once("/record/"))
            .map(|(_, tail)| tail.trim_matches('/'))
            .unwrap_or_else(|| without_query.rsplit('/').next().unwrap_or(""));
        let cleaned = segment.trim();
        if !cleaned.is_empty() {
            return Some(cleaned.to_string());
        }
    }

    Some(trimmed.to_string())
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

/// Computes topological evaluation order for all `formula` fields in `fields` and rejects
/// any direct or indirect dependency cycles (`A -> A`, `A -> B -> A`).
///
/// Returns field indices into `fields` ordered so dependencies are always evaluated before
/// dependents.
pub fn topological_sort_formula_fields(fields: &[TableFieldView]) -> Result<Vec<usize>, AppError> {
    let plan = build_formula_execution_plan(fields);
    if !plan.cyclic_indices.is_empty() {
        let cyclic_names: Vec<&str> = plan
            .cyclic_indices
            .iter()
            .filter_map(|&idx| fields.get(idx).map(|f| f.key.as_str()))
            .collect();
        return Err(AppError::BadRequest(format!(
            "circular formula dependency detected involving field(s): {}",
            cyclic_names.join(", ")
        )));
    }
    Ok(plan.ordered_indices)
}

enum CompiledFormulaEntry {
    Ready(CompiledFormula),
    Error(String),
}

struct FormulaExecutionPlan {
    ordered_indices: Vec<usize>,
    cyclic_indices: Vec<usize>,
    compiled: HashMap<usize, CompiledFormulaEntry>,
}

fn build_formula_execution_plan(fields: &[TableFieldView]) -> FormulaExecutionPlan {
    let mut formula_indices = Vec::new();
    let mut formula_lookup: HashMap<&str, usize> = HashMap::new();
    let mut compiled: HashMap<usize, CompiledFormulaEntry> = HashMap::new();

    for (idx, field) in fields.iter().enumerate() {
        if StrongFieldType::from_field(field) != StrongFieldType::Formula {
            continue;
        }
        formula_indices.push(idx);
        formula_lookup.insert(field.key.as_str(), idx);
        if !field.name.is_empty() {
            formula_lookup.entry(field.name.as_str()).or_insert(idx);
        }
        let entry = match parse_formula_options(&field.options_json) {
            Ok(opts) => match compile_formula(&opts.expression) {
                Ok(cf) => CompiledFormulaEntry::Ready(cf),
                Err(err) => CompiledFormulaEntry::Error(format!("#ERR: {err}")),
            },
            Err(err) => CompiledFormulaEntry::Error(format!("#ERR: {err}")),
        };
        compiled.insert(idx, entry);
    }

    let mut in_degree: HashMap<usize, usize> =
        formula_indices.iter().map(|&idx| (idx, 0)).collect();
    let mut dependents: HashMap<usize, Vec<usize>> = HashMap::new();

    for &idx in &formula_indices {
        let Some(CompiledFormulaEntry::Ready(cf)) = compiled.get(&idx) else {
            continue;
        };
        let mut seen_deps = HashSet::new();
        for ref_name in cf.referenced_fields() {
            if let Some(&dep_idx) = formula_lookup.get(ref_name.as_str())
                && seen_deps.insert(dep_idx)
            {
                dependents.entry(dep_idx).or_default().push(idx);
                if let Some(deg) = in_degree.get_mut(&idx) {
                    *deg += 1;
                }
            }
        }
    }

    let mut queue: VecDeque<usize> = formula_indices
        .iter()
        .copied()
        .filter(|idx| in_degree.get(idx).copied().unwrap_or(0) == 0)
        .collect();
    let mut ordered_indices = Vec::with_capacity(formula_indices.len());

    while let Some(curr) = queue.pop_front() {
        ordered_indices.push(curr);
        if let Some(children) = dependents.get(&curr) {
            for &child in children {
                if let Some(deg) = in_degree.get_mut(&child) {
                    *deg = deg.saturating_sub(1);
                    if *deg == 0 {
                        queue.push_back(child);
                    }
                }
            }
        }
    }

    let ordered_set: HashSet<usize> = ordered_indices.iter().copied().collect();
    let cyclic_indices: Vec<usize> = formula_indices
        .into_iter()
        .filter(|idx| !ordered_set.contains(idx))
        .collect();

    FormulaExecutionPlan {
        ordered_indices,
        cyclic_indices,
        compiled,
    }
}

/// Enriches computed `rollup`, `lookup`, system (`created_time`, `updated_time`, `created_by`,
/// `updated_by`, `auto_number`), and `formula` cells on a slice of records in-place.
///
/// Backward-compatible entrypoint when no user display-name map is supplied.
pub fn enrich_records_computed_fields(
    fields: &[TableFieldView],
    records: &mut [TableRecordView],
    linked_context: &HashMap<String, HashMap<String, Value>>,
) {
    enrich_records_all_computed_fields(fields, records, linked_context, &HashMap::new());
}

/// Full enrichment entrypoint accepting batch-resolved `user_names` (`user_id -> display_name`)
/// for zero-N+1 `created_by` / `updated_by` synthesis alongside `lookup`, `rollup`, `auto_number`,
/// timestamps, and `formula` evaluation.
pub fn enrich_records_all_computed_fields(
    fields: &[TableFieldView],
    records: &mut [TableRecordView],
    linked_context: &HashMap<String, HashMap<String, Value>>,
    user_names: &HashMap<Uuid, String>,
) {
    let has_computed = fields
        .iter()
        .any(|f| StrongFieldType::from_field(f).is_computed());
    if !has_computed || records.is_empty() {
        return;
    }

    let fields_by_key: HashMap<&str, &TableFieldView> =
        fields.iter().map(|f| (f.key.as_str(), f)).collect();
    let formula_plan = build_formula_execution_plan(fields);

    for record in records {
        enrich_single_record(
            fields,
            &fields_by_key,
            &formula_plan,
            record,
            linked_context,
            user_names,
        );
    }
}

fn enrich_single_record(
    fields: &[TableFieldView],
    fields_by_key: &HashMap<&str, &TableFieldView>,
    formula_plan: &FormulaExecutionPlan,
    record: &mut TableRecordView,
    linked_context: &HashMap<String, HashMap<String, Value>>,
    user_names: &HashMap<Uuid, String>,
) {
    let row_created_at = record.created_at;
    let row_updated_at = record.updated_at;
    let row_created_by = record.created_by;
    let row_updated_by = record.updated_by;
    let row_seq = record.row_seq;

    let Some(data_map) = record.data.as_object_mut() else {
        return;
    };

    // Pass 0: synthesize system read-only fields (`created_time`, `updated_time`,
    // `created_by`, `updated_by`, `auto_number`).
    for field in fields {
        match StrongFieldType::from_field(field) {
            StrongFieldType::CreatedTime => {
                data_map.insert(
                    field.key.clone(),
                    Value::String(row_created_at.to_rfc3339()),
                );
            }
            StrongFieldType::UpdatedTime => {
                data_map.insert(
                    field.key.clone(),
                    Value::String(row_updated_at.to_rfc3339()),
                );
            }
            StrongFieldType::CreatedBy => {
                let val = synthesize_user_ref(row_created_by.map(|u| u.as_uuid()), user_names);
                data_map.insert(field.key.clone(), val);
            }
            StrongFieldType::UpdatedBy => {
                let val = synthesize_user_ref(row_updated_by.map(|u| u.as_uuid()), user_names);
                data_map.insert(field.key.clone(), val);
            }
            StrongFieldType::AutoNumber => {
                let val = match (row_seq, parse_auto_number_options(&field.options_json)) {
                    (Some(seq), Ok(opts)) => {
                        Value::String(format_auto_number(&opts, seq, row_created_at))
                    }
                    (Some(seq), Err(_)) => Value::String(format!("{seq:04}")),
                    (None, _) => Value::Null,
                };
                data_map.insert(field.key.clone(), val);
            }
            _ => {}
        }
    }

    // Pass 1: evaluate `rollup` and `lookup` fields before formulas so formulas can reference them.
    for field in fields {
        match StrongFieldType::from_field(field) {
            StrongFieldType::Rollup => {
                let Ok(opts) = parse_rollup_options(&field.options_json) else {
                    data_map.insert(
                        field.key.clone(),
                        Value::String("#ERR: invalid rollup configuration".to_string()),
                    );
                    continue;
                };
                let linked_rows = resolve_linked_rows_by_key(
                    data_map,
                    fields_by_key,
                    &opts.relation_field,
                    linked_context,
                );
                let computed = compute_rollup(opts.agg, &linked_rows, &opts.target_field);
                data_map.insert(field.key.clone(), computed);
            }
            StrongFieldType::Lookup => {
                let Ok(opts) = parse_lookup_options(&field.options_json) else {
                    data_map.insert(
                        field.key.clone(),
                        Value::String("#ERR: invalid lookup configuration".to_string()),
                    );
                    continue;
                };
                let linked_rows = resolve_linked_rows_by_key(
                    data_map,
                    fields_by_key,
                    &opts.relation_field,
                    linked_context,
                );
                let looked_up: Vec<Value> = linked_rows
                    .iter()
                    .filter_map(|row| row.as_object()?.get(&opts.target_field))
                    .filter(|v| !v.is_null())
                    .cloned()
                    .collect();
                data_map.insert(field.key.clone(), Value::Array(looked_up));
            }
            _ => {}
        }
    }

    // Pass 2: evaluate formula fields in topological dependency order using cached ASTs.
    let mut eval_map = data_map.clone();
    for field in fields {
        if let Some(v) = data_map.get(&field.key)
            && !eval_map.contains_key(&field.name)
        {
            eval_map.insert(field.name.clone(), v.clone());
        }
    }

    for &idx in &formula_plan.ordered_indices {
        let Some(field) = fields.get(idx) else {
            continue;
        };
        let computed = match formula_plan.compiled.get(&idx) {
            Some(CompiledFormulaEntry::Ready(cf)) => {
                cf.evaluate_for_cell(&Value::Object(eval_map.clone()))
            }
            Some(CompiledFormulaEntry::Error(msg)) => Value::String(msg.clone()),
            None => Value::String("#ERR: formula not compiled".to_string()),
        };
        data_map.insert(field.key.clone(), computed.clone());
        eval_map.insert(field.key.clone(), computed.clone());
        if !field.name.is_empty() {
            eval_map.insert(field.name.clone(), computed);
        }
    }

    for &idx in &formula_plan.cyclic_indices {
        let Some(field) = fields.get(idx) else {
            continue;
        };
        let err_val = Value::String("#ERR: circular formula dependency".to_string());
        data_map.insert(field.key.clone(), err_val.clone());
        eval_map.insert(field.key.clone(), err_val.clone());
        if !field.name.is_empty() {
            eval_map.insert(field.name.clone(), err_val);
        }
    }
}

fn synthesize_user_ref(user_id: Option<Uuid>, user_names: &HashMap<Uuid, String>) -> Value {
    let Some(uid) = user_id else {
        return Value::Null;
    };
    match user_names.get(&uid) {
        Some(name) => json!({ "id": uid.to_string(), "name": name }),
        None => json!({ "id": uid.to_string() }),
    }
}

fn resolve_linked_rows_by_key(
    data_map: &Map<String, Value>,
    fields_by_key: &HashMap<&str, &TableFieldView>,
    relation_field: &str,
    linked_context: &HashMap<String, HashMap<String, Value>>,
) -> Vec<Value> {
    let Some(rel_cell) = data_map.get(relation_field) else {
        return Vec::new();
    };
    let Some(rel_field) = fields_by_key.get(relation_field) else {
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
            version: 1,
            row_seq: None,
            parent_record_id: None,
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
            version: 1,
            row_seq: None,
            parent_record_id: None,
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

    #[test]
    fn relation_ids_parse_legacy_fdb_uris_and_deduplicate_without_double_counting() {
        let u1 = "11111111-1111-1111-1111-111111111111";
        let u2 = "22222222-2222-2222-2222-222222222222";
        let cell = json!([
            u1,
            { "id": u1, "label": "Dup Object" },
            format!("Project Alpha|fdb://space-1/table/tbl-1/records/{u1}"),
            format!("Project Beta|fdb://space-1/table/tbl-1/record/{u2}?tab=overview")
        ]);
        assert_eq!(extract_relation_ids(&cell), vec![u1, u2]);

        let fields = vec![
            mk_field(
                "projects",
                "Projects",
                FieldType::Text,
                json!({ "semantic_type": "relation", "target_table_id": "tbl_p" }),
            ),
            mk_field(
                "budget_sum",
                "Budget Sum",
                FieldType::Text,
                json!({
                    "semantic_type": "rollup",
                    "relation_field": "projects",
                    "target_field": "budget",
                    "agg": "sum"
                }),
            ),
        ];
        let mut records = vec![TableRecordView {
            id: RecordId::new(),
            table_id: TableId::new(),
            space_id: SpaceId::new(),
            data: json!({ "projects": cell }),
            body_markdown: String::new(),
            version: 1,
            row_seq: None,
            parent_record_id: None,
            created_by: None,
            updated_by: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }];
        let mut target_rows = HashMap::new();
        target_rows.insert(u1.to_string(), json!({ "budget": 100 }));
        target_rows.insert(u2.to_string(), json!({ "budget": 250 }));
        let mut ctx = HashMap::new();
        ctx.insert("tbl_p".to_string(), target_rows);

        enrich_records_computed_fields(&fields, &mut records, &ctx);
        assert_eq!(records[0].data["budget_sum"], json!(350));
    }

    #[test]
    fn formula_topological_sort_evaluates_out_of_order_chains_detects_cycles_and_renders_err() {
        // Declared out of order: grand_total -> subtotal -> base
        let fields = vec![
            mk_field(
                "grand_total",
                "Grand Total",
                FieldType::Text,
                json!({ "semantic_type": "formula", "expression": "{subtotal} + 10" }),
            ),
            mk_field(
                "subtotal",
                "Subtotal",
                FieldType::Text,
                json!({ "semantic_type": "formula", "expression": "{price} * {qty}" }),
            ),
            mk_field(
                "bad_div",
                "Bad Div",
                FieldType::Text,
                json!({ "semantic_type": "formula", "expression": "{price} / 0" }),
            ),
            mk_field("price", "Price", FieldType::Number, json!({})),
            mk_field("qty", "Qty", FieldType::Number, json!({})),
        ];

        let order = topological_sort_formula_fields(&fields);
        assert!(order.is_ok());
        if let Ok(indices) = order {
            let pos_sub = indices.iter().position(|&i| i == 1);
            let pos_grand = indices.iter().position(|&i| i == 0);
            assert!(pos_sub < pos_grand);
        }

        let mut records = vec![TableRecordView {
            id: RecordId::new(),
            table_id: TableId::new(),
            space_id: SpaceId::new(),
            data: json!({ "price": 20, "qty": 3 }),
            body_markdown: String::new(),
            version: 1,
            row_seq: None,
            parent_record_id: None,
            created_by: None,
            updated_by: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }];
        enrich_records_computed_fields(&fields, &mut records, &HashMap::new());
        assert_eq!(records[0].data["subtotal"], json!(60));
        assert_eq!(records[0].data["grand_total"], json!(70));
        assert!(
            records[0].data["bad_div"]
                .as_str()
                .is_some_and(|s| s.starts_with("#ERR:") && s.contains("division by zero"))
        );

        // Cycle detection: a -> b -> a
        let cyclic_fields = vec![
            mk_field(
                "a",
                "A",
                FieldType::Text,
                json!({ "semantic_type": "formula", "expression": "{b} + 1" }),
            ),
            mk_field(
                "b",
                "B",
                FieldType::Text,
                json!({ "semantic_type": "formula", "expression": "{a} + 1" }),
            ),
        ];
        assert!(matches!(
            topological_sort_formula_fields(&cyclic_fields),
            Err(AppError::BadRequest(_))
        ));
    }
}
