//! In-memory recursive filter, multi-level sort, and record grouping evaluator (`W21`).

use std::cmp::Ordering;
use std::collections::BTreeMap;

use fdbase_proto::dto::tables::TableRecordView;
use serde_json::Value;

use super::{
    FilterCondition, FilterGroup, FilterLogicOp, FilterNode, FilterOperator, GroupByConfig,
    MAX_FILTER_DEPTH, RecordGroup, SortDir, SortRule,
};

// ============================================================================
// Query Evaluation (`apply_view_query` & `group_records`)
// ============================================================================

/// Filters and multi-level sorts [`TableRecordView`] rows according to an optional recursive
/// [`FilterGroup`] and ordered [`SortRule`] list.
#[must_use]
pub fn apply_view_query(
    rows: &[TableRecordView],
    filter_group: Option<&FilterGroup>,
    sorts: &[SortRule],
) -> Vec<TableRecordView> {
    let mut out: Vec<TableRecordView> = match filter_group {
        Some(group) => rows
            .iter()
            .filter(|row| matches_filter_group_record(row, group, 0))
            .cloned()
            .collect(),
        None => rows.to_vec(),
    };

    if !sorts.is_empty() {
        out.sort_by(|a, b| compare_records(a, b, sorts));
    }

    out
}

/// Evaluates a [`FilterGroup`] directly against a row `serde_json::Value` object.
#[must_use]
pub fn matches_filter_group(row_data: &Value, group: &FilterGroup) -> bool {
    matches_filter_group_value(row_data, group, 0)
}

/// Groups records by [`GroupByConfig::field`] while marking collapsed group keys.
#[must_use]
pub fn group_records(rows: &[TableRecordView], group_by: &GroupByConfig) -> Vec<RecordGroup> {
    let mut buckets: BTreeMap<String, Vec<TableRecordView>> = BTreeMap::new();
    for row in rows {
        let key = resolve_record_field(row, &group_by.field)
            .map(group_key_string)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Uncategorized".to_string());
        buckets.entry(key).or_default().push(row.clone());
    }

    buckets
        .into_iter()
        .map(|(key, records)| {
            let collapsed = group_by.collapsed_groups.iter().any(|c| c == &key);
            RecordGroup {
                key,
                collapsed,
                records,
            }
        })
        .collect()
}

fn matches_filter_group_record(row: &TableRecordView, group: &FilterGroup, depth: usize) -> bool {
    if depth > MAX_FILTER_DEPTH || group.conditions.is_empty() {
        return true;
    }
    match group.op {
        FilterLogicOp::And => group.conditions.iter().all(|node| match node {
            FilterNode::Group(sub) => matches_filter_group_record(row, sub, depth + 1),
            FilterNode::Condition(cond) => {
                let cell = resolve_record_field(row, &cond.field);
                eval_condition_cell(cell.as_ref(), cond)
            }
        }),
        FilterLogicOp::Or => group.conditions.iter().any(|node| match node {
            FilterNode::Group(sub) => matches_filter_group_record(row, sub, depth + 1),
            FilterNode::Condition(cond) => {
                let cell = resolve_record_field(row, &cond.field);
                eval_condition_cell(cell.as_ref(), cond)
            }
        }),
    }
}

fn matches_filter_group_value(data: &Value, group: &FilterGroup, depth: usize) -> bool {
    if depth > MAX_FILTER_DEPTH || group.conditions.is_empty() {
        return true;
    }
    match group.op {
        FilterLogicOp::And => group.conditions.iter().all(|node| match node {
            FilterNode::Group(sub) => matches_filter_group_value(data, sub, depth + 1),
            FilterNode::Condition(cond) => {
                let cell = data.as_object().and_then(|m| m.get(&cond.field));
                eval_condition_cell(cell, cond)
            }
        }),
        FilterLogicOp::Or => group.conditions.iter().any(|node| match node {
            FilterNode::Group(sub) => matches_filter_group_value(data, sub, depth + 1),
            FilterNode::Condition(cond) => {
                let cell = data.as_object().and_then(|m| m.get(&cond.field));
                eval_condition_cell(cell, cond)
            }
        }),
    }
}

fn resolve_record_field(row: &TableRecordView, field: &str) -> Option<Value> {
    if let Some(val) = row.data.as_object().and_then(|m| m.get(field)) {
        return Some(val.clone());
    }
    match field {
        "id" => Some(Value::String(row.id.to_string())),
        "created_at" => Some(Value::String(row.created_at.to_rfc3339())),
        "updated_at" => Some(Value::String(row.updated_at.to_rfc3339())),
        "body_markdown" => Some(Value::String(row.body_markdown.clone())),
        _ => None,
    }
}

fn eval_condition_cell(cell: Option<&Value>, cond: &FilterCondition) -> bool {
    match cond.op {
        FilterOperator::IsEmpty => is_cell_empty(cell),
        FilterOperator::IsNotEmpty => !is_cell_empty(cell),
        FilterOperator::Eq => {
            let target = cond.value.as_ref().unwrap_or(&Value::Null);
            cell_matches_eq(cell, target)
        }
        FilterOperator::Neq => {
            let target = cond.value.as_ref().unwrap_or(&Value::Null);
            !cell_matches_eq(cell, target)
        }
        FilterOperator::Contains => {
            let Some(target) = cond.value.as_ref() else {
                return false;
            };
            cell.is_some_and(|v| cell_contains(v, target))
        }
        FilterOperator::NotContains => {
            let Some(target) = cond.value.as_ref() else {
                return true;
            };
            !cell.is_some_and(|v| cell_contains(v, target))
        }
        FilterOperator::Gt => {
            compare_cell_target(cell, cond.value.as_ref()).is_some_and(Ordering::is_gt)
        }
        FilterOperator::Gte => {
            compare_cell_target(cell, cond.value.as_ref()).is_some_and(Ordering::is_ge)
        }
        FilterOperator::Lt => {
            compare_cell_target(cell, cond.value.as_ref()).is_some_and(Ordering::is_lt)
        }
        FilterOperator::Lte => {
            compare_cell_target(cell, cond.value.as_ref()).is_some_and(Ordering::is_le)
        }
        FilterOperator::In => {
            let Some(v) = cell else {
                return false;
            };
            let Some(target) = cond.value.as_ref() else {
                return false;
            };
            eval_in_operator(v, target)
        }
    }
}

fn cell_matches_eq(cell: Option<&Value>, target: &Value) -> bool {
    cell.is_some_and(|v| cell_equals(v, target)) || (cell.is_none() && target.is_null())
}

fn is_cell_empty(cell: Option<&Value>) -> bool {
    match cell {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.trim().is_empty(),
        Some(Value::Array(arr)) => arr.is_empty(),
        Some(Value::Object(map)) => {
            if map.is_empty() {
                true
            } else if let Some(start) = map.get("start") {
                start.as_str().map(str::trim).is_none_or(str::is_empty)
            } else {
                false
            }
        }
        Some(Value::Bool(_) | Value::Number(_)) => false,
    }
}

fn cell_equals(cell: &Value, target: &Value) -> bool {
    if let (Some(a), Some(b)) = (cell.as_f64(), target.as_f64()) {
        return (a - b).abs() <= f64::EPSILON;
    }
    if let (Value::Object(map), Value::String(t)) = (cell, target) {
        if let Some(start) = map.get("start").and_then(Value::as_str) {
            return start == t;
        }
        if let Some(id) = map.get("id").and_then(Value::as_str) {
            return id == t;
        }
    }
    cell == target
}

fn cell_contains(cell: &Value, target: &Value) -> bool {
    match cell {
        Value::String(haystack) => {
            let needle = scalar_to_string(target);
            haystack.to_lowercase().contains(&needle.to_lowercase())
        }
        Value::Array(items) => items.iter().any(|item| {
            if cell_equals(item, target) {
                return true;
            }
            if let (Value::String(a), Value::String(b)) = (item, target) {
                return a.eq_ignore_ascii_case(b);
            }
            false
        }),
        Value::Object(map) => {
            let needle = scalar_to_string(target).to_lowercase();
            map.values().any(|v| {
                v.as_str()
                    .is_some_and(|s| s.to_lowercase().contains(&needle))
            })
        }
        _ => false,
    }
}

fn eval_in_operator(cell: &Value, target: &Value) -> bool {
    let Some(allowed) = target.as_array() else {
        return cell_equals(cell, target);
    };
    if let Some(items) = cell.as_array() {
        return items
            .iter()
            .any(|item| allowed.iter().any(|cand| cell_equals(item, cand)));
    }
    allowed.iter().any(|cand| cell_equals(cell, cand))
}

fn compare_cell_target(cell: Option<&Value>, target: Option<&Value>) -> Option<Ordering> {
    let cell = cell?;
    let target = target?;
    if cell.is_null() || target.is_null() {
        return None;
    }
    if let (Some(a), Some(b)) = (as_f64_or_numeric_str(cell), as_f64_or_numeric_str(target)) {
        return a.partial_cmp(&b);
    }
    let lhs_str = extract_comparable_str(cell)?;
    let rhs_str = extract_comparable_str(target)?;
    Some(lhs_str.cmp(rhs_str))
}

fn as_f64_or_numeric_str(val: &Value) -> Option<f64> {
    match val {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite()),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|x| x.is_finite()),
        _ => None,
    }
}

fn extract_comparable_str(val: &Value) -> Option<&str> {
    match val {
        Value::String(s) => Some(s.as_str()),
        Value::Object(map) => map
            .get("start")
            .or_else(|| map.get("name"))
            .or_else(|| map.get("id"))
            .and_then(Value::as_str),
        _ => None,
    }
}

fn compare_records(a: &TableRecordView, b: &TableRecordView, sorts: &[SortRule]) -> Ordering {
    for rule in sorts {
        let va = resolve_record_field(a, &rule.field);
        let vb = resolve_record_field(b, &rule.field);
        let ord = compare_sort_values(va.as_ref(), vb.as_ref(), rule.dir);
        if ord != Ordering::Equal {
            return ord;
        }
    }
    Ordering::Equal
}

/// Compares two optional cell values with `NULLS LAST` semantics for both `asc` and `desc`.
fn compare_sort_values(a: Option<&Value>, b: Option<&Value>, dir: SortDir) -> Ordering {
    let a_null = a.is_none_or(Value::is_null);
    let b_null = b.is_none_or(Value::is_null);
    match (a_null, b_null) {
        (true, true) => return Ordering::Equal,
        (true, false) => return Ordering::Greater,
        (false, true) => return Ordering::Less,
        (false, false) => {}
    }

    let (Some(va), Some(vb)) = (a, b) else {
        return Ordering::Equal;
    };

    let base_ord = match (va, vb) {
        (Value::Number(na), Value::Number(nb)) => na
            .as_f64()
            .zip(nb.as_f64())
            .and_then(|(x, y)| x.partial_cmp(&y))
            .unwrap_or(Ordering::Equal),
        (Value::Bool(ba), Value::Bool(bb)) => ba.cmp(bb),
        (Value::String(sa), Value::String(sb)) => sa.cmp(sb),
        _ => group_key_string(va.clone()).cmp(&group_key_string(vb.clone())),
    };

    match dir {
        SortDir::Asc => base_ord,
        SortDir::Desc => base_ord.reverse(),
    }
}

fn scalar_to_string(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(scalar_to_string)
            .collect::<Vec<_>>()
            .join(", "),
        Value::Object(_) => val.to_string(),
    }
}

fn group_key_string(val: Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::String(s) => s,
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Array(arr) => arr
            .into_iter()
            .map(group_key_string)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(", "),
        Value::Object(map) => {
            if let Some(s) = map
                .get("start")
                .or_else(|| map.get("name"))
                .or_else(|| map.get("label"))
                .or_else(|| map.get("id"))
                .and_then(Value::as_str)
            {
                s.to_string()
            } else {
                Value::Object(map).to_string()
            }
        }
    }
}
