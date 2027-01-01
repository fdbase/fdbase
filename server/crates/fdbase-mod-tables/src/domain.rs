//! Pure domain validation, query planning, slug generation, and RFC 4180 CSV formatting
//! for Structured Multi-Dimensional Tables.

use std::collections::{HashMap, HashSet};

use fdbase_proto::dto::tables::{
    CreateFieldRequest, QueryRecordsRequest, TableFieldView, TableRecordView, TableViewConfig,
    UpdateFieldRequest,
};
use fdbase_proto::{AppError, FieldType};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::fields::{
    StrongFieldType, canonicalize_field_options, validate_field_options, validate_strong_cell_value,
};
use crate::query_eval::{MAX_VIEWS_PER_TABLE, validate_views_json as validate_views_json_impl};

/// Maximum rows allowed in a single atomic bulk import request.
pub const MAX_BULK_IMPORT_ROWS: usize = 500;
pub(crate) const DEFAULT_QUERY_LIMIT: i64 = 50;
pub(crate) const MAX_QUERY_LIMIT: i64 = 500;
pub(crate) const DEFAULT_WIDTH_PX: i32 = 180;
const MIN_WIDTH_PX: i32 = 60;
const MAX_WIDTH_PX: i32 = 1200;

/// Validated parameters for inserting a new field row into `table_fields`.
#[derive(Debug, Clone)]
pub(crate) struct NewFieldParams {
    pub key: String,
    pub name: String,
    pub field_type: FieldType,
    pub required: bool,
    pub options_json: Value,
    pub position: i32,
    pub width_px: i32,
}

/// Validated parameters for updating an existing field row in `table_fields`.
#[derive(Debug, Clone)]
pub(crate) struct UpdateFieldParams {
    pub name: String,
    pub field_type: FieldType,
    pub required: bool,
    pub options_json: Value,
    pub position: i32,
    pub width_px: i32,
}

/// Schema-whitelisted sort specification for `table_records` queries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SortSpec {
    CreatedAt,
    UpdatedAt,
    RowSeq,
    FieldText(String),
    FieldNumber(String),
}

/// Validated, SQL-injection-safe query parameters for `table_records`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedRecordQuery {
    pub search_q: Option<String>,
    pub filter_pair: Option<(String, String)>,
    pub sort_spec: SortSpec,
    pub sort_dir_sql: &'static str,
    pub limit: i64,
    pub offset: i64,
}

// ============================================================================
// Table & Field Schema Validation
// ============================================================================

/// Validates and trims a table name, rejecting empty or whitespace-only values.
pub(crate) fn normalize_table_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("table name must not be empty".into()));
    }
    Ok(trimmed.to_string())
}

/// Normalizes an optional table description.
pub(crate) fn normalize_description(raw: Option<String>) -> String {
    raw.unwrap_or_default().trim().to_string()
}

/// Normalizes an optional table icon, defaulting to `"table"`.
pub(crate) fn normalize_icon(raw: Option<&str>) -> String {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("table")
        .to_string()
}

/// Validates and normalizes persisted multi-view configurations on a structured table.
pub(crate) fn validate_views(
    views: Vec<TableViewConfig>,
) -> Result<Vec<TableViewConfig>, AppError> {
    if views.len() > MAX_VIEWS_PER_TABLE {
        return Err(AppError::BadRequest(format!(
            "table cannot define more than {MAX_VIEWS_PER_TABLE} views"
        )));
    }
    let mut seen_ids = HashSet::with_capacity(views.len());
    let mut normalized = Vec::with_capacity(views.len());
    for view in views {
        let id = view.id.trim().to_string();
        if id.is_empty() || id.len() > 64 {
            return Err(AppError::BadRequest(
                "view id must be 1..=64 characters".into(),
            ));
        }
        if !seen_ids.insert(id.clone()) {
            return Err(AppError::BadRequest(format!("duplicate view id '{id}'")));
        }
        let name = view.name.trim().to_string();
        if name.is_empty() {
            return Err(AppError::BadRequest("view name must not be empty".into()));
        }
        let sort_dir = match clean_opt_str(view.sort_dir) {
            None => None,
            Some(dir) if dir.eq_ignore_ascii_case("asc") => Some("asc".to_string()),
            Some(dir) if dir.eq_ignore_ascii_case("desc") => Some("desc".to_string()),
            Some(other) => {
                return Err(AppError::BadRequest(format!(
                    "invalid view sort_dir '{other}' (expected 'asc' or 'desc')"
                )));
            }
        };
        normalized.push(crate::views_policy::normalize_view_config_extras(
            TableViewConfig {
                id,
                name,
                kind: view.kind,
                group_by_field: clean_opt_str(view.group_by_field),
                date_field: clean_opt_str(view.date_field),
                end_date_field: clean_opt_str(view.end_date_field),
                cover_field: clean_opt_str(view.cover_field),
                sort_field: clean_opt_str(view.sort_field),
                sort_dir,
                filter_field: clean_opt_str(view.filter_field),
                filter_value: clean_opt_str(view.filter_value),
                hierarchy_enabled: view.hierarchy_enabled,
                locked: view.locked,
                owner_user_id: view.owner_user_id,
                hidden_fields: view.hidden_fields,
                field_widths: view.field_widths,
                form_config: view.form_config,
                dashboard_config: view.dashboard_config,
            },
        ));
    }
    Ok(normalized)
}

/// Non-destructively merges simplified [`TableViewConfig`] entries into existing `views_json`,
/// preserving W21 properties (`filter_group`, `sorts`, `group_by`, `filters`, `widgets`,
/// column visibility/widths, etc.) on views matching by `id`.
pub(crate) fn merge_table_views_non_destructively(
    existing_views_json: &Value,
    incoming_views: Vec<TableViewConfig>,
) -> Result<Value, AppError> {
    let validated = validate_views(incoming_views)?;
    let mut existing_by_id: HashMap<&str, &Map<String, Value>> = HashMap::new();
    if let Some(arr) = existing_views_json.as_array() {
        for item in arr {
            if let Some(obj) = item.as_object()
                && let Some(id) = obj.get("id").and_then(Value::as_str)
            {
                existing_by_id.insert(id, obj);
            }
        }
    }

    let mut merged_views = Vec::with_capacity(validated.len());
    for view in validated {
        let serialized = serde_json::to_value(&view)
            .map_err(|err| AppError::Internal(format!("failed serializing table view: {err}")))?;
        let Some(incoming_map) = serialized.as_object() else {
            continue;
        };

        let mut merged_obj = existing_by_id
            .get(view.id.as_str())
            .map(|existing| (*existing).clone())
            .unwrap_or_default();

        for (k, v) in incoming_map {
            merged_obj.insert(k.clone(), v.clone());
        }
        merged_views.push(Value::Object(merged_obj));
    }

    Ok(Value::Array(merged_views))
}

/// Validates raw JSON saved view configurations persisted to `data_tables.views_json`.
///
/// Must be a JSON array with at most [`MAX_VIEWS_PER_TABLE`] entries; validates W21
/// `filter_group`, `sorts`, and `group_by` structures while keeping legacy `filters` compatible.
pub(crate) fn validate_views_json(views: Value) -> Result<Value, AppError> {
    validate_views_json_impl(views)
}

fn clean_opt_str(raw: Option<String>) -> Option<String> {
    raw.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// Prepares validated initial field definitions for table creation, seeding a starter
/// `title: text` field when `fields` is omitted or empty.
pub(crate) fn prepare_seed_fields(
    fields: Option<Vec<CreateFieldRequest>>,
) -> Result<Vec<NewFieldParams>, AppError> {
    let seed_fields = match fields {
        Some(list) if !list.is_empty() => list,
        _ => vec![CreateFieldRequest {
            key: Some("title".to_string()),
            name: "Title".to_string(),
            field_type: FieldType::Text,
            required: Some(true),
            options_json: Some(json!({})),
            position: Some(0),
            width_px: Some(220),
        }],
    };

    let mut used_keys: HashSet<String> = HashSet::with_capacity(seed_fields.len());
    let mut prepared = Vec::with_capacity(seed_fields.len());

    for (idx, field_req) in seed_fields.into_iter().enumerate() {
        let params = prepare_new_field(field_req, &used_keys, idx as i32)?;
        used_keys.insert(params.key.clone());
        prepared.push(params);
    }

    Ok(prepared)
}

/// Validates and prepares a single new field definition against existing field keys.
pub(crate) fn prepare_new_field(
    req: CreateFieldRequest,
    used_keys: &HashSet<String>,
    default_position: i32,
) -> Result<NewFieldParams, AppError> {
    let field_name = req.name.trim();
    if field_name.is_empty() {
        return Err(AppError::BadRequest("field name must not be empty".into()));
    }

    let key = resolve_field_key(req.key.as_deref(), field_name, used_keys)?;
    let raw_options_json = normalize_options_json(req.options_json)?;
    validate_field_options(req.field_type, &raw_options_json)?;
    let options_json = canonicalize_field_options(req.field_type, raw_options_json);
    let position = req.position.unwrap_or(default_position);
    let width_px = validate_width_px(req.width_px.unwrap_or(DEFAULT_WIDTH_PX))?;
    let required = req.required.unwrap_or(false);

    Ok(NewFieldParams {
        key,
        name: field_name.to_string(),
        field_type: req.field_type,
        required,
        options_json,
        position,
        width_px,
    })
}

/// Merges and validates an [`UpdateFieldRequest`] onto an existing [`TableFieldView`].
pub(crate) fn prepare_updated_field(
    existing: TableFieldView,
    req: UpdateFieldRequest,
) -> Result<UpdateFieldParams, AppError> {
    let name = match req.name {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(AppError::BadRequest("field name must not be empty".into()));
            }
            trimmed.to_string()
        }
        None => existing.name,
    };

    let field_type = req.field_type.unwrap_or(existing.field_type);
    let required = req.required.unwrap_or(existing.required);
    let raw_options_json = match req.options_json {
        Some(val) => normalize_options_json(Some(val))?,
        None => existing.options_json,
    };
    validate_field_options(field_type, &raw_options_json)?;
    let options_json = canonicalize_field_options(field_type, raw_options_json);
    let position = req.position.unwrap_or(existing.position);
    let width_px = validate_width_px(req.width_px.unwrap_or(existing.width_px))?;

    Ok(UpdateFieldParams {
        name,
        field_type,
        required,
        options_json,
        position,
        width_px,
    })
}

// ============================================================================
// Record Query & Data Validation
// ============================================================================

/// Validates search, filter, sort, and pagination parameters against table fields.
pub(crate) fn validate_record_query(
    fields: &[TableFieldView],
    query: QueryRecordsRequest,
) -> Result<ValidatedRecordQuery, AppError> {
    let fields_by_key: HashMap<&str, &TableFieldView> =
        fields.iter().map(|f| (f.key.as_str(), f)).collect();

    let search_q = query
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let filter_pair = match (
        query
            .filter_field
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
        query.filter_value.as_deref(),
    ) {
        (Some(field_key), Some(val)) => {
            if !fields_by_key.contains_key(field_key) {
                return Err(AppError::BadRequest(format!(
                    "unknown filter_field '{field_key}'"
                )));
            }
            Some((field_key.to_string(), val.to_string()))
        }
        (Some(field_key), None) => {
            return Err(AppError::BadRequest(format!(
                "filter_value is required when filter_field '{field_key}' is specified"
            )));
        }
        (None, _) => None,
    };

    let sort_dir_sql = match query.sort_dir.as_deref().map(str::trim) {
        None | Some("") => "DESC",
        Some(dir) if dir.eq_ignore_ascii_case("asc") => "ASC",
        Some(dir) if dir.eq_ignore_ascii_case("desc") => "DESC",
        Some(other) => {
            return Err(AppError::BadRequest(format!(
                "invalid sort_dir '{other}' (expected 'asc' or 'desc')"
            )));
        }
    };

    let sort_spec = match query
        .sort_field
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        None | Some("created_at") => SortSpec::CreatedAt,
        Some("updated_at") => SortSpec::UpdatedAt,
        Some("row_seq") => SortSpec::RowSeq,
        Some(field_key) => {
            let field = fields_by_key
                .get(field_key)
                .ok_or_else(|| AppError::BadRequest(format!("unknown sort_field '{field_key}'")))?;
            match StrongFieldType::from_field(field) {
                StrongFieldType::CreatedTime => SortSpec::CreatedAt,
                StrongFieldType::UpdatedTime => SortSpec::UpdatedAt,
                StrongFieldType::AutoNumber => SortSpec::RowSeq,
                st if st.is_numeric() => SortSpec::FieldNumber(field.key.clone()),
                _ => SortSpec::FieldText(field.key.clone()),
            }
        }
    };

    let limit = query
        .limit
        .unwrap_or(DEFAULT_QUERY_LIMIT)
        .clamp(1, MAX_QUERY_LIMIT);
    let offset = query.offset.unwrap_or(0).max(0);

    Ok(ValidatedRecordQuery {
        search_q,
        filter_pair,
        sort_spec,
        sort_dir_sql,
        limit,
        offset,
    })
}

/// Patch-merges validated cell updates onto an existing record payload without bricking
/// historical rows whose untouched columns hold legacy/stale values after schema mutations.
///
/// - Every key present in `patch_map` was already strictly validated against `fields`.
/// - Patched keys belonging to `required` fields cannot be cleared to null/empty.
/// - Untouched keys that no longer exist in `fields` or belong to computed fields are cleanly
///   dropped so legacy data never blocks unrelated updates.
pub(crate) fn merge_and_validate_record(
    fields: &[TableFieldView],
    existing_data: Value,
    patch_map: Map<String, Value>,
) -> Result<Value, AppError> {
    let fields_by_key: HashMap<&str, &TableFieldView> =
        fields.iter().map(|f| (f.key.as_str(), f)).collect();

    for (key, value) in &patch_map {
        let Some(field) = fields_by_key.get(key.as_str()) else {
            return Err(AppError::BadRequest(format!("unknown field '{key}'")));
        };
        let strong_type = StrongFieldType::from_field(field);
        if strong_type.is_computed() {
            return Err(AppError::BadRequest(format!(
                "field '{key}' is a computed {strong_type} field and cannot be written directly"
            )));
        }
        if field.required && is_cell_value_empty(value) {
            return Err(AppError::BadRequest(format!(
                "required field '{}' ({}) cannot be empty",
                field.name, field.key
            )));
        }
    }

    let mut merged = Map::new();
    if let Value::Object(existing_map) = existing_data {
        for (key, value) in existing_map {
            if let Some(field) = fields_by_key.get(key.as_str())
                && !StrongFieldType::from_field(field).is_computed()
            {
                merged.insert(key, value);
            }
        }
    }

    for (key, value) in patch_map {
        merged.insert(key, value);
    }

    Ok(Value::Object(merged))
}

fn is_cell_value_empty(val: &Value) -> bool {
    match val {
        Value::Null => true,
        Value::String(s) => s.trim().is_empty(),
        Value::Array(arr) => arr.is_empty(),
        Value::Object(obj) => obj.is_empty(),
        _ => false,
    }
}

/// Validates a batch of records for atomic bulk import.
pub(crate) fn validate_bulk_records(
    fields: &[TableFieldView],
    records: &[Value],
) -> Result<Vec<Value>, AppError> {
    let mut validated_rows = Vec::with_capacity(records.len());
    for (idx, row_data) in records.iter().enumerate() {
        let map = validate_record_data(fields, row_data, true).map_err(|err| {
            AppError::BadRequest(format!("row {} validation failed: {err}", idx + 1))
        })?;
        validated_rows.push(Value::Object(map));
    }
    Ok(validated_rows)
}

/// Strictly validates a JSON object against `fields` schema.
///
/// - Rejects non-object payloads, unknown keys, and writes to computed (`formula`/`rollup`)
///   fields (`AppError::BadRequest`).
/// - Enforces `required` non-null/non-empty checks when `check_required` is `true`.
/// - Enforces exact JSON types per [`FieldType`] / [`StrongFieldType`] and allowed choices.
pub fn validate_record_data(
    fields: &[TableFieldView],
    data: &Value,
    check_required: bool,
) -> Result<Map<String, Value>, AppError> {
    let map = data
        .as_object()
        .ok_or_else(|| AppError::BadRequest("record data must be a JSON object".into()))?;

    let fields_by_key: HashMap<&str, &TableFieldView> =
        fields.iter().map(|f| (f.key.as_str(), f)).collect();

    for (key, value) in map {
        let field = fields_by_key
            .get(key.as_str())
            .ok_or_else(|| AppError::BadRequest(format!("unknown field '{key}'")))?;

        let strong_type = StrongFieldType::from_field(field);
        if strong_type.is_computed() {
            return Err(AppError::BadRequest(format!(
                "field '{key}' is a computed {strong_type} field and cannot be written directly"
            )));
        }

        if value.is_null() {
            continue;
        }

        validate_strong_cell_value(field, value)?;
    }

    if check_required {
        for field in fields {
            if !field.required || StrongFieldType::from_field(field).is_computed() {
                continue;
            }
            let Some(val) = map.get(&field.key) else {
                return Err(AppError::BadRequest(format!(
                    "required field '{}' ({}) is missing",
                    field.name, field.key
                )));
            };
            if is_cell_value_empty(val) {
                return Err(AppError::BadRequest(format!(
                    "required field '{}' ({}) cannot be empty",
                    field.name, field.key
                )));
            }
        }
    }

    Ok(map.clone())
}

// ============================================================================
// CSV Export & Escaping
// ============================================================================

/// Renders ordered fields and records into an RFC 4180 CSV document.
#[must_use]
pub fn render_csv(fields: &[TableFieldView], records: &[TableRecordView]) -> String {
    let mut out = String::new();
    let header_cells: Vec<String> = fields.iter().map(|f| escape_csv_cell(&f.name)).collect();
    out.push_str(&header_cells.join(","));
    out.push_str("\r\n");

    for record in records {
        let row_cells: Vec<String> = fields
            .iter()
            .map(|f| {
                let raw = record
                    .data
                    .get(&f.key)
                    .map(format_csv_value)
                    .unwrap_or_default();
                escape_csv_cell(&raw)
            })
            .collect();
        out.push_str(&row_cells.join(","));
        out.push_str("\r\n");
    }

    out
}

/// Escapes a single CSV cell per RFC 4180 (quoting cells with `,`, `"`, `\n`, or `\r`).
#[must_use]
pub fn escape_csv_cell(raw: &str) -> String {
    if raw.contains([',', '"', '\n', '\r']) {
        let escaped = raw.replace('"', "\"\"");
        format!("\"{escaped}\"")
    } else {
        raw.to_string()
    }
}

/// Builds a CSV export filename for a table slug.
pub(crate) fn csv_export_filename(slug: &str) -> String {
    format!("{slug}.csv")
}

fn format_csv_value(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .map(format_csv_value)
            .collect::<Vec<_>>()
            .join(", "),
        Value::Object(_) => val.to_string(),
    }
}

// ============================================================================
// Field Key, Slug, Options & Width Helpers
// ============================================================================

pub(crate) fn resolve_field_key(
    explicit_key: Option<&str>,
    name: &str,
    used_keys: &HashSet<String>,
) -> Result<String, AppError> {
    if let Some(raw) = explicit_key {
        let normalized = raw.trim().to_ascii_lowercase();
        if normalized.is_empty() || normalized.len() > 64 {
            return Err(AppError::BadRequest(
                "field key must be 1..=64 characters".into(),
            ));
        }
        let first_ok = normalized
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic());
        let all_ok = normalized
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
        if !first_ok || !all_ok {
            return Err(AppError::BadRequest(format!(
                "invalid field key '{raw}': must start with a letter and contain only [a-z0-9_]"
            )));
        }
        if used_keys.contains(&normalized) {
            return Err(AppError::Conflict(format!(
                "field key '{normalized}' already exists in this table"
            )));
        }
        return Ok(normalized);
    }

    let slug = slugify_underscore(name);
    let base = if slug.is_empty() {
        let short = &Uuid::new_v4().simple().to_string()[..8];
        format!("fld_{short}")
    } else {
        format!("fld_{slug}")
    };

    if !used_keys.contains(&base) {
        return Ok(base);
    }
    for n in 2..=999 {
        let candidate = format!("{base}_{n}");
        if !used_keys.contains(&candidate) {
            return Ok(candidate);
        }
    }
    let short = &Uuid::new_v4().simple().to_string()[..6];
    Ok(format!("{base}_{short}"))
}

pub(crate) fn slugify(raw: &str, fallback: &str) -> String {
    let mut slug = String::with_capacity(raw.len());
    let mut prev_sep = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_sep = false;
        } else if !prev_sep && !slug.is_empty() {
            slug.push('-');
            prev_sep = true;
        }
    }
    let trimmed = slug.trim_matches('-');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

pub(crate) fn disambiguate_slug(base: &str) -> String {
    let short = &Uuid::new_v4().simple().to_string()[..6];
    format!("{base}-{short}")
}

fn slugify_underscore(raw: &str) -> String {
    let mut slug = String::with_capacity(raw.len());
    let mut prev_sep = false;
    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_sep = false;
        } else if !prev_sep && !slug.is_empty() {
            slug.push('_');
            prev_sep = true;
        }
    }
    slug.trim_matches('_').chars().take(48).collect()
}

pub(crate) fn normalize_options_json(opt: Option<Value>) -> Result<Value, AppError> {
    match opt {
        None => Ok(json!({})),
        Some(Value::Object(map)) => Ok(Value::Object(map)),
        Some(_) => Err(AppError::BadRequest(
            "field options_json must be a JSON object".into(),
        )),
    }
}

pub(crate) fn validate_width_px(width: i32) -> Result<i32, AppError> {
    if !(MIN_WIDTH_PX..=MAX_WIDTH_PX).contains(&width) {
        return Err(AppError::BadRequest(format!(
            "width_px must be between {MIN_WIDTH_PX} and {MAX_WIDTH_PX}"
        )));
    }
    Ok(width)
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{FieldId, OrgId, SpaceId, TableId};

    use super::*;

    fn sample_field(key: &str, field_type: FieldType, required: bool) -> TableFieldView {
        TableFieldView {
            id: FieldId::new(),
            table_id: TableId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            key: key.to_string(),
            name: key.to_string(),
            field_type,
            required,
            options_json: json!({}),
            position: 0,
            width_px: DEFAULT_WIDTH_PX,
            created_at: Utc::now(),
        }
    }

    #[test]
    fn resolve_field_key_validates_explicit_and_generates_unique_slugs() {
        let mut used = HashSet::new();
        used.insert("status".to_string());
        used.insert("fld_priority".to_string());

        assert!(matches!(
            resolve_field_key(Some("status"), "Status", &used),
            Err(AppError::Conflict(_))
        ));
        assert!(matches!(
            resolve_field_key(Some("123bad"), "Bad", &used),
            Err(AppError::BadRequest(_))
        ));
        assert_eq!(
            resolve_field_key(Some("  My_Key "), "Ignored", &used).ok(),
            Some("my_key".to_string())
        );
        assert_eq!(
            resolve_field_key(None, "Priority", &used).ok(),
            Some("fld_priority_2".to_string())
        );
    }

    #[test]
    fn validate_width_px_and_options_json_enforce_bounds() {
        assert!(validate_width_px(60).is_ok());
        assert!(validate_width_px(1200).is_ok());
        assert!(matches!(
            validate_width_px(59),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_width_px(1201),
            Err(AppError::BadRequest(_))
        ));
        assert_eq!(normalize_options_json(None).ok(), Some(json!({})));
        assert!(matches!(
            normalize_options_json(Some(json!(["not", "object"]))),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn validate_record_query_whitelists_filter_sort_and_clamps_pagination() {
        let fields = vec![
            sample_field("title", FieldType::Text, true),
            sample_field("score", FieldType::Number, false),
        ];

        let ok = validate_record_query(
            &fields,
            QueryRecordsRequest {
                q: Some("  hello ".to_string()),
                filter_field: Some("title".to_string()),
                filter_value: Some("abc".to_string()),
                sort_field: Some("score".to_string()),
                sort_dir: Some("asc".to_string()),
                limit: Some(9999),
                offset: Some(-5),
            },
        );
        assert_eq!(
            ok.ok(),
            Some(ValidatedRecordQuery {
                search_q: Some("hello".to_string()),
                filter_pair: Some(("title".to_string(), "abc".to_string())),
                sort_spec: SortSpec::FieldNumber("score".to_string()),
                sort_dir_sql: "ASC",
                limit: MAX_QUERY_LIMIT,
                offset: 0,
            })
        );

        assert!(matches!(
            validate_record_query(
                &fields,
                QueryRecordsRequest {
                    sort_field: Some("created_at; DROP TABLE data_tables;--".to_string()),
                    ..Default::default()
                },
            ),
            Err(AppError::BadRequest(_))
        ));

        assert!(matches!(
            validate_record_query(
                &fields,
                QueryRecordsRequest {
                    filter_field: Some("title".to_string()),
                    filter_value: None,
                    ..Default::default()
                },
            ),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn validate_views_json_enforces_array_and_max_limit() {
        assert!(validate_views_json(json!([])).is_ok());
        assert!(
            validate_views_json(json!([
                { "id": "v1", "name": "All", "kind": "grid", "filters": [] }
            ]))
            .is_ok()
        );
        assert!(matches!(
            validate_views_json(json!({ "not": "an array" })),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_views_json(json!("string")),
            Err(AppError::BadRequest(_))
        ));

        let fifty: Vec<Value> = (0..50).map(|i| json!({ "id": format!("v{i}") })).collect();
        assert!(validate_views_json(Value::Array(fifty)).is_ok());

        let fifty_one: Vec<Value> = (0..51).map(|i| json!({ "id": format!("v{i}") })).collect();
        assert!(matches!(
            validate_views_json(Value::Array(fifty_one)),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn merge_and_validate_record_never_bricks_historical_rows_and_blocks_computed_writes()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut status = sample_field("status", FieldType::Select, false);
        status.options_json = json!({ "options": [{ "label": "Active" }] });
        let mut score = sample_field("score", FieldType::Number, false);
        score.options_json = json!({});
        let mut formula = sample_field("double_score", FieldType::Text, false);
        formula.options_json = json!({ "semantic_type": "formula", "expression": "{score} * 2" });
        let fields = vec![
            sample_field("title", FieldType::Text, true),
            status,
            score,
            formula,
        ];

        // Historical row has stale removed choice, legacy non-numeric score, orphaned key, and stale computed key
        let historical = json!({
            "title": "Legacy Row",
            "status": "RemovedChoice",
            "score": "not-a-number-from-before",
            "deleted_col": "orphan",
            "double_score": 999
        });

        // Patching unrelated field `title` succeeds without bricking the historical row
        let patch = validate_record_data(&fields, &json!({ "title": "Updated Row" }), false)?;
        let merged = merge_and_validate_record(&fields, historical.clone(), patch)?;
        assert_eq!(merged["title"], json!("Updated Row"));
        assert_eq!(merged["status"], json!("RemovedChoice"));
        assert!(merged.get("deleted_col").is_none());
        assert!(merged.get("double_score").is_none());

        // Clearing a required field via patch is still rejected
        let clear_patch = validate_record_data(&fields, &json!({ "title": "   " }), false)?;
        assert!(matches!(
            merge_and_validate_record(&fields, historical, clear_patch),
            Err(AppError::BadRequest(_))
        ));

        // Direct client write to computed formula field is rejected (even when null)
        assert!(matches!(
            validate_record_data(&fields, &json!({ "double_score": 10 }), false),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_record_data(&fields, &json!({ "double_score": null }), false),
            Err(AppError::BadRequest(_))
        ));

        Ok(())
    }

    #[test]
    fn merge_table_views_non_destructively_preserves_w21_views_json_and_supports_dashboard()
    -> Result<(), Box<dyn std::error::Error>> {
        use fdbase_proto::dto::tables::TableViewKind;

        let existing = json!([
            {
                "id": "v_grid",
                "name": "All Tasks",
                "kind": "grid",
                "filter_group": {
                    "op": "and",
                    "conditions": [{ "field": "status", "op": "neq", "value": "archived" }]
                },
                "sorts": [{ "field": "score", "dir": "desc" }],
                "hidden_fields": ["internal_id"]
            }
        ]);

        let incoming = vec![
            TableViewConfig {
                id: "v_grid".to_string(),
                name: "Renamed Tasks".to_string(),
                kind: TableViewKind::Grid,
                group_by_field: None,
                date_field: None,
                end_date_field: None,
                cover_field: None,
                sort_field: None,
                sort_dir: None,
                filter_field: None,
                filter_value: None,
                hierarchy_enabled: None,
                locked: None,
                owner_user_id: None,
                hidden_fields: None,
                field_widths: None,
                form_config: None,
                dashboard_config: None,
            },
            TableViewConfig {
                id: "v_dash".to_string(),
                name: "Executive Dashboard".to_string(),
                kind: TableViewKind::Dashboard,
                group_by_field: None,
                date_field: None,
                end_date_field: None,
                cover_field: None,
                sort_field: None,
                sort_dir: None,
                filter_field: None,
                filter_value: None,
                hierarchy_enabled: None,
                locked: None,
                owner_user_id: None,
                hidden_fields: None,
                field_widths: None,
                form_config: None,
                dashboard_config: None,
            },
        ];

        let merged = merge_table_views_non_destructively(&existing, incoming)?;
        assert_eq!(merged[0]["name"], json!("Renamed Tasks"));
        assert!(merged[0].get("filter_group").is_some());
        assert_eq!(
            merged[0]["sorts"],
            json!([{ "field": "score", "dir": "desc" }])
        );
        assert_eq!(merged[0]["hidden_fields"], json!(["internal_id"]));
        assert_eq!(merged[1]["kind"], json!("dashboard"));

        Ok(())
    }
}
