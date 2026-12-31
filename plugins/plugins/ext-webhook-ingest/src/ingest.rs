//! Declarative dotted-path JSON field transformation and `origin_echo` antiloop guard.

use std::collections::HashMap;

use fdbase_plugin_sdk::WIRE_MAX_EVENT_DEPTH;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use thiserror::Error;

use crate::verify::get_header_ci;

/// Maximum segments permitted in a dotted JSON extraction path.
pub const MAX_PATH_SEGMENTS: usize = 16;

/// Maximum field mappings permitted in a single [`TransformSpec`].
pub const MAX_FIELD_MAPPINGS: usize = 128;

/// Origin identifier stamped on outbound payloads emitted by this plugin.
pub const PLUGIN_ORIGIN_ID: &str = "ext-webhook-ingest";

/// HTTP headers checked for antiloop / recursion guards.
pub const HEADER_ORIGIN: &str = "x-fdbase-origin";
pub const HEADER_ORIGIN_ECHO: &str = "x-fdbase-origin-echo";
pub const HEADER_EVENT_DEPTH: &str = "x-fdbase-event-depth";

/// Target envelope produced by a declarative webhook transform.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransformTarget {
    TableRow,
    WorkflowTrigger,
}

/// Optional scalar coercion applied after dotted-path extraction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CoerceType {
    String,
    Number,
    Boolean,
}

/// Single declarative field mapping from a dotted JSON source path to a normalized target field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FieldMapping {
    pub target_field: String,
    pub source_path: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_value: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coerce: Option<CoerceType>,
}

/// Complete declarative transform specification for a webhook source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransformSpec {
    pub target: TransformTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(default)]
    pub mappings: Vec<FieldMapping>,
    #[serde(default)]
    pub include_raw_metadata: bool,
}

/// Normalized output emitted for either a table row upsert or a workflow trigger invocation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransformedPayload {
    pub target: TransformTarget,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub source: String,
    pub delivery_id: String,
    pub fields: Map<String, Value>,
    pub origin: String,
    pub origin_echo: bool,
    pub event_depth: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_metadata: Option<Value>,
}

/// Errors produced during antiloop checking, source validation, or declarative transformation.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum IngestError {
    #[error("invalid webhook source '{0}': expected ^[a-zA-Z0-9][a-zA-Z0-9._-]{{0,63}}$")]
    InvalidSource(String),

    #[error("origin_echo antiloop triggered (origin='{origin}')")]
    OriginEchoLoop { origin: String },

    #[error("event recursion depth {depth} exceeds maximum {max}")]
    MaxDepthExceeded { depth: u32, max: u32 },

    #[error("invalid transform spec: {0}")]
    InvalidSpec(String),

    #[error("invalid dotted path '{0}'")]
    InvalidPath(String),

    #[error("missing required field '{target_field}' from path '{source_path}'")]
    MissingRequiredField {
        target_field: String,
        source_path: String,
    },

    #[error("failed coercing field '{target_field}' to {expected}")]
    CoercionFailed {
        target_field: String,
        expected: &'static str,
    },
}

/// Validates a webhook `{source}` route parameter.
pub fn validate_source_name(source: &str) -> Result<(), IngestError> {
    let bytes = source.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return Err(IngestError::InvalidSource(source.to_string()));
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(IngestError::InvalidSource(source.to_string()));
    }
    if !bytes
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(IngestError::InvalidSource(source.to_string()));
    }
    if source.contains("..") {
        return Err(IngestError::InvalidSource(source.to_string()));
    }
    Ok(())
}

/// Inspects HTTP headers and payload metadata for `origin_echo` loops and event recursion depth.
/// Returns the verified inbound depth (`0..WIRE_MAX_EVENT_DEPTH`) when safe to process.
pub fn check_antiloop(
    headers: &HashMap<String, String>,
    payload: &Value,
) -> Result<u32, IngestError> {
    if let Some(echo_hdr) = get_header_ci(headers, HEADER_ORIGIN_ECHO)
        && matches!(echo_hdr.to_ascii_lowercase().as_str(), "true" | "1" | "yes")
    {
        return Err(IngestError::OriginEchoLoop {
            origin: get_header_ci(headers, HEADER_ORIGIN)
                .unwrap_or("header:origin_echo")
                .to_string(),
        });
    }

    if let Some(origin_hdr) = get_header_ci(headers, HEADER_ORIGIN)
        && is_fdbase_origin(origin_hdr)
    {
        return Err(IngestError::OriginEchoLoop {
            origin: origin_hdr.to_string(),
        });
    }

    if payload
        .get("origin_echo")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        || payload
            .get("meta")
            .and_then(|m| m.get("origin_echo"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
    {
        let origin = payload
            .get("origin")
            .and_then(Value::as_str)
            .or_else(|| {
                payload
                    .get("meta")
                    .and_then(|m| m.get("origin"))
                    .and_then(Value::as_str)
            })
            .unwrap_or("payload:origin_echo")
            .to_string();
        return Err(IngestError::OriginEchoLoop { origin });
    }

    for candidate in [
        payload.get("origin").and_then(Value::as_str),
        payload.get("_origin").and_then(Value::as_str),
        payload.get("source_origin").and_then(Value::as_str),
        payload
            .get("meta")
            .and_then(|m| m.get("origin"))
            .and_then(Value::as_str),
    ] {
        if let Some(origin) = candidate
            && is_fdbase_origin(origin)
        {
            return Err(IngestError::OriginEchoLoop {
                origin: origin.to_string(),
            });
        }
    }

    let header_depth = get_header_ci(headers, HEADER_EVENT_DEPTH)
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(0);
    let payload_depth = payload
        .get("event_depth")
        .and_then(Value::as_u64)
        .or_else(|| {
            payload
                .get("meta")
                .and_then(|m| m.get("event_depth"))
                .and_then(Value::as_u64)
        })
        .and_then(|d| u32::try_from(d).ok())
        .unwrap_or(0);

    let depth = header_depth.max(payload_depth);
    if depth >= WIRE_MAX_EVENT_DEPTH {
        return Err(IngestError::MaxDepthExceeded {
            depth,
            max: WIRE_MAX_EVENT_DEPTH,
        });
    }

    Ok(depth)
}

fn is_fdbase_origin(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    lower == "fdbase"
        || lower == PLUGIN_ORIGIN_ID
        || lower.starts_with("fdbase:")
        || lower.starts_with("fdbase.")
}

/// Extracts a value from `payload` following a dotted JSON path (e.g. `"customer.email"` or
/// `"items.0.sku"`).
pub fn extract_dotted_path<'a>(
    payload: &'a Value,
    path: &str,
) -> Result<Option<&'a Value>, IngestError> {
    let trimmed = path.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.contains("..")
    {
        return Err(IngestError::InvalidPath(path.to_string()));
    }

    let segments: Vec<&str> = trimmed.split('.').collect();
    if segments.len() > MAX_PATH_SEGMENTS {
        return Err(IngestError::InvalidPath(path.to_string()));
    }

    let mut current = payload;
    for seg in segments {
        if seg.is_empty() || seg.chars().any(char::is_control) {
            return Err(IngestError::InvalidPath(path.to_string()));
        }
        match current {
            Value::Object(map) => {
                let Some(next) = map.get(seg) else {
                    return Ok(None);
                };
                current = next;
            }
            Value::Array(items) => {
                let Ok(idx) = seg.parse::<usize>() else {
                    return Ok(None);
                };
                let Some(next) = items.get(idx) else {
                    return Ok(None);
                };
                current = next;
            }
            _ => return Ok(None),
        }
    }

    Ok(Some(current))
}

/// Applies a declarative [`TransformSpec`] to an inbound webhook payload after validating the
/// source identifier and checking `origin_echo` antiloop invariants.
pub fn transform_payload(
    source: &str,
    delivery_id: &str,
    headers: &HashMap<String, String>,
    payload: &Value,
    spec: &TransformSpec,
) -> Result<TransformedPayload, IngestError> {
    validate_source_name(source)?;
    let inbound_depth = check_antiloop(headers, payload)?;

    if spec.mappings.len() > MAX_FIELD_MAPPINGS {
        return Err(IngestError::InvalidSpec(format!(
            "mappings count {} exceeds maximum {MAX_FIELD_MAPPINGS}",
            spec.mappings.len()
        )));
    }

    let mut fields = Map::new();
    if spec.mappings.is_empty() {
        // Default passthrough normalization for object payloads when no explicit mappings exist.
        if let Some(obj) = payload.as_object() {
            for (k, v) in obj {
                if !matches!(k.as_str(), "origin_echo" | "_origin" | "event_depth") {
                    fields.insert(k.clone(), v.clone());
                }
            }
        } else {
            fields.insert("value".to_string(), payload.clone());
        }
    } else {
        for rule in &spec.mappings {
            validate_target_field(&rule.target_field)?;
            let extracted = extract_dotted_path(payload, &rule.source_path)?
                .cloned()
                .filter(|v| !v.is_null());

            let resolved = match extracted {
                Some(val) => Some(apply_coercion(&rule.target_field, val, rule.coerce)?),
                None => match &rule.default_value {
                    Some(default_val) => Some(apply_coercion(
                        &rule.target_field,
                        default_val.clone(),
                        rule.coerce,
                    )?),
                    None if rule.required => {
                        return Err(IngestError::MissingRequiredField {
                            target_field: rule.target_field.clone(),
                            source_path: rule.source_path.clone(),
                        });
                    }
                    None => None,
                },
            };

            if let Some(val) = resolved {
                fields.insert(rule.target_field.clone(), val);
            }
        }
    }

    let raw_metadata = if spec.include_raw_metadata {
        Some(json!({
            "source": source,
            "delivery_id": delivery_id,
            "header_count": headers.len(),
        }))
    } else {
        None
    };

    Ok(TransformedPayload {
        target: spec.target,
        target_id: spec.target_id.clone(),
        source: source.to_string(),
        delivery_id: delivery_id.to_string(),
        fields,
        origin: PLUGIN_ORIGIN_ID.to_string(),
        origin_echo: true,
        event_depth: inbound_depth.saturating_add(1),
        raw_metadata,
    })
}

fn validate_target_field(name: &str) -> Result<(), IngestError> {
    let bytes = name.as_bytes();
    if bytes.is_empty()
        || bytes.len() > 64
        || !bytes[0].is_ascii_alphabetic()
        || !bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(IngestError::InvalidSpec(format!(
            "invalid target_field '{name}'"
        )));
    }
    Ok(())
}

fn apply_coercion(
    target_field: &str,
    value: Value,
    coerce: Option<CoerceType>,
) -> Result<Value, IngestError> {
    let Some(kind) = coerce else {
        return Ok(value);
    };
    match kind {
        CoerceType::String => match value {
            Value::String(s) => Ok(Value::String(s)),
            Value::Number(n) => Ok(Value::String(n.to_string())),
            Value::Bool(b) => Ok(Value::String(b.to_string())),
            _ => Err(IngestError::CoercionFailed {
                target_field: target_field.to_string(),
                expected: "string",
            }),
        },
        CoerceType::Number => match value {
            Value::Number(n) => Ok(Value::Number(n)),
            Value::String(s) => {
                let trimmed = s.trim();
                if let Ok(i) = trimmed.parse::<i64>() {
                    Ok(Value::from(i))
                } else if let Ok(f) = trimmed.parse::<f64>()
                    && let Some(num) = serde_json::Number::from_f64(f)
                {
                    Ok(Value::Number(num))
                } else {
                    Err(IngestError::CoercionFailed {
                        target_field: target_field.to_string(),
                        expected: "number",
                    })
                }
            }
            _ => Err(IngestError::CoercionFailed {
                target_field: target_field.to_string(),
                expected: "number",
            }),
        },
        CoerceType::Boolean => match value {
            Value::Bool(b) => Ok(Value::Bool(b)),
            Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
                "true" | "1" | "yes" => Ok(Value::Bool(true)),
                "false" | "0" | "no" => Ok(Value::Bool(false)),
                _ => Err(IngestError::CoercionFailed {
                    target_field: target_field.to_string(),
                    expected: "boolean",
                }),
            },
            Value::Number(n) => match n.as_i64() {
                Some(1) => Ok(Value::Bool(true)),
                Some(0) => Ok(Value::Bool(false)),
                _ => Err(IngestError::CoercionFailed {
                    target_field: target_field.to_string(),
                    expected: "boolean",
                }),
            },
            _ => Err(IngestError::CoercionFailed {
                target_field: target_field.to_string(),
                expected: "boolean",
            }),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_nested_object_and_array_paths() -> Result<(), IngestError> {
        let payload = json!({
            "customer": {
                "name": "Acme Corp",
                "contact": { "email": "ops@acme.example" }
            },
            "items": [
                { "sku": "SKU-100", "qty": "3" },
                { "sku": "SKU-200", "qty": "5" }
            ]
        });

        assert_eq!(
            extract_dotted_path(&payload, "customer.contact.email")?,
            Some(&json!("ops@acme.example"))
        );
        assert_eq!(
            extract_dotted_path(&payload, "items.1.sku")?,
            Some(&json!("SKU-200"))
        );
        assert_eq!(extract_dotted_path(&payload, "items.9.sku")?, None);
        assert!(extract_dotted_path(&payload, "customer..email").is_err());
        assert!(extract_dotted_path(&payload, ".leading").is_err());
        Ok(())
    }

    #[test]
    fn transforms_payload_into_table_row_with_defaults_and_coercion() -> Result<(), IngestError> {
        let payload = json!({
            "event": "lead.created",
            "lead": {
                "company": "Northstar Labs",
                "score": "85",
                "vip": "yes"
            }
        });
        let spec = TransformSpec {
            target: TransformTarget::TableRow,
            target_id: Some("tbl_leads".to_string()),
            mappings: vec![
                FieldMapping {
                    target_field: "company_name".to_string(),
                    source_path: "lead.company".to_string(),
                    required: true,
                    default_value: None,
                    coerce: Some(CoerceType::String),
                },
                FieldMapping {
                    target_field: "score".to_string(),
                    source_path: "lead.score".to_string(),
                    required: true,
                    default_value: None,
                    coerce: Some(CoerceType::Number),
                },
                FieldMapping {
                    target_field: "is_vip".to_string(),
                    source_path: "lead.vip".to_string(),
                    required: false,
                    default_value: None,
                    coerce: Some(CoerceType::Boolean),
                },
                FieldMapping {
                    target_field: "stage".to_string(),
                    source_path: "lead.stage".to_string(),
                    required: false,
                    default_value: Some(json!("new")),
                    coerce: None,
                },
            ],
            include_raw_metadata: true,
        };

        let out = transform_payload("crm-form", "deliv-10", &HashMap::new(), &payload, &spec)?;
        assert_eq!(out.target, TransformTarget::TableRow);
        assert_eq!(out.target_id.as_deref(), Some("tbl_leads"));
        assert_eq!(
            out.fields.get("company_name"),
            Some(&json!("Northstar Labs"))
        );
        assert_eq!(out.fields.get("score"), Some(&json!(85)));
        assert_eq!(out.fields.get("is_vip"), Some(&json!(true)));
        assert_eq!(out.fields.get("stage"), Some(&json!("new")));
        assert!(out.origin_echo);
        assert_eq!(out.event_depth, 1);
        assert!(out.raw_metadata.is_some());
        Ok(())
    }

    #[test]
    fn rejects_origin_echo_loops_and_excessive_depth() {
        let mut hdrs = HashMap::new();
        hdrs.insert(
            "X-FDBase-Origin".to_string(),
            "ext-webhook-ingest".to_string(),
        );
        assert_eq!(
            check_antiloop(&hdrs, &json!({})),
            Err(IngestError::OriginEchoLoop {
                origin: "ext-webhook-ingest".to_string()
            })
        );

        assert_eq!(
            check_antiloop(
                &HashMap::new(),
                &json!({ "origin_echo": true, "origin": "fdbase:workflow" })
            ),
            Err(IngestError::OriginEchoLoop {
                origin: "fdbase:workflow".to_string()
            })
        );

        let mut deep_hdrs = HashMap::new();
        deep_hdrs.insert(
            "X-FDBase-Event-Depth".to_string(),
            WIRE_MAX_EVENT_DEPTH.to_string(),
        );
        assert_eq!(
            check_antiloop(&deep_hdrs, &json!({})),
            Err(IngestError::MaxDepthExceeded {
                depth: WIRE_MAX_EVENT_DEPTH,
                max: WIRE_MAX_EVENT_DEPTH,
            })
        );
    }

    #[test]
    fn rejects_missing_required_field() {
        let spec = TransformSpec {
            target: TransformTarget::WorkflowTrigger,
            target_id: Some("wf_inbound".to_string()),
            mappings: vec![FieldMapping {
                target_field: "order_id".to_string(),
                source_path: "data.order.id".to_string(),
                required: true,
                default_value: None,
                coerce: None,
            }],
            include_raw_metadata: false,
        };
        let err = transform_payload(
            "shopify",
            "deliv-11",
            &HashMap::new(),
            &json!({ "data": {} }),
            &spec,
        );
        assert_eq!(
            err,
            Err(IngestError::MissingRequiredField {
                target_field: "order_id".to_string(),
                source_path: "data.order.id".to_string(),
            })
        );
    }
}
