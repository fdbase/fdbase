//! Strict RFC 7396 JSON Merge Patch engine, L4 vendor vs L5 tenant overlay composition,
//! OKLCH theme token CSS-injection validation, and plaintext secret scanning for declarative
//! fitout packs.

use std::collections::{BTreeMap, BTreeSet};

use fdbase_proto::AppError;
use serde_json::{Map, Value};

/// Maximum nesting depth traversed during recursive RFC 7396 merges, key-path audits,
/// and secret scans to guard against stack exhaustion on adversarially nested payloads.
pub const MAX_OVERLAY_DEPTH: usize = 32;

const MAX_THEME_TOKEN_KEY_LEN: usize = 128;
const MAX_THEME_TOKEN_VALUE_LEN: usize = 256;

const SECRET_PATTERNS: &[(&str, &str)] = &[
    ("sk-", "api_secret_key"),
    ("ghp_", "github_pat"),
    ("glpat-", "gitlab_pat"),
    ("-----BEGIN ", "pem_private_key"),
    ("xoxb-", "slack_bot_token"),
];

const CSS_INJECTION_PATTERNS: &[&str] = &[
    "url(",
    "expression(",
    "@import",
    "@charset",
    ";",
    "{",
    "}",
    "javascript:",
    "vbscript:",
    "data:",
    "/*",
    "*/",
    "</",
    "<script",
];

/// Applies a strict **RFC 7396 JSON Merge Patch** (`patch`) onto `target` without mutating
/// either input.
///
/// - When `patch` is not a JSON object (scalar, array, or null), it replaces `target` cleanly.
/// - When `patch` is a JSON object, keys mapped to `Value::Null` are deleted from the result,
///   nested objects are merged recursively (stripping nested `null` keys even when creating new
///   sub-objects), and all other values replace the target key cleanly.
#[must_use]
pub fn rfc7396_merge(target: &Value, patch: &Value) -> Value {
    rfc7396_merge_depth(target, patch, 0)
}

fn rfc7396_merge_depth(target: &Value, patch: &Value, depth: usize) -> Value {
    if depth >= MAX_OVERLAY_DEPTH {
        return match patch {
            Value::Object(_) => Value::Object(Map::new()),
            other => other.clone(),
        };
    }

    let Some(patch_map) = patch.as_object() else {
        return patch.clone();
    };

    let mut result = match target.as_object() {
        Some(target_map) => target_map.clone(),
        None => Map::with_capacity(patch_map.len()),
    };

    for (key, patch_val) in patch_map {
        if patch_val.is_null() {
            result.remove(key);
        } else if patch_val.is_object() {
            let empty_obj = Value::Object(Map::new());
            let base_child = result
                .get(key)
                .filter(|v| v.is_object())
                .unwrap_or(&empty_obj);
            let merged_child = rfc7396_merge_depth(base_child, patch_val, depth + 1);
            result.insert(key.clone(), merged_child);
        } else {
            result.insert(key.clone(), patch_val.clone());
        }
    }

    Value::Object(result)
}

/// Computes the deterministic effective fitout configuration by layering:
/// `base` -> `l4_vendor` -> `l5_tenant` via RFC 7396 JSON Merge Patch.
///
/// Vendor upgrades (`l4_vendor`) are applied first, and tenant customizations (`l5_tenant`)
/// are always layered on top so tenant L5 overrides are preserved across vendor upgrades.
#[must_use]
pub fn compute_effective_fitout(base: &Value, l4_vendor: &Value, l5_tenant: &Value) -> Value {
    let with_vendor = rfc7396_merge(base, l4_vendor);
    rfc7396_merge(&with_vendor, l5_tenant)
}

/// Collects sorted dotted leaf key paths (e.g., `"prompts.system"`, `"tables.orders.fields.margin"`)
/// from a JSON value so callers can audit exact vendor-applied and tenant-preserved keys.
#[must_use]
pub fn collect_leaf_key_paths(value: &Value) -> Vec<String> {
    let mut paths = BTreeSet::new();
    collect_leaf_key_paths_inner(value, "", 0, &mut paths);
    paths.into_iter().collect()
}

fn collect_leaf_key_paths_inner(
    value: &Value,
    prefix: &str,
    depth: usize,
    out: &mut BTreeSet<String>,
) {
    if depth >= MAX_OVERLAY_DEPTH {
        if !prefix.is_empty() {
            out.insert(prefix.to_string());
        }
        return;
    }

    match value {
        Value::Object(map) => {
            if map.is_empty() {
                if !prefix.is_empty() {
                    out.insert(prefix.to_string());
                }
                return;
            }
            for (k, v) in map {
                let next_prefix = if prefix.is_empty() {
                    k.clone()
                } else {
                    format!("{prefix}.{k}")
                };
                collect_leaf_key_paths_inner(v, &next_prefix, depth + 1, out);
            }
        }
        _ => {
            if !prefix.is_empty() {
                out.insert(prefix.to_string());
            }
        }
    }
}

/// Validates declarative OKLCH / CSS custom-property theme tokens and strictly rejects CSS
/// injection vectors (`url(`, `expression(`, `@import`, `;`, `{`, `}`, `javascript:`, etc.).
pub fn validate_oklch_theme_tokens(tokens: &BTreeMap<String, String>) -> Result<(), AppError> {
    for (raw_key, raw_value) in tokens {
        if !is_valid_theme_token_key(raw_key) {
            return Err(AppError::BadRequest(format!(
                "invalid theme token key '{raw_key}': expected '--[a-z0-9-]+' or '[a-z0-9-]+'"
            )));
        }

        let trimmed = raw_value.trim();
        if trimmed.is_empty() || trimmed.len() > MAX_THEME_TOKEN_VALUE_LEN {
            return Err(AppError::BadRequest(format!(
                "theme token '{raw_key}' value must be 1..={MAX_THEME_TOKEN_VALUE_LEN} characters"
            )));
        }

        if trimmed.chars().any(|ch| ch.is_control()) {
            return Err(AppError::BadRequest(format!(
                "theme token '{raw_key}' value contains forbidden control characters"
            )));
        }

        let lowered = trimmed.to_ascii_lowercase();
        for forbidden in CSS_INJECTION_PATTERNS {
            if lowered.contains(forbidden) {
                return Err(AppError::BadRequest(format!(
                    "theme token '{raw_key}' rejected: contains forbidden CSS pattern '{forbidden}'"
                )));
            }
        }

        if !is_safe_css_token_value(&lowered) {
            return Err(AppError::BadRequest(format!(
                "theme token '{raw_key}' has unsupported CSS value '{trimmed}': expected oklch(...), var(--...), hex color, CSS length/number, or color keyword"
            )));
        }
    }
    Ok(())
}

fn is_valid_theme_token_key(key: &str) -> bool {
    if key.is_empty() || key.len() > MAX_THEME_TOKEN_KEY_LEN {
        return false;
    }
    let body = key.strip_prefix("--").unwrap_or(key);
    if body.is_empty() || body.starts_with('-') || body.ends_with('-') {
        return false;
    }
    let has_alnum = body
        .bytes()
        .any(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    has_alnum
        && body
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_safe_css_token_value(lowered: &str) -> bool {
    if let Some(inner) = lowered
        .strip_prefix("oklch(")
        .and_then(|s| s.strip_suffix(')'))
    {
        return !inner.trim().is_empty()
            && !inner.contains('(')
            && !inner.contains(')')
            && inner.bytes().all(|b| {
                b.is_ascii_alphanumeric()
                    || matches!(b, b'.' | b'%' | b'/' | b'-' | b'+' | b' ' | b'\t')
            });
    }

    if let Some(inner) = lowered
        .strip_prefix("var(")
        .and_then(|s| s.strip_suffix(')'))
    {
        let mut parts = inner.splitn(2, ',');
        let var_name = parts.next().map(str::trim).unwrap_or("");
        if !var_name.starts_with("--") || !is_valid_theme_token_key(var_name) {
            return false;
        }
        return match parts.next() {
            None => true,
            Some(fallback) => {
                let fb = fallback.trim();
                !fb.is_empty() && !fb.contains("var(") && is_safe_css_token_value(fb)
            }
        };
    }

    if let Some(hex) = lowered.strip_prefix('#') {
        return matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }

    if is_css_number_or_length(lowered) {
        return true;
    }

    // Plain ASCII CSS color/keyword identifiers (e.g. `transparent`, `currentcolor`, `white`).
    !lowered.is_empty() && lowered.bytes().all(|b| b.is_ascii_lowercase())
}

fn is_css_number_or_length(s: &str) -> bool {
    let rest = s.strip_prefix(['-', '+']).unwrap_or(s);
    if rest.is_empty() {
        return false;
    }
    let mut idx = 0;
    let bytes = rest.as_bytes();
    let mut saw_digit = false;
    let mut saw_dot = false;
    while idx < bytes.len() {
        let b = bytes[idx];
        if b.is_ascii_digit() {
            saw_digit = true;
            idx += 1;
        } else if b == b'.' && !saw_dot {
            saw_dot = true;
            idx += 1;
        } else {
            break;
        }
    }
    if !saw_digit {
        return false;
    }
    let unit = &rest[idx..];
    matches!(
        unit,
        "" | "%"
            | "px"
            | "rem"
            | "em"
            | "vh"
            | "vw"
            | "ch"
            | "ex"
            | "vmin"
            | "vmax"
            | "deg"
            | "ms"
            | "s"
    )
}

/// Recursively scans a declarative fitout JSON payload for leaked plaintext secret patterns
/// (`sk-`, `ghp_`, `glpat-`, `-----BEGIN `, `xoxb-`) and returns sorted path-scoped findings
/// without echoing the raw secret material.
#[must_use]
pub fn scan_fitout_for_plaintext_secrets(value: &Value) -> Vec<String> {
    let mut findings = BTreeSet::new();
    scan_secrets_inner(value, "$", 0, &mut findings);
    findings.into_iter().collect()
}

fn scan_secrets_inner(value: &Value, path: &str, depth: usize, out: &mut BTreeSet<String>) {
    if depth >= MAX_OVERLAY_DEPTH {
        return;
    }

    match value {
        Value::String(text) => {
            for &(pattern, label) in SECRET_PATTERNS {
                if text.contains(pattern) {
                    out.insert(format!(
                        "{path}: detected potential plaintext secret ({label}, prefix '{pattern}')"
                    ));
                }
            }
        }
        Value::Array(items) => {
            for (idx, item) in items.iter().enumerate() {
                let child_path = format!("{path}[{idx}]");
                scan_secrets_inner(item, &child_path, depth + 1, out);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                let child_path = if path == "$" {
                    k.clone()
                } else {
                    format!("{path}.{k}")
                };
                for &(pattern, label) in SECRET_PATTERNS {
                    if k.contains(pattern) {
                        out.insert(format!(
                            "{child_path}: detected potential plaintext secret in key ({label}, prefix '{pattern}')"
                        ));
                    }
                }
                scan_secrets_inner(v, &child_path, depth + 1, out);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn rfc7396_merge_handles_recursive_objects_null_deletes_and_array_replacement() {
        let target = json!({
            "title": "Goodbye!",
            "author": {
                "givenName": "John",
                "familyName": "Doe"
            },
            "tags": ["example", "sample"],
            "content": "This will be unchanged"
        });
        let patch = json!({
            "title": "Hello!",
            "phoneNumber": "+01-123-456-7890",
            "author": {
                "familyName": null
            },
            "tags": ["example"]
        });

        let merged = rfc7396_merge(&target, &patch);
        assert_eq!(
            merged,
            json!({
                "title": "Hello!",
                "phoneNumber": "+01-123-456-7890",
                "author": {
                    "givenName": "John"
                },
                "tags": ["example"],
                "content": "This will be unchanged"
            })
        );

        // Non-object patch replaces target completely.
        assert_eq!(
            rfc7396_merge(&target, &json!(["replaced"])),
            json!(["replaced"])
        );
        assert_eq!(rfc7396_merge(&target, &json!("scalar")), json!("scalar"));

        // Newly introduced nested object must also strip null keys per RFC 7396.
        let nested_new = rfc7396_merge(&json!({}), &json!({"a": {"keep": 1, "drop": null}}));
        assert_eq!(nested_new, json!({"a": {"keep": 1}}));
    }

    #[test]
    fn l4_vendor_upgrade_preserves_all_l5_tenant_customizations() {
        let base = json!({
            "prompts": {
                "sales_coach": "Base v1.0 sales coach",
                "support_bot": "Base support bot"
            },
            "tables": {
                "deals": {
                    "stage_field": "stage"
                }
            }
        });
        let l5_tenant = json!({
            "prompts": {
                "sales_coach": "Tenant L5 custom coach"
            },
            "tables": {
                "deals": {
                    "custom_field": "region_tier"
                }
            }
        });
        let l4_vendor_v1_1 = json!({
            "prompts": {
                "sales_coach": "Vendor v1.1 upgraded coach",
                "forecast_bot": "Vendor v1.1 forecast bot"
            },
            "tables": {
                "shipments": {
                    "tracking_field": "tracking_no"
                }
            }
        });

        let effective = compute_effective_fitout(&base, &l4_vendor_v1_1, &l5_tenant);

        // Vendor v1.1 additions are present.
        assert_eq!(
            effective["tables"]["shipments"]["tracking_field"],
            json!("tracking_no")
        );
        assert_eq!(
            effective["prompts"]["forecast_bot"],
            json!("Vendor v1.1 forecast bot")
        );
        // Tenant L5 customizations win over vendor v1.1 updates.
        assert_eq!(
            effective["prompts"]["sales_coach"],
            json!("Tenant L5 custom coach")
        );
        assert_eq!(
            effective["tables"]["deals"]["custom_field"],
            json!("region_tier")
        );
        // Untouched base values remain.
        assert_eq!(
            effective["prompts"]["support_bot"],
            json!("Base support bot")
        );

        let l5_keys = collect_leaf_key_paths(&l5_tenant);
        assert_eq!(
            l5_keys,
            vec![
                "prompts.sales_coach".to_string(),
                "tables.deals.custom_field".to_string()
            ]
        );
    }

    #[test]
    fn validates_oklch_theme_tokens_and_rejects_css_injection() {
        let mut valid = BTreeMap::new();
        valid.insert(
            "--brand-primary".to_string(),
            "oklch(0.62 0.19 255)".to_string(),
        );
        valid.insert(
            "--surface-bg".to_string(),
            "oklch(98% 0.01 240 / 95%)".to_string(),
        );
        valid.insert("radius-md".to_string(), "0.75rem".to_string());
        valid.insert(
            "--accent-alias".to_string(),
            "var(--brand-primary)".to_string(),
        );
        valid.insert("--border-width".to_string(), "1px".to_string());
        valid.insert("--overlay-bg".to_string(), "transparent".to_string());
        valid.insert("--fallback-hex".to_string(), "#1e293b".to_string());
        assert!(validate_oklch_theme_tokens(&valid).is_ok());

        let injections = [
            ("--bg", "url(https://evil.test/steal.png)"),
            ("--bg", "expression(alert(1))"),
            ("--bg", "@import url(evil.css)"),
            ("--bg", "oklch(0.5 0.1 200); color: red"),
            ("--bg", "oklch(0.5 0.1 200) { body { display: none } }"),
            ("--bg", "javascript:alert(1)"),
            ("--bg", "oklch(0.5 0.1 200)\ncolor: red"),
            ("INVALID_UPPER", "oklch(0.5 0.1 200)"),
            ("--", "oklch(0.5 0.1 200)"),
        ];

        for (k, v) in injections {
            let mut bad = BTreeMap::new();
            bad.insert(k.to_string(), v.to_string());
            assert!(
                validate_oklch_theme_tokens(&bad).is_err(),
                "expected rejection for token {k}: {v}"
            );
        }
    }

    #[test]
    fn scans_fitout_payloads_for_plaintext_secrets() {
        let clean = json!({
            "prompts": { "system": "Use vault secret ref {{vault:openai_key}}" },
            "tables": { "orders": { "currency": "USD" } }
        });
        assert!(scan_fitout_for_plaintext_secrets(&clean).is_empty());

        let leaked = json!({
            "providers": {
                "openai": concat!("sk-proj-", "1234567890abcdef"),
                "github": concat!("ghp_", "0123456789abcdef0123456789"),
                "gitlab": concat!("glpat-", "secret-token-xyz"),
                "slack": [concat!("xoxb-", "1234-5678-secret")],
                "ssh_key": concat!("-----BEGIN ", "OPENSSH PRIVATE KEY-----\nabc")
            }
        });
        let findings = scan_fitout_for_plaintext_secrets(&leaked);
        assert_eq!(
            findings.len(),
            5,
            "expected 5 secret findings: {findings:?}"
        );
        assert!(findings.iter().any(|f| f.contains("providers.openai")));
        assert!(findings.iter().any(|f| f.contains("providers.github")));
        assert!(findings.iter().any(|f| f.contains("providers.gitlab")));
        assert!(findings.iter().any(|f| f.contains("providers.slack[0]")));
        assert!(findings.iter().any(|f| f.contains("providers.ssh_key")));
    }
}
