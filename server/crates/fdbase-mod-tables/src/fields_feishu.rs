//! Extended Feishu Bitable field options, cell validators, auto-number formatting,
//! and button URL template interpolation (`StrongFieldType` parity).

use chrono::{DateTime, Utc};
use fdbase_proto::AppError;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::fields::validate_select_options_map;

/// Schema configuration for `bi_relation` fields in `options_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BiRelationOptions {
    pub target_table_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reverse_field_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_field: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multiple: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skip_reverse_create: Option<bool>,
}

/// Schema configuration for `lookup` computed fields in `options_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LookupOptions {
    pub relation_field: String,
    pub target_field: String,
}

/// Schema configuration for `auto_number` system fields in `options_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutoNumberOptions {
    #[serde(default)]
    pub prefix: String,
    #[serde(default)]
    pub suffix: String,
    #[serde(default = "default_auto_number_digits")]
    pub digits: u8,
    #[serde(default)]
    pub include_date: bool,
}

const fn default_auto_number_digits() -> u8 {
    4
}

/// Supported action kinds for `button` columns.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ButtonActionType {
    Workflow,
    Webhook,
    OpenUrl,
    AiFill,
}

/// Schema configuration for `button` action columns in `options_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ButtonOptions {
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    pub action_type: ButtonActionType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub webhook_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_field_key: Option<String>,
}

/// Schema configuration for `ai_field` auto-fill columns in `options_json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiFieldOptions {
    pub prompt: String,
    #[serde(default)]
    pub source_fields: Vec<String>,
    #[serde(default)]
    pub auto_run: bool,
    #[serde(default = "default_ai_output_format")]
    pub output_format: String,
}

fn default_ai_output_format() -> String {
    "text".to_string()
}

// ============================================================================
// Option Parsers & Validators
// ============================================================================

/// Parses [`BiRelationOptions`] from `options_json`.
#[must_use]
pub fn parse_bi_relation_options(options_json: &Value) -> Option<BiRelationOptions> {
    let obj = options_json.as_object()?;
    let target_table_id = obj
        .get("target_table_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?
        .to_string();
    let reverse_field_key = obj
        .get("reverse_field_key")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let display_field = obj
        .get("display_field")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let multiple = obj.get("multiple").and_then(Value::as_bool);
    let skip_reverse_create = obj.get("skip_reverse_create").and_then(Value::as_bool);
    Some(BiRelationOptions {
        target_table_id,
        reverse_field_key,
        display_field,
        multiple,
        skip_reverse_create,
    })
}

/// Parses and validates [`LookupOptions`] from `options_json`.
pub fn parse_lookup_options(options_json: &Value) -> Result<LookupOptions, AppError> {
    let Some(obj) = options_json.as_object() else {
        return Err(AppError::BadRequest(
            "lookup options_json must be an object".into(),
        ));
    };
    let relation_field = obj
        .get("relation_field")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest(
                "lookup field requires non-empty options_json.relation_field".into(),
            )
        })?
        .to_string();
    let target_field = obj
        .get("target_field")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("lookup field requires non-empty options_json.target_field".into())
        })?
        .to_string();
    Ok(LookupOptions {
        relation_field,
        target_field,
    })
}

/// Parses and validates [`AutoNumberOptions`] from `options_json`.
pub fn parse_auto_number_options(options_json: &Value) -> Result<AutoNumberOptions, AppError> {
    let Some(obj) = options_json.as_object() else {
        return Err(AppError::BadRequest(
            "auto_number options_json must be an object".into(),
        ));
    };
    let prefix = match obj.get("prefix") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => {
            if s.len() > 32 {
                return Err(AppError::BadRequest(
                    "auto_number options_json.prefix must be <= 32 chars".into(),
                ));
            }
            s.clone()
        }
        _ => {
            return Err(AppError::BadRequest(
                "auto_number options_json.prefix must be a string".into(),
            ));
        }
    };
    let suffix = match obj.get("suffix") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => {
            if s.len() > 32 {
                return Err(AppError::BadRequest(
                    "auto_number options_json.suffix must be <= 32 chars".into(),
                ));
            }
            s.clone()
        }
        _ => {
            return Err(AppError::BadRequest(
                "auto_number options_json.suffix must be a string".into(),
            ));
        }
    };
    let digits = match obj.get("digits") {
        None | Some(Value::Null) => 4u8,
        Some(v) => {
            let n = v.as_u64().ok_or_else(|| {
                AppError::BadRequest("auto_number options_json.digits must be an integer".into())
            })?;
            if !(1..=12).contains(&n) {
                return Err(AppError::BadRequest(
                    "auto_number options_json.digits must be in 1..=12".into(),
                ));
            }
            n as u8
        }
    };
    let include_date = match obj.get("include_date") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(AppError::BadRequest(
                "auto_number options_json.include_date must be a boolean".into(),
            ));
        }
    };
    Ok(AutoNumberOptions {
        prefix,
        suffix,
        digits,
        include_date,
    })
}

/// Formats an `auto_number` display string from `row_seq` and `created_at`.
#[must_use]
pub fn format_auto_number(
    opts: &AutoNumberOptions,
    row_seq: i64,
    created_at: DateTime<Utc>,
) -> String {
    let seq = row_seq.max(0);
    let width = usize::from(opts.digits.clamp(1, 12));
    if opts.include_date {
        let date_str = created_at.format("%Y%m%d");
        format!("{}{date_str}-{seq:0>width$}{}", opts.prefix, opts.suffix)
    } else {
        format!("{}{seq:0>width$}{}", opts.prefix, opts.suffix)
    }
}

/// Parses and validates [`ButtonOptions`] from `options_json`.
pub fn parse_button_options(options_json: &Value) -> Result<ButtonOptions, AppError> {
    let Some(obj) = options_json.as_object() else {
        return Err(AppError::BadRequest(
            "button options_json must be an object".into(),
        ));
    };
    let label = obj
        .get("label")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Run")
        .to_string();
    let color = obj
        .get("color")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let action_raw = obj
        .get("action_type")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("open_url");
    let action_type = match action_raw {
        "workflow" => ButtonActionType::Workflow,
        "webhook" => ButtonActionType::Webhook,
        "open_url" => ButtonActionType::OpenUrl,
        "ai_fill" => ButtonActionType::AiFill,
        other => {
            return Err(AppError::BadRequest(format!(
                "invalid button action_type '{other}' (expected workflow|webhook|open_url|ai_fill)"
            )));
        }
    };
    let opt_str = |k: &str| {
        obj.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    Ok(ButtonOptions {
        label,
        color,
        action_type,
        workflow_id: opt_str("workflow_id"),
        webhook_url: opt_str("webhook_url"),
        url_template: opt_str("url_template"),
        target_field_key: opt_str("target_field_key"),
    })
}

/// Parses and validates [`AiFieldOptions`] from `options_json`.
pub fn parse_ai_field_options(options_json: &Value) -> Result<AiFieldOptions, AppError> {
    let Some(obj) = options_json.as_object() else {
        return Err(AppError::BadRequest(
            "ai_field options_json must be an object".into(),
        ));
    };
    let prompt = obj
        .get("prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            AppError::BadRequest("ai_field requires non-empty options_json.prompt".into())
        })?
        .to_string();
    let source_fields = match obj.get("source_fields") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => {
            let mut keys = Vec::with_capacity(arr.len());
            for item in arr {
                let s = item.as_str().map(str::trim).ok_or_else(|| {
                    AppError::BadRequest(
                        "ai_field options_json.source_fields items must be strings".into(),
                    )
                })?;
                if !s.is_empty() {
                    keys.push(s.to_string());
                }
            }
            keys
        }
        _ => {
            return Err(AppError::BadRequest(
                "ai_field options_json.source_fields must be an array of strings".into(),
            ));
        }
    };
    let auto_run = match obj.get("auto_run") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        _ => {
            return Err(AppError::BadRequest(
                "ai_field options_json.auto_run must be a boolean".into(),
            ));
        }
    };
    let output_format = match obj.get("output_format") {
        None | Some(Value::Null) => "text".to_string(),
        Some(Value::String(s)) if matches!(s.trim(), "text" | "json" | "select") => {
            s.trim().to_string()
        }
        Some(Value::String(other)) => {
            return Err(AppError::BadRequest(format!(
                "invalid ai_field output_format '{other}' (expected text|json|select)"
            )));
        }
        _ => {
            return Err(AppError::BadRequest(
                "ai_field options_json.output_format must be a string".into(),
            ));
        }
    };
    Ok(AiFieldOptions {
        prompt,
        source_fields,
        auto_run,
        output_format,
    })
}

pub(crate) fn validate_number_options(obj: &Map<String, Value>) -> Result<(), AppError> {
    if let Some(fmt) = obj.get("format")
        && !fmt.is_null()
    {
        let s = fmt.as_str().ok_or_else(|| {
            AppError::BadRequest("number options_json.format must be a string".into())
        })?;
        if !matches!(s.trim(), "decimal" | "percent" | "integer") {
            return Err(AppError::BadRequest(format!(
                "invalid number format '{s}' (expected decimal|percent|integer)"
            )));
        }
    }
    if let Some(prec) = obj.get("precision")
        && !prec.is_null()
    {
        let p = prec.as_u64().ok_or_else(|| {
            AppError::BadRequest(
                "number options_json.precision must be a non-negative integer".into(),
            )
        })?;
        if p > 10 {
            return Err(AppError::BadRequest(
                "number options_json.precision must be in 0..=10".into(),
            ));
        }
    }
    if let Some(th) = obj.get("thousands")
        && !th.is_null()
        && !th.is_boolean()
    {
        return Err(AppError::BadRequest(
            "number options_json.thousands must be a boolean".into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_currency_options(obj: &Map<String, Value>) -> Result<(), AppError> {
    if let Some(code) = obj.get("currency_code")
        && !code.is_null()
        && code.as_str().map(str::trim).is_none_or(str::is_empty)
    {
        return Err(AppError::BadRequest(
            "currency options_json.currency_code must be a non-empty string".into(),
        ));
    }
    if let Some(prec) = obj.get("precision")
        && !prec.is_null()
    {
        let p = prec.as_u64().ok_or_else(|| {
            AppError::BadRequest(
                "currency options_json.precision must be a non-negative integer".into(),
            )
        })?;
        if p > 8 {
            return Err(AppError::BadRequest(
                "currency options_json.precision must be in 0..=8".into(),
            ));
        }
    }
    Ok(())
}

pub(crate) fn validate_progress_options(obj: &Map<String, Value>) -> Result<(), AppError> {
    let min = match obj.get("min") {
        None | Some(Value::Null) => 0.0,
        Some(v) => v.as_f64().filter(|x| x.is_finite()).ok_or_else(|| {
            AppError::BadRequest("progress options_json.min must be finite".into())
        })?,
    };
    let max = match obj.get("max") {
        None | Some(Value::Null) => 100.0,
        Some(v) => v.as_f64().filter(|x| x.is_finite()).ok_or_else(|| {
            AppError::BadRequest("progress options_json.max must be finite".into())
        })?,
    };
    if max <= min {
        return Err(AppError::BadRequest(
            "progress options_json.max must be greater than min".into(),
        ));
    }
    if let Some(sp) = obj.get("show_percent")
        && !sp.is_null()
        && !sp.is_boolean()
    {
        return Err(AppError::BadRequest(
            "progress options_json.show_percent must be a boolean".into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_rating_options(obj: &Map<String, Value>) -> Result<(), AppError> {
    if let Some(max) = obj.get("max")
        && !max.is_null()
    {
        let m = max.as_u64().ok_or_else(|| {
            AppError::BadRequest("rating options_json.max must be an integer".into())
        })?;
        if !(1..=10).contains(&m) {
            return Err(AppError::BadRequest(
                "rating options_json.max must be in 1..=10".into(),
            ));
        }
    }
    if let Some(icon) = obj.get("icon")
        && !icon.is_null()
    {
        let s = icon.as_str().ok_or_else(|| {
            AppError::BadRequest("rating options_json.icon must be a string".into())
        })?;
        if !matches!(s.trim(), "star" | "heart" | "flame") {
            return Err(AppError::BadRequest(format!(
                "invalid rating icon '{s}' (expected star|heart|flame)"
            )));
        }
    }
    Ok(())
}

pub(crate) fn validate_barcode_options(obj: &Map<String, Value>) -> Result<(), AppError> {
    if let Some(fmt) = obj.get("format")
        && !fmt.is_null()
    {
        let s = fmt.as_str().ok_or_else(|| {
            AppError::BadRequest("barcode options_json.format must be a string".into())
        })?;
        if !matches!(s.trim(), "qr" | "code128" | "ean13") {
            return Err(AppError::BadRequest(format!(
                "invalid barcode format '{s}' (expected qr|code128|ean13)"
            )));
        }
    }
    Ok(())
}

pub(crate) fn validate_bi_relation_options(obj: &Map<String, Value>) -> Result<(), AppError> {
    let target = obj
        .get("target_table_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if target.is_none() {
        return Err(AppError::BadRequest(
            "bi_relation requires non-empty options_json.target_table_id".into(),
        ));
    }
    if let Some(rev) = obj.get("reverse_field_key")
        && !rev.is_null()
        && rev.as_str().map(str::trim).is_none_or(str::is_empty)
    {
        return Err(AppError::BadRequest(
            "bi_relation options_json.reverse_field_key must be a non-empty string".into(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_stage_options(obj: &Map<String, Value>) -> Result<(), AppError> {
    validate_select_options_map(obj)
}

// ============================================================================
// Button URL Template Interpolation
// ============================================================================

/// Interpolates `{{field_key}}` placeholders from `record_data` using percent-encoding,
/// and validates the resulting URL uses `http://`, `https://`, or a safe relative `/` path.
pub fn interpolate_button_url(template: &str, record_data: &Value) -> Result<String, AppError> {
    let trimmed = template.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "button open_url requires non-empty options_json.url_template".into(),
        ));
    }

    let mut out = String::with_capacity(trimmed.len() + 32);
    let mut rest = trimmed;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        };
        let placeholder = after[..end].trim();
        let raw_val = record_data
            .as_object()
            .and_then(|map| map.get(placeholder))
            .map(scalar_for_url_template)
            .unwrap_or_default();
        out.push_str(&percent_encode_component(&raw_val));
        rest = &after[end + 2..];
    }
    out.push_str(rest);

    let lower = out.to_ascii_lowercase();
    if lower.starts_with("javascript:")
        || lower.starts_with("data:")
        || lower.starts_with("vbscript:")
    {
        return Err(AppError::BadRequest(
            "resolved button URL uses a forbidden scheme".into(),
        ));
    }
    if out.starts_with('/') && !out.starts_with("//") {
        return Ok(out);
    }
    let parsed = url::Url::parse(&out)
        .map_err(|err| AppError::BadRequest(format!("resolved button URL is invalid: {err}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::BadRequest(format!(
            "resolved button URL must use http, https, or relative '/' path (got '{}')",
            parsed.scheme()
        )));
    }
    Ok(out)
}

fn scalar_for_url_template(val: &Value) -> String {
    match val {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Object(obj) => obj
            .get("id")
            .or_else(|| obj.get("address"))
            .or_else(|| obj.get("start"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| val.to_string()),
        Value::Array(_) => val.to_string(),
    }
}

fn percent_encode_component(raw: &str) -> String {
    let mut encoded = String::with_capacity(raw.len());
    for byte in raw.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(*byte as char);
        } else {
            use std::fmt::Write as _;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}
