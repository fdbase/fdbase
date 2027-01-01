//! Advanced recursive AND/OR filter groups, multi-level sort, group persistence,
//! and backward-compatible `views_json` validation (`W21`).

use std::cmp::Ordering;
use std::collections::BTreeMap;

use fdbase_proto::AppError;
use fdbase_proto::dto::tables::TableRecordView;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Maximum saved views permitted per structured table.
pub const MAX_VIEWS_PER_TABLE: usize = 50;
/// Maximum nesting depth allowed in recursive `filter_group`.
pub const MAX_FILTER_DEPTH: usize = 16;
/// Maximum total leaf conditions allowed in a `filter_group`.
pub const MAX_FILTER_CONDITIONS: usize = 100;
/// Maximum sort levels allowed in a single view query.
pub const MAX_SORT_RULES: usize = 16;

/// Boolean combinator for a [`FilterGroup`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FilterLogicOp {
    And,
    Or,
}

/// Comparison operator for a leaf [`FilterCondition`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FilterOperator {
    Eq,
    Neq,
    Contains,
    NotContains,
    Gt,
    Gte,
    Lt,
    Lte,
    IsEmpty,
    IsNotEmpty,
    In,
}

/// Single leaf filter predicate targeting a field key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FilterCondition {
    pub field: String,
    pub op: FilterOperator,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
}

/// Recursive AND/OR filter group combining leaf conditions and nested sub-groups.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FilterGroup {
    pub op: FilterLogicOp,
    #[serde(default)]
    pub conditions: Vec<FilterNode>,
}

/// Element inside [`FilterGroup::conditions`]: either a nested group or a leaf condition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FilterNode {
    Group(FilterGroup),
    Condition(FilterCondition),
}

/// Sort direction (`asc` or `desc`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SortDir {
    #[default]
    Asc,
    Desc,
}

/// Single sort level in multi-level view sorting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SortRule {
    pub field: String,
    #[serde(default)]
    pub dir: SortDir,
}

/// Persistent grouping specification with collapsed group keys inside `views_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GroupByConfig {
    pub field: String,
    #[serde(default)]
    pub collapsed_groups: Vec<String>,
}

/// Grouped bucket of records returned by [`group_records`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecordGroup {
    pub key: String,
    pub collapsed: bool,
    pub records: Vec<TableRecordView>,
}

/// Extracted query parameters from a saved view entry in `views_json`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedViewQuery {
    pub filter_group: Option<FilterGroup>,
    pub sorts: Vec<SortRule>,
    pub group_by: Option<GroupByConfig>,
}

// ============================================================================
// Validation & Backward-Compatible `views_json` Persistence
// ============================================================================

/// Validates a recursive [`FilterGroup`] for depth, condition count, and non-empty field keys.
pub fn validate_filter_group(group: &FilterGroup) -> Result<(), AppError> {
    let mut count = 0_usize;
    validate_filter_group_inner(group, 0, &mut count)
}

fn validate_filter_group_inner(
    group: &FilterGroup,
    depth: usize,
    count: &mut usize,
) -> Result<(), AppError> {
    if depth > MAX_FILTER_DEPTH {
        return Err(AppError::BadRequest(format!(
            "filter_group exceeds maximum nesting depth ({MAX_FILTER_DEPTH})"
        )));
    }
    for node in &group.conditions {
        match node {
            FilterNode::Group(sub) => validate_filter_group_inner(sub, depth + 1, count)?,
            FilterNode::Condition(cond) => {
                *count += 1;
                if *count > MAX_FILTER_CONDITIONS {
                    return Err(AppError::BadRequest(format!(
                        "filter_group exceeds maximum of {MAX_FILTER_CONDITIONS} conditions"
                    )));
                }
                if cond.field.trim().is_empty() {
                    return Err(AppError::BadRequest(
                        "filter condition field must not be empty".into(),
                    ));
                }
                if cond.op == FilterOperator::In
                    && let Some(val) = &cond.value
                    && !val.is_array()
                {
                    return Err(AppError::BadRequest(
                        "filter operator 'in' expects an array value".into(),
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Validates multi-level [`SortRule`] list.
pub fn validate_sort_rules(sorts: &[SortRule]) -> Result<(), AppError> {
    if sorts.len() > MAX_SORT_RULES {
        return Err(AppError::BadRequest(format!(
            "sorts cannot exceed {MAX_SORT_RULES} levels"
        )));
    }
    for rule in sorts {
        if rule.field.trim().is_empty() {
            return Err(AppError::BadRequest(
                "sort rule field must not be empty".into(),
            ));
        }
    }
    Ok(())
}

/// Validates raw `views_json` array while preserving full backward compatibility with legacy
/// saved views (`filters` flat array, `sort_field`/`sort_dir`, `group_by_field`, camelCase NSH keys)
/// and strictly validating W21 `filter_group`, `sorts`, and `group_by` structures when present.
pub fn validate_views_json(views: Value) -> Result<Value, AppError> {
    let Some(arr) = views.as_array() else {
        return Err(AppError::BadRequest("views must be a JSON array".into()));
    };
    if arr.len() > MAX_VIEWS_PER_TABLE {
        return Err(AppError::BadRequest(format!(
            "table cannot define more than {MAX_VIEWS_PER_TABLE} views"
        )));
    }

    for (idx, item) in arr.iter().enumerate() {
        let Some(obj) = item.as_object() else {
            return Err(AppError::BadRequest(format!(
                "views[{idx}] must be a JSON object"
            )));
        };

        if let Some(fg_val) = obj.get("filter_group")
            && !fg_val.is_null()
        {
            let group: FilterGroup = serde_json::from_value(fg_val.clone()).map_err(|err| {
                AppError::BadRequest(format!("views[{idx}].filter_group is invalid: {err}"))
            })?;
            validate_filter_group(&group)?;
        }

        if let Some(legacy_filters) = obj.get("filters")
            && !legacy_filters.is_null()
            && !legacy_filters.is_array()
        {
            return Err(AppError::BadRequest(format!(
                "views[{idx}].filters must be a JSON array"
            )));
        }

        if let Some(sorts_val) = obj.get("sorts")
            && !sorts_val.is_null()
        {
            let sorts: Vec<SortRule> =
                serde_json::from_value(sorts_val.clone()).map_err(|err| {
                    AppError::BadRequest(format!("views[{idx}].sorts is invalid: {err}"))
                })?;
            validate_sort_rules(&sorts)?;
        }

        if let Some(gb_val) = obj.get("group_by")
            && !gb_val.is_null()
        {
            if let Some(s) = gb_val.as_str() {
                if s.trim().is_empty() {
                    return Err(AppError::BadRequest(format!(
                        "views[{idx}].group_by string must not be empty"
                    )));
                }
            } else {
                let gb: GroupByConfig = serde_json::from_value(gb_val.clone()).map_err(|err| {
                    AppError::BadRequest(format!("views[{idx}].group_by is invalid: {err}"))
                })?;
                if gb.field.trim().is_empty() {
                    return Err(AppError::BadRequest(format!(
                        "views[{idx}].group_by.field must not be empty"
                    )));
                }
            }
        }
    }

    Ok(views)
}

/// Converts a legacy flat `filters` JSON array (`[{ field, op?, value }]`) into an `AND`
/// [`FilterGroup`] for seamless backward compatibility.
#[must_use]
pub fn legacy_filters_to_filter_group(filters: &Value) -> Option<FilterGroup> {
    let arr = filters.as_array()?;
    let mut nodes = Vec::new();
    for item in arr {
        if let Ok(cond) = serde_json::from_value::<FilterCondition>(item.clone()) {
            if !cond.field.trim().is_empty() {
                nodes.push(FilterNode::Condition(cond));
            }
        } else if let Some(obj) = item.as_object()
            && let Some(field) = obj
                .get("field")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            let value = obj.get("value").cloned();
            nodes.push(FilterNode::Condition(FilterCondition {
                field: field.to_string(),
                op: FilterOperator::Eq,
                value,
            }));
        }
    }
    if nodes.is_empty() {
        None
    } else {
        Some(FilterGroup {
            op: FilterLogicOp::And,
            conditions: nodes,
        })
    }
}

/// Extracts a [`ResolvedViewQuery`] for a saved view ID from `data_tables.views_json`.
#[must_use]
pub fn resolve_saved_view_query(views_json: &Value, view_id: &str) -> Option<ResolvedViewQuery> {
    let arr = views_json.as_array()?;
    let view = arr.iter().find(|item| {
        item.as_object()
            .and_then(|o| o.get("id"))
            .and_then(Value::as_str)
            .is_some_and(|id| id == view_id)
    })?;
    let obj = view.as_object()?;

    let filter_group = obj
        .get("filter_group")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<FilterGroup>(v.clone()).ok())
        .or_else(|| obj.get("filters").and_then(legacy_filters_to_filter_group))
        .or_else(|| {
            let field = obj
                .get("filter_field")
                .or_else(|| obj.get("filterField"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "__all__")?;
            let value = obj
                .get("filter_value")
                .or_else(|| obj.get("filterValue"))
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())?;
            Some(FilterGroup {
                op: FilterLogicOp::And,
                conditions: vec![FilterNode::Condition(FilterCondition {
                    field: field.to_string(),
                    op: FilterOperator::Eq,
                    value: Some(Value::String(value.to_string())),
                })],
            })
        });

    let sorts = obj
        .get("sorts")
        .filter(|v| !v.is_null())
        .and_then(|v| serde_json::from_value::<Vec<SortRule>>(v.clone()).ok())
        .unwrap_or_else(|| {
            let Some(field) = obj
                .get("sort_field")
                .or_else(|| obj.get("sortKey"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Vec::new();
            };
            let dir_raw = obj
                .get("sort_dir")
                .or_else(|| obj.get("sortDirection"))
                .and_then(Value::as_str)
                .unwrap_or("asc");
            let dir = if dir_raw.eq_ignore_ascii_case("desc")
                || dir_raw.eq_ignore_ascii_case("descending")
            {
                SortDir::Desc
            } else {
                SortDir::Asc
            };
            vec![SortRule {
                field: field.to_string(),
                dir,
            }]
        });

    let group_by = obj.get("group_by").and_then(|v| {
        if let Some(s) = v.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            Some(GroupByConfig {
                field: s.to_string(),
                collapsed_groups: Vec::new(),
            })
        } else {
            serde_json::from_value::<GroupByConfig>(v.clone()).ok()
        }
    });

    Some(ResolvedViewQuery {
        filter_group,
        sorts,
        group_by,
    })
}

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
            cell.is_some_and(|v| cell_equals(v, target)) || (cell.is_none() && target.is_null())
        }
        FilterOperator::Neq => {
            let target = cond.value.as_ref().unwrap_or(&Value::Null);
            !cell.is_some_and(|v| cell_equals(v, target))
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

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{RecordId, SpaceId, TableId};
    use serde_json::json;

    use super::*;

    fn mk_record(data: Value) -> TableRecordView {
        TableRecordView {
            id: RecordId::new(),
            table_id: TableId::new(),
            space_id: SpaceId::new(),
            data,
            body_markdown: String::new(),
            created_by: None,
            updated_by: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        }
    }

    #[test]
    fn nested_and_or_filter_group_supports_all_operators() {
        let rows = vec![
            mk_record(json!({
                "title": "Launch Engine",
                "status": "doing",
                "score": 95,
                "tags": ["P0", "Backend"],
                "notes": "critical"
            })),
            mk_record(json!({
                "title": "Draft Docs",
                "status": "todo",
                "score": 60,
                "tags": ["Docs"],
                "notes": ""
            })),
            mk_record(json!({
                "title": "Fix Crash",
                "status": "done",
                "score": 82,
                "tags": ["P0", "QA"],
                "notes": "verified"
            })),
            mk_record(json!({
                "title": "Archive Legacy",
                "status": "done",
                "score": 40,
                "tags": [],
                "notes": null
            })),
        ];

        // (status IN ["doing", "done"]) AND (score >= 80 OR notes is_empty) AND (title not_contains "Archive")
        let group: FilterGroup = serde_json::from_value(json!({
            "op": "and",
            "conditions": [
                { "field": "status", "op": "in", "value": ["doing", "done"] },
                {
                    "op": "or",
                    "conditions": [
                        { "field": "score", "op": "gte", "value": 80 },
                        { "field": "notes", "op": "is_empty" }
                    ]
                },
                { "field": "title", "op": "not_contains", "value": "archive" }
            ]
        }))
        .unwrap_or(FilterGroup {
            op: FilterLogicOp::And,
            conditions: Vec::new(),
        });

        let result = apply_view_query(&rows, Some(&group), &[]);
        let titles: Vec<&str> = result
            .iter()
            .filter_map(|r| r.data["title"].as_str())
            .collect();
        assert_eq!(titles, vec!["Launch Engine", "Fix Crash"]);

        // Test remaining operators: eq, neq, contains, gt, lt, lte, is_not_empty
        let extra = FilterGroup {
            op: FilterLogicOp::And,
            conditions: vec![
                FilterNode::Condition(FilterCondition {
                    field: "tags".to_string(),
                    op: FilterOperator::Contains,
                    value: Some(json!("P0")),
                }),
                FilterNode::Condition(FilterCondition {
                    field: "score".to_string(),
                    op: FilterOperator::Gt,
                    value: Some(json!(80)),
                }),
                FilterNode::Condition(FilterCondition {
                    field: "score".to_string(),
                    op: FilterOperator::Lt,
                    value: Some(json!(90)),
                }),
                FilterNode::Condition(FilterCondition {
                    field: "status".to_string(),
                    op: FilterOperator::Neq,
                    value: Some(json!("todo")),
                }),
                FilterNode::Condition(FilterCondition {
                    field: "notes".to_string(),
                    op: FilterOperator::IsNotEmpty,
                    value: None,
                }),
            ],
        };
        let extra_res = apply_view_query(&rows, Some(&extra), &[]);
        assert_eq!(extra_res.len(), 1);
        assert_eq!(extra_res[0].data["title"], json!("Fix Crash"));
    }

    #[test]
    fn multi_level_sort_and_grouping_work_with_nulls_last() {
        let rows = vec![
            mk_record(json!({ "priority": "P1", "score": 20, "title": "B" })),
            mk_record(json!({ "priority": "P0", "score": 10, "title": "C" })),
            mk_record(json!({ "priority": "P0", "score": 30, "title": "A" })),
            mk_record(json!({ "priority": "P1", "score": null, "title": "D" })),
        ];

        let sorts = vec![
            SortRule {
                field: "priority".to_string(),
                dir: SortDir::Asc,
            },
            SortRule {
                field: "score".to_string(),
                dir: SortDir::Desc,
            },
        ];

        let sorted = apply_view_query(&rows, None, &sorts);
        let titles: Vec<&str> = sorted
            .iter()
            .filter_map(|r| r.data["title"].as_str())
            .collect();
        assert_eq!(titles, vec!["A", "C", "B", "D"]);

        let grouped = group_records(
            &sorted,
            &GroupByConfig {
                field: "priority".to_string(),
                collapsed_groups: vec!["P1".to_string()],
            },
        );
        assert_eq!(grouped.len(), 2);
        assert_eq!(grouped[0].key, "P0");
        assert!(!grouped[0].collapsed);
        assert_eq!(grouped[0].records.len(), 2);
        assert_eq!(grouped[1].key, "P1");
        assert!(grouped[1].collapsed);
        assert_eq!(grouped[1].records.len(), 2);
    }

    #[test]
    fn views_json_roundtrip_supports_w21_and_legacy_filters() {
        let payload = json!([
            {
                "id": "v_adv",
                "name": "Priority Board",
                "kind": "kanban",
                "filter_group": {
                    "op": "and",
                    "conditions": [
                        { "field": "status", "op": "neq", "value": "archived" },
                        {
                            "op": "or",
                            "conditions": [
                                { "field": "priority", "op": "eq", "value": "P0" },
                                { "field": "score", "op": "gte", "value": 90 }
                            ]
                        }
                    ]
                },
                "sorts": [
                    { "field": "priority", "dir": "asc" },
                    { "field": "score", "dir": "desc" }
                ],
                "group_by": {
                    "field": "status",
                    "collapsed_groups": ["done"]
                }
            },
            {
                "id": "v_legacy",
                "name": "Legacy View",
                "kind": "grid",
                "filters": [
                    { "field": "status", "op": "eq", "value": "todo" }
                ],
                "sort_field": "score",
                "sort_dir": "desc"
            }
        ]);

        let validated = validate_views_json(payload.clone());
        assert_eq!(validated.ok(), Some(payload.clone()));

        let resolved_adv = resolve_saved_view_query(&payload, "v_adv");
        assert!(resolved_adv.is_some());
        if let Some(q) = resolved_adv {
            assert_eq!(q.sorts.len(), 2);
            assert_eq!(
                q.group_by,
                Some(GroupByConfig {
                    field: "status".to_string(),
                    collapsed_groups: vec!["done".to_string()],
                })
            );
            assert!(q.filter_group.is_some());
        }

        let resolved_legacy = resolve_saved_view_query(&payload, "v_legacy");
        assert!(resolved_legacy.is_some());
        if let Some(q) = resolved_legacy {
            assert!(q.filter_group.is_some());
            assert_eq!(q.sorts.len(), 1);
            assert_eq!(q.sorts[0].dir, SortDir::Desc);
        }

        // Invalid sort direction rejected
        assert!(
            validate_views_json(json!([
                { "id": "bad", "sorts": [{ "field": "score", "dir": "sideways" }] }
            ]))
            .is_err()
        );

        // Invalid filter_group operator rejected
        assert!(
            validate_views_json(json!([
                { "id": "bad", "filter_group": { "op": "xor", "conditions": [] } }
            ]))
            .is_err()
        );

        // Excessively deep filter_group rejected
        let mut deep = FilterGroup {
            op: FilterLogicOp::And,
            conditions: Vec::new(),
        };
        for _ in 0..20 {
            deep = FilterGroup {
                op: FilterLogicOp::Or,
                conditions: vec![FilterNode::Group(deep)],
            };
        }
        assert!(validate_filter_group(&deep).is_err());

        // Empty group_by.field rejected, string group_by accepted
        assert!(validate_views_json(json!([{ "id": "ok", "group_by": "status" }])).is_ok());
        assert!(
            validate_views_json(json!([{ "id": "bad", "group_by": { "field": "  " } }])).is_err()
        );
    }

    #[test]
    fn filter_lte_date_range_and_multi_select_in_intersection_work() {
        let rows = vec![
            mk_record(json!({
                "title": "Sprint 1",
                "schedule": { "start": "2026-05-01", "end": "2026-05-07" },
                "tags": ["P0", "UI"]
            })),
            mk_record(json!({
                "title": "Sprint 2",
                "schedule": { "start": "2026-06-01", "end": "2026-06-07" },
                "tags": ["P2", "Docs"]
            })),
        ];

        let fg: FilterGroup = serde_json::from_value(json!({
            "op": "and",
            "conditions": [
                { "field": "schedule", "op": "lte", "value": "2026-05-15" },
                { "field": "tags", "op": "in", "value": ["P0", "P1"] }
            ]
        }))
        .unwrap_or(FilterGroup {
            op: FilterLogicOp::And,
            conditions: Vec::new(),
        });

        let res = apply_view_query(
            &rows,
            Some(&fg),
            &[SortRule {
                field: "schedule".to_string(),
                dir: SortDir::Asc,
            }],
        );
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].data["title"], json!("Sprint 1"));
    }
}
