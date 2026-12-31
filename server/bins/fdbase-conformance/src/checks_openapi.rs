//! OpenAPI 3.1 contract compliance checks (`fdbase-conformance openapi`).

use std::path::Path;

use serde_json::Value;

use crate::report::{CheckOutcome, ConformanceReport};

const MIN_OPENAPI_PATHS: usize = 50;

/// Validates an OpenAPI 3.1.x JSON specification file on disk.
#[must_use]
pub fn run_openapi_checks(path: &Path) -> ConformanceReport {
    let target = path.display().to_string();
    let raw_text = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) => {
            return ConformanceReport::new(
                "openapi",
                target,
                vec![CheckOutcome::fail(
                    "openapi.read_file",
                    format!("failed to read OpenAPI file: {err}"),
                )],
            );
        }
    };

    run_openapi_checks_from_str(&raw_text, &target)
}

/// Validates an OpenAPI 3.1.x JSON specification from raw text.
#[must_use]
pub fn run_openapi_checks_from_str(raw_text: &str, target: &str) -> ConformanceReport {
    let mut checks = Vec::new();

    let doc: Value = match serde_json::from_str(raw_text) {
        Ok(v) => {
            checks.push(CheckOutcome::pass(
                "openapi.json_parse",
                "valid JSON document",
            ));
            v
        }
        Err(err) => {
            checks.push(CheckOutcome::fail(
                "openapi.json_parse",
                format!("invalid JSON syntax: {err}"),
            ));
            return ConformanceReport::new("openapi", target, checks);
        }
    };

    let version_str = doc.get("openapi").and_then(Value::as_str).unwrap_or("");
    if version_str.starts_with("3.1") {
        checks.push(CheckOutcome::pass(
            "openapi.version",
            format!("openapi version '{version_str}'"),
        ));
    } else {
        checks.push(CheckOutcome::fail(
            "openapi.version",
            format!("expected openapi version starting with '3.1', got '{version_str}'"),
        ));
    }

    let title = doc
        .get("info")
        .and_then(|i| i.get("title"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let info_version = doc
        .get("info")
        .and_then(|i| i.get("version"))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if !title.is_empty() && !info_version.is_empty() {
        checks.push(CheckOutcome::pass(
            "openapi.info",
            format!("info.title='{title}', info.version='{info_version}'"),
        ));
    } else {
        checks.push(CheckOutcome::fail(
            "openapi.info",
            "info.title and info.version must both be non-empty strings",
        ));
    }

    let path_count = doc
        .get("paths")
        .and_then(Value::as_object)
        .map_or(0, serde_json::Map::len);
    if path_count >= MIN_OPENAPI_PATHS {
        checks.push(CheckOutcome::pass(
            "openapi.paths",
            format!("{path_count} paths declared (>= {MIN_OPENAPI_PATHS})"),
        ));
    } else {
        checks.push(CheckOutcome::fail(
            "openapi.paths",
            format!("expected at least {MIN_OPENAPI_PATHS} paths, found {path_count}"),
        ));
    }

    let schema_count = doc
        .get("components")
        .and_then(|c| c.get("schemas"))
        .and_then(Value::as_object)
        .map_or(0, serde_json::Map::len);
    if schema_count > 0 {
        checks.push(CheckOutcome::pass(
            "openapi.components_schemas",
            format!("{schema_count} component schemas declared"),
        ));
    } else {
        checks.push(CheckOutcome::fail(
            "openapi.components_schemas",
            "components.schemas must be a non-empty object",
        ));
    }

    let has_bearer = doc
        .get("components")
        .and_then(|c| c.get("securitySchemes"))
        .and_then(|s| s.get("bearer_auth"))
        .is_some_and(Value::is_object);
    if has_bearer {
        checks.push(CheckOutcome::pass(
            "openapi.bearer_auth",
            "components.securitySchemes.bearer_auth present",
        ));
    } else {
        checks.push(CheckOutcome::fail(
            "openapi.bearer_auth",
            "missing components.securitySchemes.bearer_auth",
        ));
    }

    let mut total_refs = 0usize;
    let mut dangling = Vec::new();
    collect_and_verify_refs(&doc, &doc, "$", &mut total_refs, &mut dangling);
    if dangling.is_empty() {
        checks.push(CheckOutcome::pass(
            "openapi.refs_resolved",
            format!("all {total_refs} $ref pointers resolve cleanly"),
        ));
    } else {
        let preview: Vec<String> = dangling.iter().take(10).cloned().collect();
        checks.push(CheckOutcome::fail(
            "openapi.refs_resolved",
            format!(
                "{} dangling $ref(s) found: {}",
                dangling.len(),
                preview.join(", ")
            ),
        ));
    }

    ConformanceReport::new("openapi", target, checks)
}

fn collect_and_verify_refs(
    root: &Value,
    node: &Value,
    path: &str,
    total_refs: &mut usize,
    dangling: &mut Vec<String>,
) {
    match node {
        Value::Object(map) => {
            if let Some(Value::String(ref_str)) = map.get("$ref") {
                *total_refs += 1;
                if let Some(pointer) = ref_str.strip_prefix('#') {
                    if resolve_json_pointer(root, pointer).is_none() {
                        dangling.push(format!("{path} -> {ref_str}"));
                    }
                } else {
                    dangling.push(format!("{path} -> {ref_str} (non-local $ref)"));
                }
            }
            for (k, v) in map {
                if k != "$ref" {
                    collect_and_verify_refs(root, v, &format!("{path}.{k}"), total_refs, dangling);
                }
            }
        }
        Value::Array(items) => {
            for (idx, item) in items.iter().enumerate() {
                collect_and_verify_refs(
                    root,
                    item,
                    &format!("{path}[{idx}]"),
                    total_refs,
                    dangling,
                );
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {}
    }
}

fn resolve_json_pointer<'a>(root: &'a Value, pointer: &str) -> Option<&'a Value> {
    if pointer.is_empty() {
        return Some(root);
    }
    let rest = pointer.strip_prefix('/')?;
    let mut current = root;
    for raw_seg in rest.split('/') {
        let seg = raw_seg.replace("~1", "/").replace("~0", "~");
        match current {
            Value::Object(map) => {
                current = map.get(&seg)?;
            }
            Value::Array(items) => {
                let idx = seg.parse::<usize>().ok()?;
                current = items.get(idx)?;
            }
            _ => return None,
        }
    }
    Some(current)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn real_repo_openapi_json_passes_all_checks() {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../docs/openapi.json");
        let report = run_openapi_checks(&path);
        assert!(
            report.passed,
            "expected real docs/openapi.json to pass: {report:?}"
        );
        assert_eq!(report.failed_count, 0);
    }

    #[test]
    fn dangling_ref_and_missing_bearer_fail() {
        let broken = r##"{
            "openapi": "3.0.0",
            "info": { "title": "", "version": "" },
            "paths": {
                "/healthz": {
                    "get": {
                        "responses": {
                            "200": {
                                "content": {
                                    "application/json": {
                                        "schema": { "$ref": "#/components/schemas/DoesNotExist" }
                                    }
                                }
                            }
                        }
                    }
                }
            },
            "components": {
                "schemas": {}
            }
        }"##;
        let report = run_openapi_checks_from_str(broken, "broken-openapi");
        assert!(!report.passed);
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "openapi.version" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "openapi.info" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "openapi.paths" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "openapi.bearer_auth" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "openapi.refs_resolved" && !c.ok)
        );
    }
}
