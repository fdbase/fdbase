//! Shared conformance report types, human/JSON formatters, and secret scanner.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Outcome of a single compliance check inside a conformance suite.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckOutcome {
    pub id: String,
    pub ok: bool,
    pub detail: String,
}

impl CheckOutcome {
    /// Constructs a passing check outcome.
    #[must_use]
    pub fn pass(id: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            ok: true,
            detail: detail.into(),
        }
    }

    /// Constructs a failing check outcome.
    #[must_use]
    pub fn fail(id: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            ok: false,
            detail: detail.into(),
        }
    }
}

/// Aggregated conformance report produced by each CLI subcommand.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConformanceReport {
    pub suite: String,
    pub target: String,
    pub passed: bool,
    pub passed_count: usize,
    pub failed_count: usize,
    pub checks: Vec<CheckOutcome>,
}

impl ConformanceReport {
    /// Builds a report from an ordered list of check outcomes.
    #[must_use]
    pub fn new(
        suite: impl Into<String>,
        target: impl Into<String>,
        checks: Vec<CheckOutcome>,
    ) -> Self {
        let passed_count = checks.iter().filter(|c| c.ok).count();
        let failed_count = checks.len().saturating_sub(passed_count);
        let passed = failed_count == 0 && !checks.is_empty();
        Self {
            suite: suite.into(),
            target: target.into(),
            passed,
            passed_count,
            failed_count,
            checks,
        }
    }

    /// Prints a concise human-readable summary to stdout.
    pub fn print_human(&self) {
        let status = if self.passed { "PASS" } else { "FAIL" };
        println!(
            "[{}] suite={} target={} ({}/{} passed)",
            status,
            self.suite,
            self.target,
            self.passed_count,
            self.checks.len()
        );
        for check in &self.checks {
            let mark = if check.ok { "PASS" } else { "FAIL" };
            println!("  [{mark}] {}: {}", check.id, check.detail);
        }
    }

    /// Prints the structured JSON representation to stdout.
    pub fn print_json(&self) -> Result<(), serde_json::Error> {
        let encoded = serde_json::to_string_pretty(self)?;
        println!("{encoded}");
        Ok(())
    }
}

/// Recursively scans a JSON value for common leaked plaintext secret patterns.
///
/// Returns JSON path locations where suspicious secret material was detected.
#[must_use]
pub fn find_leaked_secrets(value: &Value) -> Vec<String> {
    let mut findings = Vec::new();
    scan_value(value, "$", &mut findings);
    findings
}

fn scan_value(value: &Value, path: &str, findings: &mut Vec<String>) {
    match value {
        Value::String(s) => {
            if let Some(kind) = detect_secret_pattern(s) {
                findings.push(format!("{path} ({kind})"));
            }
        }
        Value::Array(items) => {
            for (idx, item) in items.iter().enumerate() {
                scan_value(item, &format!("{path}[{idx}]"), findings);
            }
        }
        Value::Object(map) => {
            for (key, val) in map {
                scan_value(val, &format!("{path}.{key}"), findings);
            }
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

/// Detects high-confidence plaintext secret markers inside a string literal.
#[must_use]
pub fn detect_secret_pattern(input: &str) -> Option<&'static str> {
    if input.contains("-----BEGIN ") {
        return Some("PEM private key/certificate block");
    }
    if input.contains("ghp_") {
        return Some("GitHub personal access token (ghp_)");
    }
    if input.contains("glpat-") {
        return Some("GitLab personal access token (glpat-)");
    }
    if has_sk_token(input) {
        return Some("API secret key (sk-)");
    }
    None
}

fn has_sk_token(input: &str) -> bool {
    let bytes = input.as_bytes();
    let mut idx = 0;
    while idx + 3 < bytes.len() {
        if &bytes[idx..idx + 3] == b"sk-" {
            let boundary_ok = idx == 0
                || matches!(
                    bytes[idx - 1],
                    b' ' | b'\t' | b'\n' | b'\r' | b'"' | b'\'' | b'=' | b':'
                );
            if boundary_ok {
                let tail_len = bytes[idx + 3..]
                    .iter()
                    .take_while(|&&b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
                    .count();
                if tail_len >= 6 {
                    return true;
                }
            }
        }
        idx += 1;
    }
    false
}
