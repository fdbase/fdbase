//! Cell value validation for all base and Feishu Bitable [`StrongFieldType`] variants.

use chrono::{DateTime, NaiveDate, NaiveDateTime};
use fdbase_proto::AppError;
use fdbase_proto::dto::tables::TableFieldView;
use serde_json::Value;

use crate::fields::{StrongFieldType, extract_select_options};

const MAX_PHONE_LEN: usize = 32;

/// Strictly validates an ISO-8601 calendar date (`YYYY-MM-DD`, or `YYYY-MM-DD[T ]HH:MM...`)
/// against real calendar dates (rejecting impossible dates like `2026-02-30` or `2026-13-01`
/// that would crash PostgreSQL `::date` casts).
pub fn parse_strict_calendar_date(raw: &str, field_key: &str) -> Result<NaiveDate, AppError> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 10
        || !bytes[0..4].iter().all(u8::is_ascii_digit)
        || bytes[4] != b'-'
        || !bytes[5..7].iter().all(u8::is_ascii_digit)
        || bytes[7] != b'-'
        || !bytes[8..10].iter().all(u8::is_ascii_digit)
    {
        return Err(AppError::BadRequest(format!(
            "field '{field_key}' expects a valid YYYY-MM-DD calendar date (got '{trimmed}')"
        )));
    }

    let date = NaiveDate::parse_from_str(&trimmed[..10], "%Y-%m-%d").map_err(|_| {
        AppError::BadRequest(format!(
            "field '{field_key}' has invalid calendar date '{trimmed}'"
        ))
    })?;

    if trimmed.len() > 10 {
        let sep = bytes[10];
        if !matches!(sep, b'T' | b't' | b' ') {
            return Err(AppError::BadRequest(format!(
                "field '{field_key}' has invalid ISO date/time format '{trimmed}'"
            )));
        }
        let valid_ts = DateTime::parse_from_rfc3339(trimmed).is_ok()
            || NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%dT%H:%M:%S%.f").is_ok()
            || NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M:%S%.f").is_ok()
            || NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%dT%H:%M").is_ok()
            || NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%d %H:%M").is_ok();
        if !valid_ts {
            return Err(AppError::BadRequest(format!(
                "field '{field_key}' has invalid ISO timestamp '{trimmed}'"
            )));
        }
    }

    Ok(date)
}

/// Validates a non-null cell value against a [`TableFieldView`], supporting all base
/// [`FieldType`]s and extended Feishu Bitable [`StrongFieldType`] variants.
pub fn validate_strong_cell_value(field: &TableFieldView, value: &Value) -> Result<(), AppError> {
    let key = &field.key;
    match StrongFieldType::from_field(field) {
        StrongFieldType::Text => {
            if !value.is_string() {
                return Err(AppError::BadRequest(format!(
                    "field '{key}' expects a string ({})",
                    field.field_type
                )));
            }
        }
        StrongFieldType::Date => {
            let s = value.as_str().ok_or_else(|| {
                AppError::BadRequest(format!(
                    "field '{key}' expects a YYYY-MM-DD date string ({})",
                    field.field_type
                ))
            })?;
            if !s.trim().is_empty() {
                let _ = parse_strict_calendar_date(s, key)?;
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
        StrongFieldType::Relation | StrongFieldType::BiRelation => {
            validate_relation_cell(key, value)?
        }
        StrongFieldType::Currency | StrongFieldType::Progress => {
            validate_finite_number_cell(key, value)?
        }
        StrongFieldType::Rating => validate_rating_cell(key, &field.options_json, value)?,
        StrongFieldType::Phone => validate_phone_cell(key, value)?,
        StrongFieldType::Barcode => {
            if !value.is_string() {
                return Err(AppError::BadRequest(format!(
                    "field '{key}' barcode expects a string"
                )));
            }
        }
        StrongFieldType::Location => validate_location_cell(key, value)?,
        StrongFieldType::Attachment => validate_attachment_cell(key, value)?,
        StrongFieldType::Stage => validate_stage_cell(key, &field.options_json, value)?,
        StrongFieldType::Group => validate_group_cell(key, value)?,
        StrongFieldType::Button => validate_button_cell(key, value)?,
        StrongFieldType::AiField => validate_ai_field_cell(key, &field.options_json, value)?,
        StrongFieldType::Rollup
        | StrongFieldType::Formula
        | StrongFieldType::Lookup
        | StrongFieldType::CreatedTime
        | StrongFieldType::UpdatedTime
        | StrongFieldType::CreatedBy
        | StrongFieldType::UpdatedBy
        | StrongFieldType::AutoNumber => {
            return Err(AppError::BadRequest(format!(
                "field '{key}' is a computed {} field and cannot be written directly",
                StrongFieldType::from_field(field)
            )));
        }
    }
    Ok(())
}

fn validate_date_range_cell(key: &str, value: &Value) -> Result<(), AppError> {
    if let Some(s) = value.as_str() {
        if !s.trim().is_empty() {
            let _ = parse_strict_calendar_date(s, key)?;
        }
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
    let start_date = parse_strict_calendar_date(start, key)?;

    if let Some(end_val) = obj.get("end")
        && !end_val.is_null()
    {
        let end = end_val.as_str().map(str::trim).ok_or_else(|| {
            AppError::BadRequest(format!("field '{key}' date_range 'end' must be a string"))
        })?;
        if !end.is_empty() {
            let end_date = parse_strict_calendar_date(end, key)?;
            if end_date < start_date {
                return Err(AppError::BadRequest(format!(
                    "field '{key}' date_range 'end' ({end}) cannot be before 'start' ({start})"
                )));
            }
        }
    }

    if let Some(rem) = obj.get("reminder_at")
        && !rem.is_null()
    {
        let rem_str = rem.as_str().map(str::trim).ok_or_else(|| {
            AppError::BadRequest(format!(
                "field '{key}' date_range 'reminder_at' must be a string"
            ))
        })?;
        if !rem_str.is_empty() {
            let _ = parse_strict_calendar_date(rem_str, key)?;
        }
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

fn validate_finite_number_cell(key: &str, value: &Value) -> Result<(), AppError> {
    let Some(n) = value.as_f64() else {
        return Err(AppError::BadRequest(format!(
            "field '{key}' expects a finite number"
        )));
    };
    if !n.is_finite() {
        return Err(AppError::BadRequest(format!(
            "field '{key}' expects a finite number"
        )));
    }
    Ok(())
}

fn validate_rating_cell(key: &str, options_json: &Value, value: &Value) -> Result<(), AppError> {
    let max = options_json
        .get("max")
        .and_then(Value::as_u64)
        .unwrap_or(5)
        .clamp(1, 10);
    let Some(n) = value.as_u64() else {
        return Err(AppError::BadRequest(format!(
            "field '{key}' rating expects an integer in 0..={max}"
        )));
    };
    if n > max {
        return Err(AppError::BadRequest(format!(
            "field '{key}' rating value {n} exceeds max {max}"
        )));
    }
    Ok(())
}

fn validate_phone_cell(key: &str, value: &Value) -> Result<(), AppError> {
    let s = value
        .as_str()
        .ok_or_else(|| AppError::BadRequest(format!("field '{key}' expects a phone string")))?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    if trimmed.len() > MAX_PHONE_LEN {
        return Err(AppError::BadRequest(format!(
            "field '{key}' phone must be <= {MAX_PHONE_LEN} characters"
        )));
    }
    if !trimmed
        .bytes()
        .all(|b| b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'(' | b')' | b' ' | b'.'))
    {
        return Err(AppError::BadRequest(format!(
            "field '{key}' phone contains invalid characters"
        )));
    }
    Ok(())
}

fn validate_location_cell(key: &str, value: &Value) -> Result<(), AppError> {
    if value.is_string() {
        return Ok(());
    }
    let Some(obj) = value.as_object() else {
        return Err(AppError::BadRequest(format!(
            "field '{key}' location expects an address string or {{ address, lat?, lng?, name? }} object"
        )));
    };
    let address = obj.get("address").and_then(Value::as_str).ok_or_else(|| {
        AppError::BadRequest(format!("field '{key}' location requires string 'address'"))
    })?;
    if address.trim().is_empty() {
        return Err(AppError::BadRequest(format!(
            "field '{key}' location 'address' must not be empty"
        )));
    }
    if let Some(lat_v) = obj.get("lat")
        && !lat_v.is_null()
    {
        let lat = lat_v.as_f64().filter(|x| x.is_finite()).ok_or_else(|| {
            AppError::BadRequest(format!("field '{key}' location 'lat' must be a number"))
        })?;
        if !(-90.0..=90.0).contains(&lat) {
            return Err(AppError::BadRequest(format!(
                "field '{key}' location 'lat' ({lat}) must be in [-90, 90]"
            )));
        }
    }
    if let Some(lng_v) = obj.get("lng")
        && !lng_v.is_null()
    {
        let lng = lng_v.as_f64().filter(|x| x.is_finite()).ok_or_else(|| {
            AppError::BadRequest(format!("field '{key}' location 'lng' must be a number"))
        })?;
        if !(-180.0..=180.0).contains(&lng) {
            return Err(AppError::BadRequest(format!(
                "field '{key}' location 'lng' ({lng}) must be in [-180, 180]"
            )));
        }
    }
    Ok(())
}

fn validate_attachment_cell(key: &str, value: &Value) -> Result<(), AppError> {
    let arr = value.as_array().ok_or_else(|| {
        AppError::BadRequest(format!(
            "field '{key}' attachment expects a JSON array of {{ name, url, ... }} objects"
        ))
    })?;
    for item in arr {
        let obj = item.as_object().ok_or_else(|| {
            AppError::BadRequest(format!(
                "field '{key}' attachment items must be JSON objects"
            ))
        })?;
        let _name = obj
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(format!(
                    "field '{key}' attachment item requires non-empty 'name'"
                ))
            })?;
        let url_raw = obj
            .get("url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(format!(
                    "field '{key}' attachment item requires non-empty 'url'"
                ))
            })?;
        validate_safe_attachment_url(key, url_raw)?;
        if let Some(size) = obj.get("size")
            && !size.is_null()
            && size.as_u64().is_none()
        {
            return Err(AppError::BadRequest(format!(
                "field '{key}' attachment 'size' must be a non-negative integer"
            )));
        }
    }
    Ok(())
}

fn validate_safe_attachment_url(key: &str, raw: &str) -> Result<(), AppError> {
    let lower = raw.to_ascii_lowercase();
    if lower.starts_with("javascript:")
        || lower.starts_with("data:")
        || lower.starts_with("vbscript:")
    {
        return Err(AppError::BadRequest(format!(
            "field '{key}' attachment URL scheme is forbidden"
        )));
    }
    if raw.starts_with("/api/v1/") {
        return Ok(());
    }
    let parsed = url::Url::parse(raw).map_err(|_| {
        AppError::BadRequest(format!(
            "field '{key}' attachment URL must be relative '/api/v1/...' or http(s)://"
        ))
    })?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::BadRequest(format!(
            "field '{key}' attachment URL must use http, https, or relative /api/v1/ path"
        )));
    }
    Ok(())
}

fn validate_stage_cell(key: &str, options_json: &Value, value: &Value) -> Result<(), AppError> {
    let s = value
        .as_str()
        .ok_or_else(|| AppError::BadRequest(format!("field '{key}' stage expects a string")))?;
    if !s.is_empty() {
        let opts = extract_select_options(options_json);
        if !opts.is_empty() && !opts.iter().any(|o| o.label == s) {
            return Err(AppError::BadRequest(format!(
                "field '{key}' stage '{s}' is not in allowed stages"
            )));
        }
    }
    Ok(())
}

fn validate_group_cell(key: &str, value: &Value) -> Result<(), AppError> {
    if let Some(arr) = value.as_array() {
        for item in arr {
            validate_single_group_item(key, item)?;
        }
        return Ok(());
    }
    validate_single_group_item(key, value)
}

fn validate_single_group_item(key: &str, item: &Value) -> Result<(), AppError> {
    if let Some(s) = item.as_str() {
        if s.trim().is_empty() {
            return Err(AppError::BadRequest(format!(
                "field '{key}' group identifier must not be empty"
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
        "field '{key}' group expects a group ID string, {{ id, name? }}, or array thereof"
    )))
}

fn validate_button_cell(key: &str, value: &Value) -> Result<(), AppError> {
    if value.is_object() {
        return Ok(());
    }
    Err(AppError::BadRequest(format!(
        "field '{key}' button state must be a JSON object or null"
    )))
}

fn validate_ai_field_cell(key: &str, options_json: &Value, value: &Value) -> Result<(), AppError> {
    let output_format = options_json
        .get("output_format")
        .and_then(Value::as_str)
        .unwrap_or("text");
    if output_format == "json" {
        return Ok(());
    }
    if !value.is_string() {
        return Err(AppError::BadRequest(format!(
            "field '{key}' ai_field expects a string value"
        )));
    }
    Ok(())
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
