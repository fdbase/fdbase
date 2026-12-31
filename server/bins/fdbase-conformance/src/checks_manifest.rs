//! Extension manifest (`fdbase-extension.json`) compliance checks.

use std::collections::HashSet;
use std::path::Path;

use fdbase_ext::manifest::{MANIFEST_SCHEMA_VERSION_V2, ManifestV2, RuntimeTier, TransportType};
use serde_json::Value;

use crate::report::{CheckOutcome, ConformanceReport, find_leaked_secrets};

/// Validates an `fdbase-extension.json` v2 manifest file on disk.
#[must_use]
pub fn run_manifest_checks(path: &Path) -> ConformanceReport {
    let target = path.display().to_string();
    let raw_text = match std::fs::read_to_string(path) {
        Ok(content) => content,
        Err(err) => {
            return ConformanceReport::new(
                "manifest",
                target,
                vec![CheckOutcome::fail(
                    "manifest.read_file",
                    format!("failed to read manifest file: {err}"),
                )],
            );
        }
    };

    run_manifest_checks_from_str(&raw_text, &target)
}

/// Validates an `fdbase-extension.json` v2 manifest from raw JSON text.
#[must_use]
pub fn run_manifest_checks_from_str(raw_text: &str, target: &str) -> ConformanceReport {
    let mut checks = Vec::new();

    let raw_value: Value = match serde_json::from_str(raw_text) {
        Ok(val) => {
            checks.push(CheckOutcome::pass(
                "manifest.json_parse",
                "valid JSON document",
            ));
            val
        }
        Err(err) => {
            checks.push(CheckOutcome::fail(
                "manifest.json_parse",
                format!("invalid JSON syntax: {err}"),
            ));
            return ConformanceReport::new("manifest", target, checks);
        }
    };

    let leaked = find_leaked_secrets(&raw_value);
    if leaked.is_empty() {
        checks.push(CheckOutcome::pass(
            "manifest.no_raw_secrets",
            "no plaintext secrets detected",
        ));
    } else {
        checks.push(CheckOutcome::fail(
            "manifest.no_raw_secrets",
            format!("detected leaked secrets at: {}", leaked.join(", ")),
        ));
    }

    let manifest: ManifestV2 = match serde_json::from_value::<ManifestV2>(raw_value) {
        Ok(m) => {
            checks.push(CheckOutcome::pass(
                "manifest.schema_parse",
                format!("parsed ManifestV2 for '{}'", m.id),
            ));
            m
        }
        Err(err) => {
            checks.push(CheckOutcome::fail(
                "manifest.schema_parse",
                format!("failed to parse ExtensionManifest (ManifestV2): {err}"),
            ));
            return ConformanceReport::new("manifest", target, checks);
        }
    };

    match manifest.validate() {
        Ok(()) => checks.push(CheckOutcome::pass(
            "manifest.invariants",
            format!(
                "validated id='{}', slug='{}', version='{}', license='{}'",
                manifest.id, manifest.slug, manifest.version, manifest.license
            ),
        )),
        Err(err) => checks.push(CheckOutcome::fail(
            "manifest.invariants",
            format!("manifest invariant violation: {err}"),
        )),
    }

    checks.push(check_wire_v2_and_entrypoints(&manifest));
    checks.push(check_permissions_and_tools(&manifest));

    ConformanceReport::new("manifest", target, checks)
}

fn check_wire_v2_and_entrypoints(manifest: &ManifestV2) -> CheckOutcome {
    if manifest.schema_version != MANIFEST_SCHEMA_VERSION_V2 {
        return CheckOutcome::fail(
            "manifest.wire_v2_entrypoints",
            format!(
                "expected Wire v2 schema_version '{MANIFEST_SCHEMA_VERSION_V2}', got '{}'",
                manifest.schema_version
            ),
        );
    }

    match manifest.runtime.tier {
        RuntimeTier::Declarative => CheckOutcome::pass(
            "manifest.wire_v2_entrypoints",
            "declarative extension declares valid Wire v2 schema",
        ),
        RuntimeTier::InProcess => {
            if matches!(
                manifest.runtime.transport,
                TransportType::Builtin | TransportType::None
            ) {
                CheckOutcome::pass(
                    "manifest.wire_v2_entrypoints",
                    "in-process extension declares valid builtin transport",
                )
            } else {
                CheckOutcome::fail(
                    "manifest.wire_v2_entrypoints",
                    format!(
                        "in_process tier should use builtin/none transport, got {:?}",
                        manifest.runtime.transport
                    ),
                )
            }
        }
        RuntimeTier::Sidecar | RuntimeTier::Container => {
            if manifest.runtime.transport == TransportType::None {
                return CheckOutcome::fail(
                    "manifest.wire_v2_entrypoints",
                    "sidecar/container runtime must declare a non-none Wire v2 transport",
                );
            }
            if let Some(health) = &manifest.runtime.healthcheck
                && !health.starts_with('/')
            {
                return CheckOutcome::fail(
                    "manifest.wire_v2_entrypoints",
                    format!("runtime.healthcheck '{health}' must start with '/'"),
                );
            }
            CheckOutcome::pass(
                "manifest.wire_v2_entrypoints",
                format!(
                    "Wire v2 {:?} runtime declares {:?} transport",
                    manifest.runtime.tier, manifest.runtime.transport
                ),
            )
        }
    }
}

fn check_permissions_and_tools(manifest: &ManifestV2) -> CheckOutcome {
    for scope in &manifest.permissions.scopes {
        let trimmed = scope.trim();
        if trimmed.is_empty() || trimmed == "*" {
            return CheckOutcome::fail(
                "manifest.permissions_and_tools",
                format!("invalid permission scope '{scope}': blank or wildcard '*' is forbidden"),
            );
        }
    }

    let mut seen_tools = HashSet::with_capacity(manifest.tools.len());
    for tool in &manifest.tools {
        let name = tool.name.trim();
        if name.is_empty() {
            return CheckOutcome::fail(
                "manifest.permissions_and_tools",
                "tool descriptor name must not be empty",
            );
        }
        if !seen_tools.insert(name) {
            return CheckOutcome::fail(
                "manifest.permissions_and_tools",
                format!("duplicate tool name '{name}'"),
            );
        }
    }

    CheckOutcome::pass(
        "manifest.permissions_and_tools",
        format!(
            "{} scope(s), {} egress domain(s), {} tool(s) verified",
            manifest.permissions.scopes.len(),
            manifest.permissions.egress_domains.len(),
            manifest.tools.len()
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID_MANIFEST_JSON: &str = r#"{
        "schema_version": "fdbase.ext/v2",
        "id": "com.fdbase.feishu-sync",
        "slug": "feishu-sync",
        "version": "1.2.0",
        "name": { "en": "Feishu Sync", "zh-CN": "飞书同步" },
        "license": "Apache-2.0",
        "runtime": {
            "tier": "sidecar",
            "transport": "reverse_ws",
            "healthcheck": "/healthz",
            "rpc_timeout_sec": 30
        },
        "permissions": {
            "required_role": "admin",
            "scopes": ["kb.read", "channel.write"],
            "egress_domains": ["open.feishu.cn"]
        },
        "vault_secrets": [
            { "key": "FEISHU_APP_SECRET", "label": "App Secret", "required": true }
        ],
        "capabilities": ["channel", "tools"]
    }"#;

    #[test]
    fn valid_manifest_passes_all_checks() {
        let report = run_manifest_checks_from_str(VALID_MANIFEST_JSON, "valid-fixture");
        assert!(report.passed, "expected pass, got: {report:?}");
        assert_eq!(report.failed_count, 0);
    }

    #[test]
    fn manifest_with_raw_secret_or_ssrf_fails() {
        let leaked_json = r#"{
            "schema_version": "fdbase.ext/v2",
            "id": "com.fdbase.bad-secret",
            "slug": "bad-secret",
            "version": "1.0.0",
            "name": { "en": "Bad" },
            "license": "MIT",
            "runtime": { "tier": "sidecar", "transport": "reverse_ws" },
            "permissions": {
                "scopes": ["*"],
                "egress_domains": ["169.254.169.254"]
            },
            "vault_secrets": [
                { "key": "API_KEY", "label": "sk-live-supersecret999", "required": true }
            ]
        }"#;
        let report = run_manifest_checks_from_str(leaked_json, "bad-fixture");
        assert!(!report.passed);
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "manifest.no_raw_secrets" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "manifest.invariants" && !c.ok)
        );
        assert!(
            report
                .checks
                .iter()
                .any(|c| c.id == "manifest.permissions_and_tools" && !c.ok)
        );
    }
}
