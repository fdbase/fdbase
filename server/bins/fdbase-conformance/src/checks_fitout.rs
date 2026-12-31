//! Declarative Fitout manifest & RFC 7396 L5 preservation compliance checks.

use std::collections::BTreeMap;
use std::path::Path;

use fdbase_proto::FitoutManifestSpec;
use serde_json::{Map, Value, json};

use crate::report::{CheckOutcome, ConformanceReport, find_leaked_secrets};

const FORBIDDEN_CSS_PATTERNS: &[&str] =
    &["url(", "expression(", "@import", "javascript:", "<script"];

/// Validates a `fitout.json` manifest file on disk.
#[must_use]
pub fn run_fitout_checks(path: &Path) -> ConformanceReport {
    let target = path.display().to_string();
    let raw_text = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) => {
            return ConformanceReport::new(
                "fitout",
                target,
                vec![CheckOutcome::fail(
                    "fitout.read_file",
                    format!("failed to read fitout file: {err}"),
                )],
            );
        }
    };

    run_fitout_checks_from_str(&raw_text, &target)
}

/// Validates a `fitout.json` manifest from raw JSON text.
#[must_use]
pub fn run_fitout_checks_from_str(raw_text: &str, target: &str) -> ConformanceReport {
    let mut checks = Vec::new();

    let raw_value: Value = match serde_json::from_str(raw_text) {
        Ok(val) => {
            checks.push(CheckOutcome::pass(
                "fitout.json_parse",
                "valid JSON document",
            ));
            val
        }
        Err(err) => {
            checks.push(CheckOutcome::fail(
                "fitout.json_parse",
                format!("invalid JSON syntax: {err}"),
            ));
            return ConformanceReport::new("fitout", target, checks);
        }
    };

    let leaked = find_leaked_secrets(&raw_value);
    if leaked.is_empty() {
        checks.push(CheckOutcome::pass(
            "fitout.no_raw_secrets",
            "no plaintext secrets detected",
        ));
    } else {
        checks.push(CheckOutcome::fail(
            "fitout.no_raw_secrets",
            format!("detected leaked secrets at: {}", leaked.join(", ")),
        ));
    }

    let spec: FitoutManifestSpec = match serde_json::from_value::<FitoutManifestSpec>(raw_value) {
        Ok(s) => {
            checks.push(CheckOutcome::pass(
                "fitout.schema_parse",
                format!("parsed FitoutManifestSpec '{}'", s.pack_id),
            ));
            s
        }
        Err(err) => {
            checks.push(CheckOutcome::fail(
                "fitout.schema_parse",
                format!("failed to parse FitoutManifestSpec: {err}"),
            ));
            return ConformanceReport::new("fitout", target, checks);
        }
    };

    checks.push(check_metadata(&spec));
    checks.push(check_theme_tokens(&spec.theme_tokens));
    checks.push(check_requires_plugins(&spec.requires_plugins));
    checks.push(check_rfc7396_l5_preservation(&spec.config_json));

    ConformanceReport::new("fitout", target, checks)
}

fn check_metadata(spec: &FitoutManifestSpec) -> CheckOutcome {
    if !is_valid_pack_id(&spec.pack_id) {
        return CheckOutcome::fail(
            "fitout.metadata",
            format!(
                "invalid pack_id '{}': must be 2..=64 lowercase alphanumeric/._- chars",
                spec.pack_id
            ),
        );
    }
    if spec.name.trim().is_empty() {
        return CheckOutcome::fail("fitout.metadata", "fitout name must not be empty");
    }
    if spec.version.trim().is_empty() {
        return CheckOutcome::fail("fitout.metadata", "fitout version must not be empty");
    }
    CheckOutcome::pass(
        "fitout.metadata",
        format!(
            "pack_id='{}', name='{}', version='{}', asset_kind={}",
            spec.pack_id, spec.name, spec.version, spec.asset_kind
        ),
    )
}

fn check_theme_tokens(tokens: &BTreeMap<String, String>) -> CheckOutcome {
    let mut violations = Vec::new();
    for (key, value) in tokens {
        let trimmed_key = key.trim();
        if trimmed_key.is_empty() {
            violations.push("blank token key".to_string());
            continue;
        }
        let lower = value.to_ascii_lowercase();
        for forbidden in FORBIDDEN_CSS_PATTERNS {
            if lower.contains(forbidden) {
                violations.push(format!(
                    "token '{key}' contains forbidden CSS pattern '{forbidden}'"
                ));
            }
        }
        if lower.contains("oklch(") && !value.contains(')') {
            violations.push(format!("token '{key}' has malformed oklch() expression"));
        }
    }

    if violations.is_empty() {
        CheckOutcome::pass(
            "fitout.theme_tokens",
            format!(
                "{} theme token(s) passed CSS/OKLCH safety check",
                tokens.len()
            ),
        )
    } else {
        CheckOutcome::fail("fitout.theme_tokens", violations.join("; "))
    }
}

fn check_requires_plugins(plugins: &[String]) -> CheckOutcome {
    let mut invalid = Vec::new();
    for plugin_id in plugins {
        if !is_valid_plugin_ref(plugin_id) {
            invalid.push(plugin_id.clone());
        }
    }
    if invalid.is_empty() {
        CheckOutcome::pass(
            "fitout.requires_plugins",
            format!("{} required plugin reference(s) valid", plugins.len()),
        )
    } else {
        CheckOutcome::fail(
            "fitout.requires_plugins",
            format!("invalid requires_plugins entries: {}", invalid.join(", ")),
        )
    }
}

/// Applies an RFC 7396 JSON Merge Patch in place.
pub fn apply_rfc7396_merge_patch(target: &mut Value, patch: &Value) {
    let Value::Object(patch_map) = patch else {
        *target = patch.clone();
        return;
    };

    if !target.is_object() {
        *target = Value::Object(Map::new());
    }

    if let Value::Object(target_map) = target {
        for (key, patch_val) in patch_map {
            if patch_val.is_null() {
                target_map.remove(key);
            } else if let Some(existing) = target_map.get_mut(key) {
                apply_rfc7396_merge_patch(existing, patch_val);
            } else {
                let mut fresh = Value::Object(Map::new());
                apply_rfc7396_merge_patch(&mut fresh, patch_val);
                target_map.insert(key.clone(), fresh);
            }
        }
    }
}

fn check_rfc7396_l5_preservation(base_config: &Value) -> CheckOutcome {
    let mut effective = if base_config.is_object() {
        base_config.clone()
    } else {
        Value::Object(Map::new())
    };

    // Simulate L4 vendor upgrade v1.0 -> v1.1 attempting to add a new feature AND overwrite a tenant key.
    let l4_v1_1_patch = json!({
        "_conformance_v1_1_vendor_flag": true,
        "_conformance_l5_custom": {
            "brand_name": "Vendor Default v1.1",
            "vendor_only_field": "added-in-v1.1"
        }
    });

    // Simulate L5 tenant overlay preserved on top of the upgraded vendor layer.
    let l5_tenant_patch = json!({
        "_conformance_l5_custom": {
            "brand_name": "Tenant Custom Brand"
        }
    });

    apply_rfc7396_merge_patch(&mut effective, &l4_v1_1_patch);
    apply_rfc7396_merge_patch(&mut effective, &l5_tenant_patch);

    let vendor_flag_ok = effective
        .get("_conformance_v1_1_vendor_flag")
        .and_then(Value::as_bool)
        == Some(true);
    let vendor_nested_ok = effective
        .get("_conformance_l5_custom")
        .and_then(|v| v.get("vendor_only_field"))
        .and_then(Value::as_str)
        == Some("added-in-v1.1");
    let tenant_preserved_ok = effective
        .get("_conformance_l5_custom")
        .and_then(|v| v.get("brand_name"))
        .and_then(Value::as_str)
        == Some("Tenant Custom Brand");

    if vendor_flag_ok && vendor_nested_ok && tenant_preserved_ok {
        CheckOutcome::pass(
            "fitout.rfc7396_l5_preservation",
            "in-memory RFC 7396 v1.0 -> v1.1 merge applied L4 additions while preserving L5 tenant keys",
        )
    } else {
        CheckOutcome::fail(
            "fitout.rfc7396_l5_preservation",
            "RFC 7396 v1.0 -> v1.1 sanity check failed to preserve L5 tenant overlay",
        )
    }
}

fn is_valid_pack_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if !(2..=64).contains(&bytes.len()) {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_plugin_ref(plugin_id: &str) -> bool {
    let bytes = plugin_id.as_bytes();
    if !(2..=128).contains(&bytes.len()) {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_FITOUT_JSON: &str = r#"{
        "pack_id": "fitout-foreign-trade",
        "name": "Foreign Trade Fitout",
        "version": "1.0.0",
        "asset_kind": "fitout",
        "requires_plugins": ["core.chat", "core.tables", "com.fdbase.feishu"],
        "theme_tokens": {
            "--accent": "oklch(0.62 0.14 250)",
            "--surface": "oklch(0.98 0.005 240)"
        },
        "config_json": {
            "locale": "zh-CN",
            "workflows": { "auto_approve": false }
        }
    }"#;

    #[test]
    fn valid_fitout_passes_all_checks() {
        let report = run_fitout_checks_from_str(VALID_FITOUT_JSON, "valid-fitout");
        assert!(report.passed, "expected pass, got: {report:?}");
        assert_eq!(report.failed_count, 0);
    }

    #[test]
    fn fitout_with_css_injection_and_secret_fails() {
        let bad_fitout = r#"{
            "pack_id": "bad-fitout",
            "name": "Unsafe Pack",
            "version": "1.0.0",
            "asset_kind": "theme",
            "requires_plugins": ["INVALID SPACE"],
            "theme_tokens": {
                "--bg": "url(javascript:alert(1))"
            },
            "config_json": {
                "api_token": "ghp_1234567890abcdef"
            }
        }"#;
        let report = run_fitout_checks_from_str(bad_fitout, "bad-fitout");
        assert!(!report.passed);
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "fitout.no_raw_secrets" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "fitout.theme_tokens" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "fitout.requires_plugins" && !c.ok)
        );
    }
}
