//! Advanced recursive AND/OR filter groups, multi-level sort, group persistence,
//! and backward-compatible `views_json` validation (`W21`).

use std::collections::HashSet;

use fdbase_proto::AppError;
use fdbase_proto::dto::tables::TableRecordView;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

mod eval;

pub use eval::{apply_view_query, group_records, matches_filter_group};

/// Maximum saved views permitted per structured table.
pub const MAX_VIEWS_PER_TABLE: usize = 50;
/// Maximum nesting depth allowed in recursive `filter_group`.
pub const MAX_FILTER_DEPTH: usize = 16;
/// Maximum total leaf conditions allowed in a `filter_group`.
pub const MAX_FILTER_CONDITIONS: usize = 100;
/// Maximum sort levels allowed in a single view query.
pub const MAX_SORT_RULES: usize = 16;
/// Safety upper bound on rows scanned in memory when a view query filters or sorts
/// on computed (`formula`/`rollup`) columns.
pub const MAX_COMPUTED_SCAN_ROWS: i64 = 5000;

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

/// Collects all unique field keys referenced by a recursive [`FilterGroup`].
#[must_use]
pub fn filter_group_referenced_fields(group: &FilterGroup) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    collect_filter_group_fields(group, &mut out, &mut seen, 0);
    out
}

fn collect_filter_group_fields(
    group: &FilterGroup,
    out: &mut Vec<String>,
    seen: &mut HashSet<String>,
    depth: usize,
) {
    if depth > MAX_FILTER_DEPTH {
        return;
    }
    for node in &group.conditions {
        match node {
            FilterNode::Group(sub) => collect_filter_group_fields(sub, out, seen, depth + 1),
            FilterNode::Condition(cond) => {
                let key = cond.field.trim();
                if !key.is_empty() && seen.insert(key.to_string()) {
                    out.push(key.to_string());
                }
            }
        }
    }
}

/// Collects all unique field keys referenced by a slice of [`SortRule`]s.
#[must_use]
pub fn sort_rules_referenced_fields(sorts: &[SortRule]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for rule in sorts {
        let key = rule.field.trim();
        if !key.is_empty() && seen.insert(key.to_string()) {
            out.push(key.to_string());
        }
    }
    out
}

/// Prunes all dangling references to a deleted field key from `data_tables.views_json`.
///
/// Cleans legacy scalar view fields (`group_by_field`, `date_field`, `cover_field`,
/// `sort_field`/`sortKey`, `filter_field`/`filterField`), W21 `filter_group`, `sorts`,
/// `group_by`, legacy `filters`, column visibility/order arrays, `column_widths`, and
/// dashboard `widgets` configs without disturbing unrelated view settings.
#[must_use]
pub fn prune_field_from_views_json(views_json: &Value, deleted_key: &str) -> Value {
    let Some(arr) = views_json.as_array() else {
        return views_json.clone();
    };
    let pruned: Vec<Value> = arr
        .iter()
        .map(|entry| prune_field_from_view_entry(entry, deleted_key))
        .collect();
    Value::Array(pruned)
}

fn prune_field_from_view_entry(entry: &Value, deleted_key: &str) -> Value {
    let Some(obj) = entry.as_object() else {
        return entry.clone();
    };
    let mut map: Map<String, Value> = obj.clone();

    // Legacy single-field scalar references
    for scalar_key in ["group_by_field", "date_field", "cover_field"] {
        if map.get(scalar_key).and_then(Value::as_str) == Some(deleted_key) {
            map.remove(scalar_key);
        }
    }
    if map.get("sort_field").and_then(Value::as_str) == Some(deleted_key) {
        map.remove("sort_field");
        map.remove("sort_dir");
    }
    if map.get("sortKey").and_then(Value::as_str) == Some(deleted_key) {
        map.remove("sortKey");
        map.remove("sortDirection");
    }
    if map.get("filter_field").and_then(Value::as_str) == Some(deleted_key) {
        map.remove("filter_field");
        map.remove("filter_value");
    }
    if map.get("filterField").and_then(Value::as_str) == Some(deleted_key) {
        map.remove("filterField");
        map.remove("filterValue");
    }

    // W21 group_by (string or { field, collapsed_groups })
    if let Some(gb) = map.get("group_by") {
        let matches_deleted = gb.as_str() == Some(deleted_key)
            || gb
                .as_object()
                .and_then(|o| o.get("field"))
                .and_then(Value::as_str)
                == Some(deleted_key);
        if matches_deleted {
            map.remove("group_by");
        }
    }

    // W21 multi-level sorts
    if let Some(Value::Array(sorts)) = map.get_mut("sorts") {
        sorts.retain(|item| {
            item.as_object()
                .and_then(|o| o.get("field"))
                .and_then(Value::as_str)
                != Some(deleted_key)
        });
    }

    // Legacy flat filters array
    if let Some(Value::Array(filters)) = map.get_mut("filters") {
        filters.retain(|item| {
            item.as_object()
                .and_then(|o| o.get("field"))
                .and_then(Value::as_str)
                != Some(deleted_key)
        });
    }

    // W21 recursive filter_group
    if let Some(fg_val) = map.get("filter_group").cloned()
        && !fg_val.is_null()
    {
        match prune_filter_group_value(&fg_val, deleted_key, 0) {
            Some(pruned_fg) => {
                map.insert("filter_group".to_string(), pruned_fg);
            }
            None => {
                map.remove("filter_group");
            }
        }
    }

    // Field key string lists (visibility / order / card fields)
    for list_key in [
        "visible_fields",
        "hidden_fields",
        "field_order",
        "card_fields",
        "column_order",
    ] {
        if let Some(Value::Array(items)) = map.get_mut(list_key) {
            items.retain(|v| v.as_str() != Some(deleted_key));
        }
    }

    // Column width map
    if let Some(Value::Object(widths)) = map.get_mut("column_widths") {
        widths.remove(deleted_key);
    }

    // Dashboard widgets referencing table fields
    if let Some(Value::Array(widgets)) = map.get_mut("widgets") {
        for widget in widgets.iter_mut() {
            if let Some(wobj) = widget.as_object_mut() {
                if let Some(gb) = wobj.get("group_by") {
                    let matches = gb.as_str() == Some(deleted_key)
                        || gb
                            .as_object()
                            .and_then(|o| o.get("field"))
                            .and_then(Value::as_str)
                            == Some(deleted_key);
                    if matches {
                        wobj.remove("group_by");
                    }
                }
                if let Some(Value::Array(wfilters)) = wobj.get_mut("filters") {
                    wfilters.retain(|f| {
                        f.as_object()
                            .and_then(|o| o.get("field"))
                            .and_then(Value::as_str)
                            != Some(deleted_key)
                    });
                }
                if let Some(Value::Array(wmetrics)) = wobj.get_mut("metrics") {
                    wmetrics.retain(|m| {
                        m.as_object()
                            .and_then(|o| o.get("field"))
                            .and_then(Value::as_str)
                            != Some(deleted_key)
                    });
                }
            }
        }
    }

    Value::Object(map)
}

fn prune_filter_group_value(val: &Value, deleted_key: &str, depth: usize) -> Option<Value> {
    if depth > MAX_FILTER_DEPTH {
        return Some(val.clone());
    }
    let obj = val.as_object()?;
    let conditions = obj.get("conditions").and_then(Value::as_array)?;
    let mut kept = Vec::with_capacity(conditions.len());
    for node in conditions {
        let Some(nobj) = node.as_object() else {
            continue;
        };
        if nobj.contains_key("conditions") {
            if let Some(pruned_sub) = prune_filter_group_value(node, deleted_key, depth + 1) {
                kept.push(pruned_sub);
            }
        } else if nobj.get("field").and_then(Value::as_str) != Some(deleted_key) {
            kept.push(node.clone());
        }
    }
    if kept.is_empty() {
        return None;
    }
    let mut next = obj.clone();
    next.insert("conditions".to_string(), Value::Array(kept));
    Some(Value::Object(next))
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
            version: 1,
            row_seq: None,
            parent_record_id: None,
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

    #[test]
    fn neq_operator_is_exact_complement_of_eq_for_missing_and_null_cells() {
        let rows = vec![
            mk_record(json!({ "title": "has_val", "note": "hi" })),
            mk_record(json!({ "title": "has_null", "note": null })),
            mk_record(json!({ "title": "missing_key" })),
        ];

        let eq_null = FilterGroup {
            op: FilterLogicOp::And,
            conditions: vec![FilterNode::Condition(FilterCondition {
                field: "note".to_string(),
                op: FilterOperator::Eq,
                value: Some(Value::Null),
            })],
        };
        let neq_null = FilterGroup {
            op: FilterLogicOp::And,
            conditions: vec![FilterNode::Condition(FilterCondition {
                field: "note".to_string(),
                op: FilterOperator::Neq,
                value: Some(Value::Null),
            })],
        };

        let eq_rows = apply_view_query(&rows, Some(&eq_null), &[]);
        let eq_titles: Vec<&str> = eq_rows
            .iter()
            .filter_map(|r| r.data["title"].as_str())
            .collect();
        let neq_rows = apply_view_query(&rows, Some(&neq_null), &[]);
        let neq_titles: Vec<&str> = neq_rows
            .iter()
            .filter_map(|r| r.data["title"].as_str())
            .collect();

        assert_eq!(eq_titles, vec!["has_null", "missing_key"]);
        assert_eq!(neq_titles, vec!["has_val"]);
    }

    #[test]
    fn prune_field_from_views_json_removes_dangling_refs_across_legacy_w21_and_dashboard() {
        let views = json!([
            {
                "id": "v1",
                "name": "Board",
                "kind": "kanban",
                "group_by_field": "status",
                "sort_field": "status",
                "sort_dir": "asc",
                "filter_field": "status",
                "filter_value": "open",
                "group_by": { "field": "status", "collapsed_groups": ["done"] },
                "sorts": [
                    { "field": "status", "dir": "asc" },
                    { "field": "score", "dir": "desc" }
                ],
                "filter_group": {
                    "op": "and",
                    "conditions": [
                        { "field": "status", "op": "eq", "value": "open" },
                        {
                            "op": "or",
                            "conditions": [
                                { "field": "status", "op": "is_not_empty" }
                            ]
                        },
                        { "field": "score", "op": "gte", "value": 10 }
                    ]
                },
                "hidden_fields": ["status", "notes"],
                "column_widths": { "status": 140, "score": 120 }
            },
            {
                "id": "v_dash",
                "name": "Metrics",
                "kind": "dashboard",
                "widgets": [
                    {
                        "id": "w1",
                        "group_by": { "field": "status" },
                        "filters": [{ "field": "status", "op": "eq", "value": "open" }]
                    }
                ]
            }
        ]);

        let pruned = prune_field_from_views_json(&views, "status");
        let v1 = &pruned[0];
        assert!(v1.get("group_by_field").is_none());
        assert!(v1.get("sort_field").is_none());
        assert!(v1.get("sort_dir").is_none());
        assert!(v1.get("filter_field").is_none());
        assert!(v1.get("filter_value").is_none());
        assert!(v1.get("group_by").is_none());
        assert_eq!(v1["sorts"], json!([{ "field": "score", "dir": "desc" }]));
        assert_eq!(
            v1["filter_group"],
            json!({
                "op": "and",
                "conditions": [{ "field": "score", "op": "gte", "value": 10 }]
            })
        );
        assert_eq!(v1["hidden_fields"], json!(["notes"]));
        assert_eq!(v1["column_widths"], json!({ "score": 120 }));

        let w1 = &pruned[1]["widgets"][0];
        assert!(w1.get("group_by").is_none());
        assert_eq!(w1["filters"], json!([]));
    }
}
