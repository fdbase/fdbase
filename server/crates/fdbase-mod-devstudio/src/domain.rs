//! Pure domain validation and diagnostic probe evaluators for `fdbase-mod-devstudio`.

use fdbase_proto::AppError;
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

/// Probe kind: plugin/extension manifest structural validation.
pub const PROBE_KIND_MANIFEST: &str = "manifest";

/// Probe kind: HMAC-SHA256 webhook signature verification.
pub const PROBE_KIND_WEBHOOK_SIGNATURE: &str = "webhook_signature";

/// Probe kind: JSON-RPC 2.0 / Wire protocol frame validation.
pub const PROBE_KIND_WIRE_FRAME: &str = "wire_frame";

/// Probe kind: fitout / template / theme preview validation.
pub const PROBE_KIND_FITOUT_PREVIEW: &str = "fitout_preview";

/// Evaluated result of a DevStudio diagnostic probe.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeOutcome {
    pub probe_kind: &'static str,
    pub ok: bool,
    pub summary: String,
    pub diagnostics: Vec<String>,
}

/// Validates and normalizes `probe_kind` against the supported set.
pub fn validate_probe_kind(raw: &str) -> Result<&'static str, AppError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        PROBE_KIND_MANIFEST => Ok(PROBE_KIND_MANIFEST),
        PROBE_KIND_WEBHOOK_SIGNATURE => Ok(PROBE_KIND_WEBHOOK_SIGNATURE),
        PROBE_KIND_WIRE_FRAME => Ok(PROBE_KIND_WIRE_FRAME),
        PROBE_KIND_FITOUT_PREVIEW => Ok(PROBE_KIND_FITOUT_PREVIEW),
        other => Err(AppError::BadRequest(format!(
            "unsupported probe_kind '{other}': expected one of \
             'manifest', 'webhook_signature', 'wire_frame', 'fitout_preview'"
        ))),
    }
}

/// Constant-time byte comparison for HMAC signature checks.
#[must_use]
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Computes the HMAC-SHA256 lowercase hex signature for a JSON payload.
pub fn sign_webhook_payload(secret: &[u8], payload_json: &Value) -> Result<String, AppError> {
    let serialized = serde_json::to_string(payload_json)
        .map_err(|e| AppError::BadRequest(format!("failed to serialize payload_json: {e}")))?;
    let mut mac = HmacSha256::new_from_slice(secret)
        .map_err(|e| AppError::Internal(format!("failed to initialize HMAC-SHA256: {e}")))?;
    mac.update(serialized.as_bytes());
    Ok(hex::encode(mac.finalize().into_bytes()))
}

/// Executes a diagnostic probe purely in memory without ever leaking `test_secret` into
/// the returned summary or diagnostics.
pub fn evaluate_probe(
    raw_kind: &str,
    payload_json: &Value,
    signature_header: Option<&str>,
    test_secret: Option<&str>,
) -> Result<ProbeOutcome, AppError> {
    let kind = validate_probe_kind(raw_kind)?;
    match kind {
        PROBE_KIND_MANIFEST => Ok(evaluate_manifest_probe(payload_json)),
        PROBE_KIND_WEBHOOK_SIGNATURE => {
            evaluate_webhook_signature_probe(payload_json, signature_header, test_secret)
        }
        PROBE_KIND_WIRE_FRAME => Ok(evaluate_wire_frame_probe(payload_json)),
        PROBE_KIND_FITOUT_PREVIEW => Ok(evaluate_fitout_preview_probe(payload_json)),
        _ => Err(AppError::BadRequest(format!(
            "unsupported probe_kind '{kind}'"
        ))),
    }
}

fn evaluate_manifest_probe(payload: &Value) -> ProbeOutcome {
    let mut diagnostics = Vec::new();
    let Some(obj) = payload.as_object() else {
        return ProbeOutcome {
            probe_kind: PROBE_KIND_MANIFEST,
            ok: false,
            summary: "manifest payload must be a JSON object".into(),
            diagnostics: vec!["root value is not a JSON object".into()],
        };
    };

    for field in ["id", "name", "version"] {
        match obj.get(field).and_then(Value::as_str).map(str::trim) {
            Some(s) if !s.is_empty() => {}
            _ => diagnostics.push(format!("missing or empty required string field '{field}'")),
        }
    }

    if let Some(caps) = obj.get("capabilities") {
        match caps.as_array() {
            Some(arr) => {
                if !arr
                    .iter()
                    .all(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
                {
                    diagnostics.push("capabilities must contain only non-empty strings".into());
                }
            }
            None => diagnostics.push("capabilities must be an array of strings".into()),
        }
    }

    let ok = diagnostics.is_empty();
    let summary = if ok {
        "manifest structure valid".into()
    } else {
        format!(
            "manifest validation failed ({} issue(s))",
            diagnostics.len()
        )
    };
    ProbeOutcome {
        probe_kind: PROBE_KIND_MANIFEST,
        ok,
        summary,
        diagnostics,
    }
}

fn evaluate_webhook_signature_probe(
    payload: &Value,
    signature_header: Option<&str>,
    test_secret: Option<&str>,
) -> Result<ProbeOutcome, AppError> {
    let mut diagnostics = Vec::new();
    let secret = test_secret.map(str::trim).filter(|s| !s.is_empty());
    let header = signature_header.map(str::trim).filter(|s| !s.is_empty());

    if secret.is_none() {
        diagnostics.push("missing non-empty test_secret for HMAC-SHA256 verification".into());
    }
    if header.is_none() {
        diagnostics.push("missing non-empty signature_header".into());
    }

    let (Some(secret_str), Some(header_str)) = (secret, header) else {
        return Ok(ProbeOutcome {
            probe_kind: PROBE_KIND_WEBHOOK_SIGNATURE,
            ok: false,
            summary: "webhook signature probe incomplete".into(),
            diagnostics,
        });
    };

    let expected = sign_webhook_payload(secret_str.as_bytes(), payload)?;
    let normalized = header_str
        .strip_prefix("sha256=")
        .or_else(|| header_str.strip_prefix("SHA256="))
        .unwrap_or(header_str)
        .to_ascii_lowercase();

    let matched = constant_time_eq(expected.as_bytes(), normalized.as_bytes());
    if matched {
        diagnostics.push("HMAC-SHA256 signature matched payload digest".into());
    } else {
        diagnostics.push("HMAC-SHA256 signature mismatch against payload digest".into());
    }

    Ok(ProbeOutcome {
        probe_kind: PROBE_KIND_WEBHOOK_SIGNATURE,
        ok: matched,
        summary: if matched {
            "webhook HMAC-SHA256 signature verified".into()
        } else {
            "webhook HMAC-SHA256 signature verification failed".into()
        },
        diagnostics,
    })
}

fn evaluate_wire_frame_probe(payload: &Value) -> ProbeOutcome {
    let mut diagnostics = Vec::new();
    let Some(obj) = payload.as_object() else {
        return ProbeOutcome {
            probe_kind: PROBE_KIND_WIRE_FRAME,
            ok: false,
            summary: "wire_frame payload must be a JSON object".into(),
            diagnostics: vec!["root value is not a JSON object".into()],
        };
    };

    let has_jsonrpc = obj
        .get("jsonrpc")
        .and_then(Value::as_str)
        .is_some_and(|v| v == "2.0");
    let has_frame_type = obj
        .get("frame_type")
        .and_then(Value::as_str)
        .is_some_and(|v| !v.trim().is_empty());

    if !has_jsonrpc && !has_frame_type {
        diagnostics.push("expected 'jsonrpc': \"2.0\" or non-empty 'frame_type' string".into());
    }

    let has_method = obj
        .get("method")
        .and_then(Value::as_str)
        .is_some_and(|v| !v.trim().is_empty());
    let has_event = obj
        .get("event")
        .and_then(Value::as_str)
        .is_some_and(|v| !v.trim().is_empty());
    let has_result_or_error = obj.contains_key("result") || obj.contains_key("error");

    if !has_method && !has_event && !has_result_or_error {
        diagnostics.push(
            "wire frame must specify a non-empty 'method', 'event', 'result', or 'error'".into(),
        );
    }

    let ok = diagnostics.is_empty();
    let summary = if ok {
        "wire frame structure valid".into()
    } else {
        format!(
            "wire frame validation failed ({} issue(s))",
            diagnostics.len()
        )
    };
    ProbeOutcome {
        probe_kind: PROBE_KIND_WIRE_FRAME,
        ok,
        summary,
        diagnostics,
    }
}

fn evaluate_fitout_preview_probe(payload: &Value) -> ProbeOutcome {
    let mut diagnostics = Vec::new();
    let Some(obj) = payload.as_object() else {
        return ProbeOutcome {
            probe_kind: PROBE_KIND_FITOUT_PREVIEW,
            ok: false,
            summary: "fitout_preview payload must be a JSON object".into(),
            diagnostics: vec!["root value is not a JSON object".into()],
        };
    };

    let has_id = obj
        .get("id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    let has_name = obj
        .get("name")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    if !has_id && !has_name {
        diagnostics.push("fitout preview requires a non-empty 'id' or 'name'".into());
    }

    let has_section = ["spaces", "templates", "theme", "overlay", "manifest"]
        .iter()
        .any(|k| obj.get(*k).is_some_and(|v| v.is_object() || v.is_array()));
    if !has_section {
        diagnostics.push(
            "fitout preview must include at least one object/array section \
             ('spaces', 'templates', 'theme', 'overlay', or 'manifest')"
                .into(),
        );
    }

    let ok = diagnostics.is_empty();
    let summary = if ok {
        "fitout preview structure valid".into()
    } else {
        format!(
            "fitout preview validation failed ({} issue(s))",
            diagnostics.len()
        )
    };
    ProbeOutcome {
        probe_kind: PROBE_KIND_FITOUT_PREVIEW,
        ok,
        summary,
        diagnostics,
    }
}
