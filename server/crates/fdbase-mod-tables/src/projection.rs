//! Lossless Obsidian-compatible Markdown + YAML Frontmatter projection for `core.tables`.
//!
//! Pure, deterministic rendering and parsing with zero database or I/O side effects.

use std::collections::HashMap;
use std::fmt::Write as _;

use fdbase_proto::dto::tables::{
    RecordMarkdownProjection, TableFieldView, TableRecordView, TableSummary,
};
use fdbase_proto::{AppError, FieldType};
use serde_json::{Map, Number, Value};

use crate::fields::StrongFieldType;

const RESERVED_METADATA_KEYS: &[&str] = &[
    "fdb_uri",
    "table_slug",
    "table_id",
    "record_id",
    "created_at",
    "updated_at",
];

/// Renders a single table record as an Obsidian-compatible Markdown document with YAML Frontmatter.
///
/// Typed fields are serialized into YAML Frontmatter alongside canonical `fdb://` provenance
/// metadata, followed by `record.body_markdown` verbatim.
#[must_use]
pub fn render_record_obsidian_markdown(
    table: &TableSummary,
    fields: &[TableFieldView],
    record: &TableRecordView,
) -> RecordMarkdownProjection {
    let source_uri = format!(
        "fdb://{}/table/{}/record/{}",
        record.space_id, record.table_id, record.id
    );
    let filename = build_record_filename(fields, record);

    let mut md = String::from("---\n");
    let _ = writeln!(md, "fdb_uri: {}", format_yaml_string(&source_uri));
    let _ = writeln!(md, "table_slug: {}", format_yaml_string(&table.slug));
    let _ = writeln!(
        md,
        "table_id: {}",
        format_yaml_string(&table.id.to_string())
    );
    let _ = writeln!(
        md,
        "record_id: {}",
        format_yaml_string(&record.id.to_string())
    );
    let _ = writeln!(
        md,
        "created_at: {}",
        format_yaml_string(&record.created_at.to_rfc3339())
    );
    let _ = writeln!(
        md,
        "updated_at: {}",
        format_yaml_string(&record.updated_at.to_rfc3339())
    );

    if let Some(obj) = record.data.as_object() {
        for field in fields {
            let Some(value) = obj.get(&field.key) else {
                continue;
            };
            if value.is_null() {
                continue;
            }
            write_yaml_field(&mut md, &field.key, value);
        }
    }

    md.push_str("---\n\n");
    md.push_str(&record.body_markdown);

    RecordMarkdownProjection {
        record_id: record.id,
        filename,
        source_uri,
        markdown: md,
    }
}

/// Parses an Obsidian-compatible Markdown + YAML Frontmatter document back into a typed JSON
/// record object and raw Markdown body.
pub fn parse_record_obsidian_markdown(
    markdown: &str,
    fields: &[TableFieldView],
) -> Result<(Value, String), AppError> {
    let (frontmatter, body) = split_frontmatter(markdown)?;
    let fields_by_key: HashMap<&str, &TableFieldView> =
        fields.iter().map(|f| (f.key.as_str(), f)).collect();

    let mut parsed_entries = parse_yaml_mapping(frontmatter)?;
    let mut data_map = Map::new();

    for (key, raw_val) in parsed_entries.drain(..) {
        if RESERVED_METADATA_KEYS.contains(&key.as_str()) {
            continue;
        }
        let Some(field) = fields_by_key.get(key.as_str()) else {
            continue;
        };
        let typed = coerce_yaml_value(field, raw_val)?;
        data_map.insert(key, typed);
    }

    Ok((Value::Object(data_map), body.to_string()))
}

fn build_record_filename(fields: &[TableFieldView], record: &TableRecordView) -> String {
    let title_candidate = record
        .data
        .get("title")
        .and_then(Value::as_str)
        .or_else(|| record.data.get("name").and_then(Value::as_str))
        .or_else(|| {
            fields
                .iter()
                .find(|f| f.field_type == FieldType::Text)
                .and_then(|f| record.data.get(&f.key))
                .and_then(Value::as_str)
        });

    let slug = title_candidate
        .map(slugify_filename_stem)
        .filter(|s| !s.is_empty());

    let stem = match slug {
        Some(s) => s,
        None => record.id.as_uuid().simple().to_string()[..8].to_string(),
    };

    format!("{stem}.md")
}

fn slugify_filename_stem(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_sep = false;

    for ch in raw.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_sep = false;
        } else if ch.is_alphanumeric() {
            out.push(ch);
            prev_sep = false;
        } else if !prev_sep && !out.is_empty() {
            out.push('-');
            prev_sep = true;
        }
    }

    let trimmed = out.trim_matches('-');
    trimmed.chars().take(48).collect()
}

fn write_yaml_field(out: &mut String, key: &str, value: &Value) {
    match value {
        Value::Null => {}
        Value::Bool(b) => {
            let _ = writeln!(out, "{key}: {b}");
        }
        Value::Number(n) => {
            let _ = writeln!(out, "{key}: {n}");
        }
        Value::String(s) => {
            let _ = writeln!(out, "{key}: {}", format_yaml_string(s));
        }
        Value::Array(items) => {
            if items.is_empty() {
                let _ = writeln!(out, "{key}: []");
            } else {
                let _ = writeln!(out, "{key}:");
                for item in items {
                    let scalar = match item {
                        Value::String(s) => format_yaml_string(s),
                        Value::Bool(b) => b.to_string(),
                        Value::Number(n) => n.to_string(),
                        Value::Null => "null".to_string(),
                        other => format_yaml_string(&other.to_string()),
                    };
                    let _ = writeln!(out, "  - {scalar}");
                }
            }
        }
        Value::Object(_) => {
            let _ = writeln!(out, "{key}: {}", format_yaml_string(&value.to_string()));
        }
    }
}

fn format_yaml_string(s: &str) -> String {
    if !needs_yaml_quoting(s) {
        return s.to_string();
    }
    let mut quoted = String::with_capacity(s.len() + 2);
    quoted.push('"');
    for ch in s.chars() {
        match ch {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\t' => quoted.push_str("\\t"),
            c if c.is_control() => {
                let _ = write!(quoted, "\\u{:04x}", c as u32);
            }
            c => quoted.push(c),
        }
    }
    quoted.push('"');
    quoted
}

fn needs_yaml_quoting(s: &str) -> bool {
    if s.is_empty() {
        return true;
    }
    if s.starts_with(char::is_whitespace) || s.ends_with(char::is_whitespace) {
        return true;
    }
    if s.starts_with([
        '-', '?', ':', ',', '[', ']', '{', '}', '#', '&', '*', '!', '|', '>', '\'', '"', '%', '@',
        '`',
    ]) {
        return true;
    }
    if s.chars().any(|c| {
        c.is_control()
            || matches!(
                c,
                ':' | '#' | '"' | '\'' | '\\' | '[' | ']' | '{' | '}' | ',' | '\n' | '\r' | '\t'
            )
    }) {
        return true;
    }
    let lower = s.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "true" | "false" | "null" | "~" | "yes" | "no" | "on" | "off" | ".inf" | "-.inf" | ".nan"
    ) {
        return true;
    }
    s.parse::<i64>().is_ok() || s.parse::<f64>().is_ok()
}

fn split_frontmatter(markdown: &str) -> Result<(&str, &str), AppError> {
    let after_open = if let Some(rest) = markdown.strip_prefix("---\n") {
        rest
    } else if let Some(rest) = markdown.strip_prefix("---\r\n") {
        rest
    } else {
        return Err(AppError::BadRequest(
            "markdown must start with YAML frontmatter delimiter '---'".into(),
        ));
    };

    // Handle empty frontmatter `---\n---\n`
    if let Some(rest) = after_open.strip_prefix("---") {
        let body = strip_closing_separator(rest)?;
        return Ok(("", body));
    }

    let mut offset = 0usize;
    for line in after_open.split_inclusive('\n') {
        let trimmed_line = line.trim_end_matches(['\r', '\n']);
        if trimmed_line == "---" {
            let frontmatter = &after_open[..offset];
            let after_close = &after_open[offset + 3..];
            let body = strip_closing_separator(after_close)?;
            return Ok((frontmatter, body));
        }
        offset += line.len();
    }

    Err(AppError::BadRequest(
        "unterminated YAML frontmatter (missing closing '---')".into(),
    ))
}

fn strip_closing_separator(after_close: &str) -> Result<&str, AppError> {
    let after_line = if after_close.is_empty() {
        return Ok("");
    } else if let Some(rest) = after_close.strip_prefix("\r\n") {
        rest
    } else if let Some(rest) = after_close.strip_prefix('\n') {
        rest
    } else {
        return Err(AppError::BadRequest(
            "closing '---' must be followed by a newline or end of input".into(),
        ));
    };

    if let Some(body) = after_line.strip_prefix("\r\n") {
        Ok(body)
    } else if let Some(body) = after_line.strip_prefix('\n') {
        Ok(body)
    } else {
        Ok(after_line)
    }
}

#[derive(Debug, Clone)]
enum ParsedYamlValue {
    Scalar(String),
    Sequence(Vec<String>),
}

fn parse_yaml_mapping(frontmatter: &str) -> Result<Vec<(String, ParsedYamlValue)>, AppError> {
    let lines: Vec<&str> = frontmatter
        .lines()
        .map(|l| l.trim_end_matches('\r'))
        .collect();
    let mut entries = Vec::new();
    let mut idx = 0usize;

    while idx < lines.len() {
        let line = lines[idx];
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            idx += 1;
            continue;
        }
        if line.starts_with([' ', '\t']) {
            return Err(AppError::BadRequest(format!(
                "unexpected indentation in YAML frontmatter at line {}",
                idx + 1
            )));
        }

        let Some((raw_key, raw_rest)) = line.split_once(':') else {
            return Err(AppError::BadRequest(format!(
                "invalid YAML frontmatter line {}: expected 'key: value'",
                idx + 1
            )));
        };

        let key = raw_key.trim().to_string();
        if key.is_empty() {
            return Err(AppError::BadRequest(format!(
                "empty key in YAML frontmatter at line {}",
                idx + 1
            )));
        }

        let rest = raw_rest.trim();
        if rest.is_empty() {
            // Check for subsequent block sequence items (`  - ...`)
            let mut items = Vec::new();
            let mut next_idx = idx + 1;
            while next_idx < lines.len() {
                let seq_line = lines[next_idx];
                if seq_line.trim().is_empty() {
                    next_idx += 1;
                    continue;
                }
                if let Some(after_dash) = strip_sequence_prefix(seq_line) {
                    items.push(parse_yaml_scalar(after_dash.trim())?);
                    next_idx += 1;
                } else {
                    break;
                }
            }
            if next_idx > idx + 1 && !items.is_empty() {
                entries.push((key, ParsedYamlValue::Sequence(items)));
                idx = next_idx;
            } else {
                entries.push((key, ParsedYamlValue::Scalar(String::new())));
                idx += 1;
            }
        } else if rest.starts_with('[') && rest.ends_with(']') {
            let items = parse_flow_sequence(rest)?;
            entries.push((key, ParsedYamlValue::Sequence(items)));
            idx += 1;
        } else {
            let scalar = parse_yaml_scalar(rest)?;
            entries.push((key, ParsedYamlValue::Scalar(scalar)));
            idx += 1;
        }
    }

    Ok(entries)
}

fn strip_sequence_prefix(line: &str) -> Option<&str> {
    let trimmed = line.trim_start_matches([' ', '\t']);
    if trimmed.len() == line.len() {
        return None;
    }
    trimmed
        .strip_prefix("- ")
        .or_else(|| if trimmed == "-" { Some("") } else { None })
}

fn parse_flow_sequence(raw: &str) -> Result<Vec<String>, AppError> {
    let inner = raw
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .ok_or_else(|| AppError::BadRequest(format!("invalid YAML flow sequence: {raw}")))?
        .trim();

    if inner.is_empty() {
        return Ok(Vec::new());
    }

    let mut items = Vec::new();
    let mut current = String::new();
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;

    for ch in inner.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        if in_double {
            current.push(ch);
            if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
        } else if in_single {
            current.push(ch);
            if ch == '\'' {
                in_single = false;
            }
        } else {
            match ch {
                '"' => {
                    in_double = true;
                    current.push(ch);
                }
                '\'' => {
                    in_single = true;
                    current.push(ch);
                }
                ',' => {
                    items.push(parse_yaml_scalar(current.trim())?);
                    current.clear();
                }
                other => current.push(other),
            }
        }
    }

    if !current.trim().is_empty() {
        items.push(parse_yaml_scalar(current.trim())?);
    }

    Ok(items)
}

fn parse_yaml_scalar(raw: &str) -> Result<String, AppError> {
    if raw.starts_with('"') {
        if raw.len() < 2 || !raw.ends_with('"') {
            return Err(AppError::BadRequest(format!(
                "unterminated double-quoted YAML scalar: {raw}"
            )));
        }
        return unescape_double_quoted(&raw[1..raw.len() - 1]);
    }
    if raw.starts_with('\'') {
        if raw.len() < 2 || !raw.ends_with('\'') {
            return Err(AppError::BadRequest(format!(
                "unterminated single-quoted YAML scalar: {raw}"
            )));
        }
        return Ok(raw[1..raw.len() - 1].replace("''", "'"));
    }
    Ok(raw.to_string())
}

fn unescape_double_quoted(inner: &str) -> Result<String, AppError> {
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        let Some(esc) = chars.next() else {
            return Err(AppError::BadRequest(
                "dangling backslash in double-quoted YAML string".into(),
            ));
        };
        match esc {
            '\\' => out.push('\\'),
            '"' => out.push('"'),
            'n' => out.push('\n'),
            'r' => out.push('\r'),
            't' => out.push('\t'),
            '0' => out.push('\0'),
            'u' => {
                let hex: String = chars.by_ref().take(4).collect();
                if hex.len() != 4 {
                    return Err(AppError::BadRequest(format!(
                        "invalid unicode escape '\\u{hex}' in YAML string"
                    )));
                }
                let code = u32::from_str_radix(&hex, 16).map_err(|_| {
                    AppError::BadRequest(format!("invalid unicode escape '\\u{hex}' in YAML"))
                })?;
                let decoded = char::from_u32(code).ok_or_else(|| {
                    AppError::BadRequest(format!("invalid unicode scalar '\\u{hex}' in YAML"))
                })?;
                out.push(decoded);
            }
            other => {
                out.push('\\');
                out.push(other);
            }
        }
    }
    Ok(out)
}

fn coerce_yaml_value(field: &TableFieldView, raw: ParsedYamlValue) -> Result<Value, AppError> {
    let key = &field.key;
    match StrongFieldType::from_field(field) {
        StrongFieldType::Text
        | StrongFieldType::Date
        | StrongFieldType::Select
        | StrongFieldType::Stage
        | StrongFieldType::Url
        | StrongFieldType::Email
        | StrongFieldType::Phone
        | StrongFieldType::Barcode => match raw {
            ParsedYamlValue::Scalar(s) => Ok(Value::String(s)),
            ParsedYamlValue::Sequence(_) => Err(AppError::BadRequest(format!(
                "field '{key}' expects a scalar string, not a YAML sequence"
            ))),
        },
        StrongFieldType::Number
        | StrongFieldType::Currency
        | StrongFieldType::Progress
        | StrongFieldType::Rating => match raw {
            ParsedYamlValue::Scalar(s) => parse_yaml_number(key, &s),
            ParsedYamlValue::Sequence(_) => Err(AppError::BadRequest(format!(
                "field '{key}' expects a number, not a YAML sequence"
            ))),
        },
        StrongFieldType::Boolean => match raw {
            ParsedYamlValue::Scalar(s) => match s.trim().to_ascii_lowercase().as_str() {
                "true" => Ok(Value::Bool(true)),
                "false" => Ok(Value::Bool(false)),
                _ => Err(AppError::BadRequest(format!(
                    "field '{key}' expects a boolean, got '{s}'"
                ))),
            },
            ParsedYamlValue::Sequence(_) => Err(AppError::BadRequest(format!(
                "field '{key}' expects a boolean, not a YAML sequence"
            ))),
        },
        StrongFieldType::MultiSelect => match raw {
            ParsedYamlValue::Sequence(items) => {
                Ok(Value::Array(items.into_iter().map(Value::String).collect()))
            }
            ParsedYamlValue::Scalar(s) if s.is_empty() => Ok(Value::Array(Vec::new())),
            ParsedYamlValue::Scalar(s) => Err(AppError::BadRequest(format!(
                "field '{key}' expects a YAML list for multi_select, got '{s}'"
            ))),
        },
        StrongFieldType::DateRange => match raw {
            ParsedYamlValue::Scalar(s) => {
                let trimmed = s.trim();
                if trimmed.starts_with('{')
                    && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed)
                {
                    return Ok(Value::Object(map));
                }
                Ok(Value::String(s))
            }
            ParsedYamlValue::Sequence(_) => Err(AppError::BadRequest(format!(
                "field '{key}' date_range expects a date string or JSON object, not a YAML sequence"
            ))),
        },
        StrongFieldType::Member
        | StrongFieldType::Relation
        | StrongFieldType::BiRelation
        | StrongFieldType::Group
        | StrongFieldType::Attachment
        | StrongFieldType::Location
        | StrongFieldType::Button
        | StrongFieldType::AiField => match raw {
            ParsedYamlValue::Sequence(items) => {
                let values = items
                    .into_iter()
                    .map(|item| parse_json_object_or_string(&item))
                    .collect();
                Ok(Value::Array(values))
            }
            ParsedYamlValue::Scalar(s) => {
                let trimmed = s.trim();
                if (trimmed.starts_with('{') || trimmed.starts_with('['))
                    && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
                {
                    return Ok(parsed);
                }
                Ok(Value::String(s))
            }
        },
        StrongFieldType::Rollup
        | StrongFieldType::Formula
        | StrongFieldType::Lookup
        | StrongFieldType::CreatedTime
        | StrongFieldType::UpdatedTime
        | StrongFieldType::CreatedBy
        | StrongFieldType::UpdatedBy
        | StrongFieldType::AutoNumber => match raw {
            ParsedYamlValue::Sequence(items) => {
                let values = items
                    .into_iter()
                    .map(|item| parse_computed_yaml_scalar(&item))
                    .collect();
                Ok(Value::Array(values))
            }
            ParsedYamlValue::Scalar(s) => Ok(parse_computed_yaml_scalar(&s)),
        },
    }
}

fn parse_yaml_number(key: &str, raw: &str) -> Result<Value, AppError> {
    let trimmed = raw.trim();
    if let Ok(int_val) = trimmed.parse::<i64>() {
        return Ok(Value::Number(Number::from(int_val)));
    }
    let float_val = trimmed.parse::<f64>().map_err(|_| {
        AppError::BadRequest(format!("field '{key}' expects a number, got '{raw}'"))
    })?;
    let num = Number::from_f64(float_val).ok_or_else(|| {
        AppError::BadRequest(format!("field '{key}' number is not finite: '{raw}'"))
    })?;
    Ok(Value::Number(num))
}

fn parse_json_object_or_string(raw: &str) -> Value {
    let trimmed = raw.trim();
    if trimmed.starts_with('{')
        && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(trimmed)
    {
        return Value::Object(map);
    }
    Value::String(raw.to_string())
}

fn parse_computed_yaml_scalar(raw: &str) -> Value {
    let trimmed = raw.trim();
    if trimmed == "null" {
        return Value::Null;
    }
    if trimmed == "true" {
        return Value::Bool(true);
    }
    if trimmed == "false" {
        return Value::Bool(false);
    }
    if (trimmed.starts_with('{') || trimmed.starts_with('['))
        && let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
    {
        return parsed;
    }
    if let Ok(i) = trimmed.parse::<i64>() {
        return Value::Number(Number::from(i));
    }
    if let Ok(f) = trimmed.parse::<f64>()
        && let Some(num) = Number::from_f64(f)
    {
        return Value::Number(num);
    }
    Value::String(raw.to_string())
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{FieldId, OrgId, RecordId, SpaceId, TableId};
    use serde_json::json;

    use super::*;

    fn sample_table(space_id: SpaceId, table_id: TableId) -> TableSummary {
        let now = Utc::now();
        TableSummary {
            id: table_id,
            org_id: OrgId::new(),
            space_id,
            slug: "roadmap-tasks".to_string(),
            name: "Roadmap Tasks".to_string(),
            description: "ADR-0002 tasks".to_string(),
            icon: "table".to_string(),
            views: Vec::new(),
            views_json: json!([]),
            record_count: 1,
            field_count: 8,
            created_by: None,
            created_at: now,
            updated_at: now,
        }
    }

    fn make_field(key: &str, field_type: FieldType) -> TableFieldView {
        TableFieldView {
            id: FieldId::new(),
            table_id: TableId::new(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            key: key.to_string(),
            name: key.to_string(),
            field_type,
            required: false,
            options_json: json!({}),
            position: 0,
            width_px: 180,
            created_at: Utc::now(),
        }
    }

    fn sample_fields() -> Vec<TableFieldView> {
        vec![
            make_field("title", FieldType::Text),
            make_field("notes", FieldType::Text),
            make_field("score", FieldType::Number),
            make_field("ratio", FieldType::Number),
            make_field("done", FieldType::Boolean),
            make_field("due_date", FieldType::Date),
            make_field("status", FieldType::Select),
            make_field("tags", FieldType::MultiSelect),
            make_field("website", FieldType::Url),
            make_field("owner_email", FieldType::Email),
        ]
    }

    #[test]
    fn obsidian_projection_roundtrips_cjk_yaml_special_chars_and_all_types()
    -> Result<(), Box<dyn std::error::Error>> {
        let space_id = SpaceId::new();
        let table_id = TableId::new();
        let record_id = RecordId::new();
        let table = sample_table(space_id, table_id);
        let fields = sample_fields();

        let original_data = json!({
            "title": "季度复盘: Q4 #重点 \"引号\" 规划",
            "notes": "line 1: alpha # comment\nline 2: \"quoted\" & \\slash",
            "score": 42,
            "ratio": 98.75,
            "done": true,
            "due_date": "2026-12-31",
            "status": "进行中: P0",
            "tags": ["P0", "后端:Rust", "包含 #井号", "quoted \"tag\""],
            "website": "https://fdbase.local/docs?a=1&b=2#top",
            "owner_email": "dev@fdbase.local"
        });
        let original_body = "# 详细会议纪要\n\n- 确认 Row-as-Page 方案\n- 保持 YAML Frontmatter 无损往返\n\n```rust\nlet x = 1;\n```\n";

        let record = TableRecordView {
            id: record_id,
            table_id,
            space_id,
            data: original_data.clone(),
            body_markdown: original_body.to_string(),
            version: 1,
            row_seq: None,
            parent_record_id: None,
            created_by: None,
            updated_by: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };

        let projection = render_record_obsidian_markdown(&table, &fields, &record);
        assert_eq!(
            projection.source_uri,
            format!("fdb://{space_id}/table/{table_id}/record/{record_id}")
        );
        assert!(projection.filename.ends_with(".md"));
        assert!(projection.filename.contains("季度复盘"));
        assert!(projection.markdown.starts_with("---\n"));
        assert!(projection.markdown.contains("fdb_uri: "));
        assert!(projection.markdown.contains("table_slug: roadmap-tasks\n"));

        let (parsed_data, parsed_body) =
            parse_record_obsidian_markdown(&projection.markdown, &fields)?;
        assert_eq!(parsed_data, original_data);
        assert_eq!(parsed_body, original_body);

        Ok(())
    }

    #[test]
    fn obsidian_projection_handles_empty_body_empty_tags_and_short_id_filename()
    -> Result<(), Box<dyn std::error::Error>> {
        let space_id = SpaceId::new();
        let table_id = TableId::new();
        let record_id = RecordId::new();
        let table = sample_table(space_id, table_id);
        let fields = sample_fields();

        let original_data = json!({
            "title": "   !!!   ",
            "done": false,
            "score": -7,
            "tags": []
        });
        let record = TableRecordView {
            id: record_id,
            table_id,
            space_id,
            data: original_data.clone(),
            body_markdown: String::new(),
            version: 1,
            row_seq: None,
            parent_record_id: None,
            created_by: None,
            updated_by: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };

        let projection = render_record_obsidian_markdown(&table, &fields, &record);
        let expected_short = &record_id.as_uuid().simple().to_string()[..8];
        assert_eq!(projection.filename, format!("{expected_short}.md"));

        let (parsed_data, parsed_body) =
            parse_record_obsidian_markdown(&projection.markdown, &fields)?;
        assert_eq!(parsed_data, original_data);
        assert_eq!(parsed_body, "");

        Ok(())
    }

    #[test]
    fn parse_rejects_missing_frontmatter_and_type_mismatches() {
        let fields = sample_fields();

        assert!(matches!(
            parse_record_obsidian_markdown("# No frontmatter here", &fields),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            parse_record_obsidian_markdown("---\nscore: not-a-number\n---\n\nbody", &fields),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            parse_record_obsidian_markdown("---\ndone: maybe\n---\n\nbody", &fields),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn parse_accepts_flow_sequence_and_single_quoted_scalars()
    -> Result<(), Box<dyn std::error::Error>> {
        let fields = sample_fields();
        let md = "---\ntitle: 'It''s a test: #1'\ntags: [\"P0\", 'Backend, Rust']\nscore: 10\ndone: false\n---\n\nBody text";
        let (data, body) = parse_record_obsidian_markdown(md, &fields)?;
        assert_eq!(data["title"], "It's a test: #1");
        assert_eq!(data["tags"], json!(["P0", "Backend, Rust"]));
        assert_eq!(data["score"], 10);
        assert_eq!(data["done"], false);
        assert_eq!(body, "Body text");
        Ok(())
    }

    #[test]
    fn obsidian_projection_roundtrips_strong_field_types_and_computed_cells()
    -> Result<(), Box<dyn std::error::Error>> {
        let space_id = SpaceId::new();
        let table_id = TableId::new();
        let record_id = RecordId::new();
        let table = sample_table(space_id, table_id);

        let mk_strong = |key: &str, ft: FieldType, opts: Value| TableFieldView {
            id: FieldId::new(),
            table_id,
            org_id: OrgId::new(),
            space_id,
            key: key.to_string(),
            name: key.to_string(),
            field_type: ft,
            required: false,
            options_json: opts,
            position: 0,
            width_px: 180,
            created_at: Utc::now(),
        };

        let fields = vec![
            mk_strong("title", FieldType::Text, json!({})),
            mk_strong(
                "schedule",
                FieldType::Date,
                json!({ "semantic_type": "date_range" }),
            ),
            mk_strong(
                "owners",
                FieldType::Text,
                json!({ "semantic_type": "member", "multiple": true }),
            ),
            mk_strong(
                "projects",
                FieldType::Text,
                json!({ "semantic_type": "relation", "target_table_id": "tbl_p" }),
            ),
            mk_strong(
                "total_hours",
                FieldType::Text,
                json!({
                    "semantic_type": "rollup",
                    "relation_field": "projects",
                    "target_field": "hours",
                    "agg": "sum"
                }),
            ),
            mk_strong(
                "cost",
                FieldType::Text,
                json!({ "semantic_type": "formula", "expression": "{total_hours} * 10" }),
            ),
        ];

        let original_data = json!({
            "title": "Strong Row",
            "schedule": { "start": "2026-05-01", "end": "2026-05-10" },
            "owners": ["usr_1", { "id": "usr_2", "name": "Alice" }],
            "projects": ["rec_1", { "id": "rec_2", "label": "Core" }],
            "total_hours": 12,
            "cost": 120
        });
        let record = TableRecordView {
            id: record_id,
            table_id,
            space_id,
            data: original_data.clone(),
            body_markdown: "Strong notes.".to_string(),
            version: 2,
            row_seq: None,
            parent_record_id: None,
            created_by: None,
            updated_by: None,
            created_at: Utc::now(),
            updated_at: Utc::now(),
        };

        let projected = render_record_obsidian_markdown(&table, &fields, &record);
        let (parsed, body) = parse_record_obsidian_markdown(&projected.markdown, &fields)?;
        assert_eq!(parsed, original_data);
        assert_eq!(body, "Strong notes.");
        Ok(())
    }
}
