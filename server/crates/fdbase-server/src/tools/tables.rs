//! AI-native structured table tools for Chat/MCP (`ToolRegistry`) and shared execution/truncation
//! helpers reused by `bot_tools`.

use std::collections::HashSet;
use std::str::FromStr;

use fdbase_mod_tables::{FilterGroup, SortRule, StrongFieldType, TablesService};
use fdbase_proto::dto::tables::{
    CreateFieldRequest, CreateTableRequest, QueryRecordsRequest, TableAggregateRequest,
    TableRecordView, TableViewConfig,
};
use fdbase_proto::{AppError, Principal, RecordId, SpaceId, TableId};
use serde_json::{Map, Value, json};

/// Hard character budget for serialized table tool outputs so LLM context never explodes.
pub const MAX_TABLE_TOOL_CHARS: usize = 12_000;

/// Maximum characters preserved per row's `body_markdown` preview in AI query responses.
pub const MAX_ROW_BODY_PREVIEW_CHARS: usize = 300;

/// Maximum characters preserved for an individual string cell in AI query responses.
const MAX_CELL_STRING_CHARS: usize = 1_200;

// ============================================================================
// Shared Argument Parsers, Budget Truncation & Query Helpers
// ============================================================================

pub fn parse_table_id_arg(args: &Value, tool_name: &str) -> Result<TableId, AppError> {
    let raw = args
        .get("table_id")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::BadRequest(format!("{tool_name} requires a 'table_id' UUID")))?;
    TableId::from_str(raw)
        .map_err(|err| AppError::BadRequest(format!("invalid table_id '{raw}': {err}")))
}

pub fn parse_record_id_arg(args: &Value, tool_name: &str) -> Result<RecordId, AppError> {
    let raw = args
        .get("record_id")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::BadRequest(format!("{tool_name} requires a 'record_id' UUID")))?;
    RecordId::from_str(raw)
        .map_err(|err| AppError::BadRequest(format!("invalid record_id '{raw}': {err}")))
}

pub fn parse_optional_body_markdown(args: &Value) -> Result<Option<String>, AppError> {
    match args.get("body_markdown") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(AppError::BadRequest(
            "'body_markdown' must be a string when provided".into(),
        )),
    }
}

pub fn parse_create_record_args(
    args: &Value,
    tool_name: &str,
) -> Result<(TableId, Value, Option<String>), AppError> {
    let table_id = parse_table_id_arg(args, tool_name)?;
    let data = args
        .get("data")
        .filter(|v| v.is_object())
        .cloned()
        .ok_or_else(|| {
            AppError::BadRequest(format!("{tool_name} requires a JSON object 'data'"))
        })?;
    let body_markdown = parse_optional_body_markdown(args)?;
    Ok((table_id, data, body_markdown))
}

pub fn parse_update_record_args(
    args: &Value,
    tool_name: &str,
) -> Result<(TableId, RecordId, Value, Option<String>), AppError> {
    let table_id = parse_table_id_arg(args, tool_name)?;
    let record_id = parse_record_id_arg(args, tool_name)?;
    let body_markdown = parse_optional_body_markdown(args)?;
    let data = match args.get("data") {
        Some(v) if v.is_object() => v.clone(),
        None | Some(Value::Null) if body_markdown.is_some() => json!({}),
        _ => {
            return Err(AppError::BadRequest(format!(
                "{tool_name} requires a JSON object 'data' (or 'body_markdown')"
            )));
        }
    };
    Ok((table_id, record_id, data, body_markdown))
}

pub fn parse_create_table_args(
    space_id: SpaceId,
    args: &Value,
    tool_name: &str,
) -> Result<CreateTableRequest, AppError> {
    let name = args
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::BadRequest(format!("{tool_name} requires a non-empty 'name'")))?
        .to_string();
    let description = args
        .get("description")
        .and_then(Value::as_str)
        .map(str::to_string);
    let icon = args.get("icon").and_then(Value::as_str).map(str::to_string);
    let fields: Option<Vec<CreateFieldRequest>> = match args.get("fields").filter(|v| !v.is_null())
    {
        None => None,
        Some(Value::Array(items)) => {
            let mut parsed = Vec::with_capacity(items.len());
            for item in items {
                parsed.push(parse_strong_create_field_arg(item)?);
            }
            Some(parsed)
        }
        Some(_) => {
            return Err(AppError::BadRequest(
                "invalid 'fields' specification: expected an array".into(),
            ));
        }
    };
    let views: Option<Vec<TableViewConfig>> = args
        .get("views")
        .filter(|v| !v.is_null())
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|err| AppError::BadRequest(format!("invalid 'views' specification: {err}")))?;
    Ok(CreateTableRequest {
        space_id,
        name,
        description,
        icon,
        fields,
        views,
    })
}

/// Parses a single field definition accepting any of the 27+ [`StrongFieldType`] names
/// directly in `field_type` by normalizing to PG storage [`FieldType`] + `options_json.semantic_type`.
pub fn parse_strong_create_field_arg(item: &Value) -> Result<CreateFieldRequest, AppError> {
    let mut normalized = item.clone();
    if let Some(obj) = normalized.as_object_mut()
        && let Some(raw_ft) = obj
            .get("field_type")
            .and_then(Value::as_str)
            .map(str::to_string)
        && let Ok(strong) = raw_ft.parse::<StrongFieldType>()
    {
        let base_ft = strong.to_storage_field_type();
        obj.insert(
            "field_type".to_string(),
            Value::String(base_ft.as_str().to_string()),
        );
        if strong.as_str() != base_ft.as_str() {
            let opts = obj
                .entry("options_json".to_string())
                .or_insert_with(|| json!({}));
            if let Some(opts_map) = opts.as_object_mut()
                && !opts_map.contains_key("semantic_type")
                && !opts_map.contains_key("kind")
            {
                opts_map.insert(
                    "semantic_type".to_string(),
                    Value::String(strong.as_str().to_string()),
                );
            }
        }
    }
    serde_json::from_value(normalized)
        .map_err(|err| AppError::BadRequest(format!("invalid field specification: {err}")))
}

/// Truncates a string to `max_chars` Unicode scalar values, returning `(preview, was_truncated)`.
#[must_use]
pub fn truncate_preview_chars(raw: &str, max_chars: usize) -> (String, bool) {
    let mut chars = raw.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        (format!("{prefix}…"), true)
    } else {
        (prefix, false)
    }
}

/// Projects optional `field_keys`, truncates per-row `body_markdown` to `MAX_ROW_BODY_PREVIEW_CHARS`
/// and oversized string cells, and caps the serialized rows array to `max_chars`.
///
/// Returns `(projected_rows, truncated)`.
#[must_use]
pub fn project_and_budget_records(
    records: &[TableRecordView],
    total: i64,
    offset: i64,
    field_keys: Option<&[String]>,
    max_chars: usize,
) -> (Vec<Value>, bool) {
    let projection: Option<HashSet<&str>> = field_keys
        .filter(|keys| !keys.is_empty())
        .map(|keys| keys.iter().map(String::as_str).collect());

    let mut out = Vec::with_capacity(records.len());
    let mut used_chars = 0usize;
    let mut truncated = false;

    for rec in records {
        let mut cell_map = Map::new();
        if let Some(obj) = rec.data.as_object() {
            for (k, v) in obj {
                if let Some(ref allowed) = projection
                    && !allowed.contains(k.as_str())
                {
                    continue;
                }
                let sanitized = match v {
                    Value::String(s) => {
                        let (preview, was_cut) = truncate_preview_chars(s, MAX_CELL_STRING_CHARS);
                        if was_cut {
                            truncated = true;
                        }
                        Value::String(preview)
                    }
                    other => other.clone(),
                };
                cell_map.insert(k.clone(), sanitized);
            }
        }

        let (body_preview, body_cut) =
            truncate_preview_chars(&rec.body_markdown, MAX_ROW_BODY_PREVIEW_CHARS);
        if body_cut {
            truncated = true;
        }

        let mut row_obj = Map::new();
        row_obj.insert("id".to_string(), json!(rec.id));
        row_obj.insert("data".to_string(), Value::Object(cell_map));
        if !body_preview.is_empty() {
            row_obj.insert("body_markdown".to_string(), Value::String(body_preview));
        }
        row_obj.insert("created_at".to_string(), json!(rec.created_at));
        row_obj.insert("updated_at".to_string(), json!(rec.updated_at));
        let row_val = Value::Object(row_obj);

        let row_len = serde_json::to_string(&row_val).map_or(0, |s| s.len()) + 1;
        if !out.is_empty() && used_chars.saturating_add(row_len) > max_chars {
            truncated = true;
            break;
        }
        used_chars = used_chars.saturating_add(row_len);
        out.push(row_val);
    }

    let returned_end = offset.saturating_add(out.len() as i64);
    if returned_end < total || out.len() < records.len() {
        truncated = true;
    }

    (out, truncated)
}

/// Shared execution for `table_get_schema` and `tables_get_schema`.
pub async fn exec_table_get_schema_shared(
    tables: &TablesService,
    principal: &Principal,
    space_id: SpaceId,
    args: &Value,
    tool_name: &str,
) -> Result<(String, Value), AppError> {
    let table_id = parse_table_id_arg(args, tool_name)?;
    let detail = tables.get_table(principal, table_id).await?;
    if detail.table.space_id != space_id {
        return Err(AppError::Forbidden(format!(
            "table '{table_id}' does not belong to space '{space_id}'"
        )));
    }

    let fields: Vec<Value> = detail
        .fields
        .iter()
        .map(|f| {
            let semantic = StrongFieldType::from_field(f);
            json!({
                "id": f.id,
                "key": f.key,
                "name": f.name,
                "field_type": f.field_type,
                "semantic_type": semantic.as_str(),
                "computed": semantic.is_computed(),
                "required": f.required,
                "options_json": f.options_json,
                "position": f.position,
            })
        })
        .collect();

    let summary = format!(
        "Loaded schema for table '{}' ({} field(s), {} record(s))",
        detail.table.name,
        fields.len(),
        detail.table.record_count
    );
    let payload = json!({
        "table_id": detail.table.id,
        "name": detail.table.name,
        "slug": detail.table.slug,
        "description": detail.table.description,
        "icon": detail.table.icon,
        "field_count": detail.table.field_count,
        "record_count": detail.table.record_count,
        "fields": fields,
        "views": detail.table.views_json,
    });
    Ok((summary, payload))
}

/// Shared execution for `table_query` and `tables_query_rows` with view/filter/sort/projection
/// and strict `MAX_TABLE_TOOL_CHARS` context truncation.
pub async fn exec_table_query_shared(
    tables: &TablesService,
    principal: &Principal,
    space_id: SpaceId,
    args: &Value,
    tool_name: &str,
    default_limit: i64,
    max_limit: i64,
) -> Result<(String, Value), AppError> {
    let table_id = parse_table_id_arg(args, tool_name)?;
    let summary = tables.get_table_summary(principal, table_id).await?;
    if summary.space_id != space_id {
        return Err(AppError::Forbidden(format!(
            "table '{table_id}' does not belong to space '{space_id}'"
        )));
    }

    let q = args
        .get("q")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let view_id = args
        .get("view_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let filter_field = args
        .get("filter_field")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let filter_value = args
        .get("filter_value")
        .and_then(Value::as_str)
        .map(str::to_string);
    let sort_field = args
        .get("sort_field")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let sort_dir = args
        .get("sort_dir")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let limit = args
        .get("limit")
        .and_then(Value::as_i64)
        .unwrap_or(default_limit)
        .clamp(1, max_limit);
    let offset = args
        .get("offset")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);

    let filter_group: Option<FilterGroup> = args
        .get("filter_group")
        .filter(|v| !v.is_null())
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|err| AppError::BadRequest(format!("invalid 'filter_group': {err}")))?;
    let sorts: Option<Vec<SortRule>> = args
        .get("sorts")
        .filter(|v| !v.is_null())
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|err| AppError::BadRequest(format!("invalid 'sorts': {err}")))?;
    let fields_proj: Option<Vec<String>> = args
        .get("fields")
        .filter(|v| !v.is_null())
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|err| AppError::BadRequest(format!("invalid 'fields' array: {err}")))?;

    let res = tables
        .query_records_with_view(
            principal,
            table_id,
            QueryRecordsRequest {
                q,
                filter_field,
                filter_value,
                sort_field,
                sort_dir,
                limit: Some(limit),
                offset: Some(offset),
            },
            filter_group,
            sorts,
            view_id.as_deref(),
        )
        .await?;

    let (records, truncated) = project_and_budget_records(
        &res.records,
        res.total,
        offset,
        fields_proj.as_deref(),
        MAX_TABLE_TOOL_CHARS,
    );
    let returned = records.len();

    let text_summary = format!(
        "Returned {returned} of {} record(s) from '{}'{trunc_note}",
        res.total,
        summary.name,
        trunc_note = if truncated { " (truncated)" } else { "" }
    );
    let payload = json!({
        "table_id": table_id,
        "table_name": summary.name,
        "total": res.total,
        "returned": returned,
        "offset": offset,
        "truncated": truncated,
        "records": records,
    });
    Ok((text_summary, payload))
}

/// Shared execution for `table_aggregate` and `tables_aggregate`.
pub async fn exec_table_aggregate_shared(
    tables: &TablesService,
    principal: &Principal,
    space_id: SpaceId,
    args: &Value,
    tool_name: &str,
) -> Result<(String, Value), AppError> {
    let table_id = parse_table_id_arg(args, tool_name)?;
    let summary = tables.get_table_summary(principal, table_id).await?;
    if summary.space_id != space_id {
        return Err(AppError::Forbidden(format!(
            "table '{table_id}' does not belong to space '{space_id}'"
        )));
    }

    let agg_source = args.get("aggregate").unwrap_or(args).clone();
    let req: TableAggregateRequest = serde_json::from_value(agg_source)
        .map_err(|err| AppError::BadRequest(format!("invalid aggregation request: {err}")))?;

    let res = tables.aggregate_table(principal, table_id, req).await?;
    let mut rows = Vec::with_capacity(res.rows.len());
    let mut used = 0usize;
    let mut truncated = false;
    for row in &res.rows {
        let val = serde_json::to_value(row).unwrap_or(Value::Null);
        let len = serde_json::to_string(&val).map_or(0, |s| s.len()) + 1;
        if !rows.is_empty() && used.saturating_add(len) > MAX_TABLE_TOOL_CHARS {
            truncated = true;
            break;
        }
        used = used.saturating_add(len);
        rows.push(val);
    }
    if (rows.len() as i64) < res.total_groups {
        truncated = true;
    }

    let text_summary = format!(
        "Aggregated '{}' into {} group(s) (total: {})",
        summary.name,
        rows.len(),
        res.total_groups
    );
    let payload = json!({
        "table_id": table_id,
        "table_name": summary.name,
        "total_groups": res.total_groups,
        "returned": rows.len(),
        "truncated": truncated,
        "rows": rows,
    });
    Ok((text_summary, payload))
}

/// Canonical JSON Schema for AI query parameters (shared by `table_query` and `tables_query_rows`).
#[must_use]
pub fn query_tool_parameters_schema(max_limit: i64) -> Value {
    json!({
        "type": "object",
        "required": ["table_id"],
        "properties": {
            "table_id": { "type": "string", "format": "uuid" },
            "q": { "type": "string", "description": "Optional full-row substring search" },
            "view_id": { "type": "string", "description": "Optional saved view ID from views_json" },
            "filter_group": { "type": "object", "description": "Optional recursive AND/OR FilterGroup" },
            "sorts": { "type": "array", "description": "Optional multi-level SortRule array [{field, dir}]" },
            "fields": { "type": "array", "items": { "type": "string" }, "description": "Optional list of field keys to project" },
            "offset": { "type": "integer", "minimum": 0 },
            "limit": { "type": "integer", "minimum": 1, "maximum": max_limit }
        }
    })
}

/// Canonical JSON Schema for AI aggregation parameters.
#[must_use]
pub fn aggregate_tool_parameters_schema() -> Value {
    json!({
        "type": "object",
        "required": ["table_id"],
        "properties": {
            "table_id": { "type": "string", "format": "uuid" },
            "filters": { "type": "array", "description": "Optional array of {field, op, value} filters" },
            "group_by": { "type": "object", "description": "Optional {field, time_bucket?} grouping" },
            "metrics": { "type": "array", "description": "Array of {op: count|sum|avg|min|max, field?, alias}" },
            "sort": { "type": "object", "description": "Optional {by, dir}" },
            "limit": { "type": "integer", "minimum": 1, "maximum": 100 }
        }
    })
}

#[cfg(test)]
mod tests {
    use chrono::Utc;

    use super::*;

    fn mk_record(title: &str, extra: &str, body: &str) -> TableRecordView {
        TableRecordView {
            id: RecordId::new(),
            table_id: TableId::new(),
            space_id: SpaceId::new(),
            data: json!({ "title": title, "notes": extra, "secret": "hidden" }),
            body_markdown: body.to_string(),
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
    fn project_and_budget_records_projects_fields_truncates_body_and_enforces_budget() {
        let long_body = "a".repeat(500);
        let recs: Vec<TableRecordView> = (0..40)
            .map(|i| mk_record(&format!("Row {i}"), &"x".repeat(400), &long_body))
            .collect();

        let fields = vec!["title".to_string(), "notes".to_string()];
        let (rows, truncated) =
            project_and_budget_records(&recs, 40, 0, Some(&fields), MAX_TABLE_TOOL_CHARS);

        assert!(truncated, "oversized payload must be marked truncated");
        assert!(
            rows.len() < recs.len() && !rows.is_empty(),
            "budget must cap rows (got {})",
            rows.len()
        );
        let first = &rows[0];
        assert!(first["data"].get("title").is_some());
        assert!(first["data"].get("notes").is_some());
        assert!(first["data"].get("secret").is_none());
        let body = first["body_markdown"].as_str().unwrap_or_default();
        assert!(body.chars().count() <= MAX_ROW_BODY_PREVIEW_CHARS + 1);
        assert!(body.ends_with('…'));

        let serialized_len = serde_json::to_string(&rows).map_or(0, |s| s.len());
        assert!(
            serialized_len <= MAX_TABLE_TOOL_CHARS + 50,
            "serialized rows len {serialized_len} exceeded budget {MAX_TABLE_TOOL_CHARS}"
        );
    }
}
