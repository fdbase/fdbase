//! Permanent offline architectural boundary & OpenAPI zero-drift integration tests.
//!
//! Enforces four repository-wide invariants without requiring PostgreSQL or network access:
//! 1. 4-layer workspace crate dependency hierarchy (`L0 -> L1 -> L2 -> L3 -> L4`).
//! 2. Zero raw `std::sync::Mutex::lock()` calls in production code (use `LockExt::locked()`).
//! 3. Zero drift between `fdbase_server::openapi_spec()` and committed `docs/openapi.json`.
//! 4. T25 thin `domain/repo/service` layout & 900-production-line budget preservation.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;

const T25_PROD_LINE_BUDGET: usize = 900;

const T25_REFACTORED_FILES: &[&str] = &[
    "crates/fdbase-mod-chat/src/domain.rs",
    "crates/fdbase-mod-chat/src/repo.rs",
    "crates/fdbase-mod-chat/src/react.rs",
    "crates/fdbase-mod-chat/src/service.rs",
    "crates/fdbase-mod-tables/src/domain.rs",
    "crates/fdbase-mod-tables/src/repo/mod.rs",
    "crates/fdbase-mod-tables/src/repo/records.rs",
    "crates/fdbase-mod-tables/src/repo/sql_query.rs",
    "crates/fdbase-mod-tables/src/service/mod.rs",
    "crates/fdbase-mod-tables/src/service/records.rs",
    "crates/fdbase-mod-kb/src/domain.rs",
    "crates/fdbase-mod-kb/src/repo.rs",
    "crates/fdbase-mod-kb/src/service.rs",
    "crates/fdbase-core/src/gateway/mod.rs",
    "crates/fdbase-core/src/gateway/domain.rs",
    "crates/fdbase-core/src/gateway/repo.rs",
    "crates/fdbase-core/src/gateway/client.rs",
    "crates/fdbase-core/src/gateway/service.rs",
];

/// Files allowed to call raw `std::sync::Mutex::lock()` because they define `LockExt`.
const LOCK_EXT_ALLOWLIST: &[&str] = &[
    "crates/fdbase-proto/src/sync.rs",
    "crates/fdbase-platform/src/lock.rs",
];

fn workspace_root() -> PathBuf {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let Some(root) = manifest_dir.parent().and_then(Path::parent) else {
        panic!(
            "failed to derive workspace root from CARGO_MANIFEST_DIR={}",
            manifest_dir.display()
        );
    };
    let root = root.to_path_buf();
    assert!(
        root.join("Cargo.toml").is_file(),
        "expected workspace Cargo.toml at {}",
        root.display()
    );
    root
}

fn monorepo_root() -> PathBuf {
    let ws = workspace_root();
    let Some(root) = ws.parent() else {
        panic!(
            "failed to derive monorepo root from workspace root={}",
            ws.display()
        );
    };
    root.to_path_buf()
}

#[derive(Debug)]
struct WorkspacePackage {
    name: String,
    is_library_crate: bool,
    normal_ws_deps: BTreeSet<String>,
    dev_ws_deps: BTreeSet<String>,
}

fn load_workspace_packages(root: &Path) -> BTreeMap<String, WorkspacePackage> {
    let output = Command::new("cargo")
        .args(["metadata", "--no-deps", "--format-version", "1"])
        .current_dir(root)
        .output()
        .unwrap_or_else(|err| panic!("failed to execute `cargo metadata`: {err}"));

    assert!(
        output.status.success(),
        "`cargo metadata --no-deps --format-version 1` failed with status {:?}:\n{}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );

    let meta: Value = serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|err| panic!("failed to parse `cargo metadata` JSON: {err}"));

    let member_ids: BTreeSet<String> = meta
        .get("workspace_members")
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("`cargo metadata` missing `workspace_members` array"))
        .iter()
        .filter_map(Value::as_str)
        .map(ToOwned::to_owned)
        .collect();

    let packages_json = meta
        .get("packages")
        .and_then(Value::as_array)
        .unwrap_or_else(|| panic!("`cargo metadata` missing `packages` array"));

    let workspace_names: BTreeSet<String> = packages_json
        .iter()
        .filter(|pkg| {
            pkg.get("id")
                .and_then(Value::as_str)
                .is_some_and(|id| member_ids.contains(id))
        })
        .filter_map(|pkg| pkg.get("name").and_then(Value::as_str))
        .map(ToOwned::to_owned)
        .collect();

    let crates_dir = root.join("crates");
    let canonical_crates = fs::canonicalize(&crates_dir).unwrap_or(crates_dir);

    let mut result = BTreeMap::new();
    for pkg in packages_json {
        let Some(id) = pkg.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !member_ids.contains(id) {
            continue;
        }
        let Some(name) = pkg.get("name").and_then(Value::as_str) else {
            continue;
        };
        let manifest_path = pkg
            .get("manifest_path")
            .and_then(Value::as_str)
            .map(PathBuf::from)
            .unwrap_or_default();
        let canonical_manifest = fs::canonicalize(&manifest_path).unwrap_or(manifest_path);
        let is_library_crate = canonical_manifest.starts_with(&canonical_crates);

        let mut normal_ws_deps = BTreeSet::new();
        let mut dev_ws_deps = BTreeSet::new();

        if let Some(deps) = pkg.get("dependencies").and_then(Value::as_array) {
            for dep in deps {
                let Some(dep_name) = dep.get("name").and_then(Value::as_str) else {
                    continue;
                };
                if !workspace_names.contains(dep_name) {
                    continue;
                }
                match dep.get("kind").and_then(Value::as_str) {
                    None => {
                        normal_ws_deps.insert(dep_name.to_owned());
                    }
                    Some("dev") => {
                        dev_ws_deps.insert(dep_name.to_owned());
                    }
                    Some(_) => {}
                }
            }
        }

        result.insert(
            name.to_owned(),
            WorkspacePackage {
                name: name.to_owned(),
                is_library_crate,
                normal_ws_deps,
                dev_ws_deps,
            },
        );
    }

    result
}

#[test]
fn arch_workspace_layer_boundaries() {
    let root = workspace_root();
    let packages = load_workspace_packages(&root);

    // Guard against vacuous passes if crate names change unexpectedly.
    for required in [
        "fdbase-ext-schema",
        "fdbase-proto",
        "fdbase-platform",
        "fdbase-core",
        "fdbase-ext",
        "fdbase-updater",
        "fdbase-server",
    ] {
        assert!(
            packages.contains_key(required),
            "expected workspace member `{required}` in cargo metadata"
        );
    }
    assert!(
        packages.keys().any(|name| name.starts_with("fdbase-mod-")),
        "expected at least one `fdbase-mod-*` crate in workspace"
    );

    let mut violations = Vec::new();

    for pkg in packages.values() {
        let name = pkg.name.as_str();

        // L0 leaf: fdbase-ext-schema must have ZERO workspace-internal normal dependencies.
        if name == "fdbase-ext-schema" {
            for dep in &pkg.normal_ws_deps {
                violations.push(format!(
                    "[L0 violation] `fdbase-ext-schema` must have zero workspace normal dependencies, but depends on `{dep}`"
                ));
            }
        }

        // L0: fdbase-proto may ONLY depend on L0 leaf `fdbase-ext-schema` in normal workspace deps.
        if name == "fdbase-proto" {
            for dep in &pkg.normal_ws_deps {
                if dep != "fdbase-ext-schema" {
                    violations.push(format!(
                        "[L0 violation] `fdbase-proto` may only depend on `fdbase-ext-schema`, but depends on `{dep}`"
                    ));
                }
            }
        }

        // L1: fdbase-platform may ONLY depend on fdbase-proto in normal workspace deps.
        if name == "fdbase-platform" {
            for dep in &pkg.normal_ws_deps {
                if dep != "fdbase-proto" {
                    violations.push(format!(
                        "[L1 violation] `fdbase-platform` may only depend on `fdbase-proto`, but depends on `{dep}`"
                    ));
                }
            }
        }

        // L2: fdbase-core, fdbase-ext, fdbase-updater must NEVER depend on fdbase-mod-* or fdbase-server.
        // Additionally, fdbase-updater must NEVER depend on fdbase-core or fdbase-ext.
        if matches!(name, "fdbase-core" | "fdbase-ext" | "fdbase-updater") {
            for dep in &pkg.normal_ws_deps {
                if dep.starts_with("fdbase-mod-") || dep == "fdbase-server" {
                    violations.push(format!(
                        "[L2 violation] `{name}` must not depend on L3/L4 crate `{dep}`"
                    ));
                }
                if name == "fdbase-updater" && matches!(dep.as_str(), "fdbase-core" | "fdbase-ext")
                {
                    violations.push(format!(
                        "[L2 violation] `fdbase-updater` must not depend on sibling L2 crate `{dep}`"
                    ));
                }
            }
        }

        // L3: fdbase-mod-* must NEVER depend on any OTHER fdbase-mod-* (normal OR dev)
        // and must NEVER depend on fdbase-server.
        if name.starts_with("fdbase-mod-") {
            for dep in &pkg.normal_ws_deps {
                if dep.starts_with("fdbase-mod-") && dep != name {
                    violations.push(format!(
                        "[L3 violation] `{name}` must not depend on peer module `{dep}` (normal dependency)"
                    ));
                }
                if dep == "fdbase-server" {
                    violations.push(format!(
                        "[L3 violation] `{name}` must not depend on L4 crate `fdbase-server` (normal dependency)"
                    ));
                }
            }
            for dep in &pkg.dev_ws_deps {
                if dep.starts_with("fdbase-mod-") && dep != name {
                    violations.push(format!(
                        "[L3 violation] `{name}` must not depend on peer module `{dep}` (dev-dependency)"
                    ));
                }
                if dep == "fdbase-server" {
                    violations.push(format!(
                        "[L3 violation] `{name}` must not depend on L4 crate `fdbase-server` (dev-dependency)"
                    ));
                }
            }
        }

        // L4: no library crate under crates/* may depend on fdbase-server in normal dependencies.
        if pkg.is_library_crate
            && name != "fdbase-server"
            && pkg.normal_ws_deps.contains("fdbase-server")
        {
            violations.push(format!(
                "[L4 violation] library crate `{name}` under `crates/*` must not depend on `fdbase-server`"
            ));
        }
    }

    assert!(
        violations.is_empty(),
        "Workspace layer boundary violations detected:\n  - {}",
        violations.join("\n  - ")
    );
}

/// Lexer state carried across lines to accurately strip comments and string/char literals
/// when counting braces and scanning Rust source code.
#[derive(Default)]
struct RustLineSanitizer {
    block_comment_depth: usize,
    in_string: bool,
    raw_string_hashes: Option<usize>,
}

impl RustLineSanitizer {
    /// Returns a sanitized version of `line` where comments and string/char literal bodies
    /// are replaced with spaces, preserving all code tokens and braces.
    fn sanitize_line(&mut self, line: &str) -> String {
        let bytes = line.as_bytes();
        let len = bytes.len();
        let mut out = String::with_capacity(len);
        let mut i = 0;

        while i < len {
            if self.block_comment_depth > 0 {
                if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    self.block_comment_depth += 1;
                    out.push_str("  ");
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    self.block_comment_depth -= 1;
                    out.push_str("  ");
                    i += 2;
                } else {
                    out.push(' ');
                    i += 1;
                }
                continue;
            }

            if let Some(hashes) = self.raw_string_hashes {
                if bytes[i] == b'"'
                    && i + hashes < len
                    && bytes[i + 1..=i + hashes].iter().all(|&b| b == b'#')
                {
                    self.raw_string_hashes = None;
                    for _ in 0..=hashes {
                        out.push(' ');
                    }
                    i += 1 + hashes;
                } else {
                    out.push(' ');
                    i += 1;
                }
                continue;
            }

            if self.in_string {
                if bytes[i] == b'\\' && i + 1 < len {
                    out.push_str("  ");
                    i += 2;
                } else if bytes[i] == b'"' {
                    self.in_string = false;
                    out.push(' ');
                    i += 1;
                } else {
                    out.push(' ');
                    i += 1;
                }
                continue;
            }

            // Line comment `//`
            if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'/' {
                break;
            }

            // Block comment `/*`
            if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                self.block_comment_depth = 1;
                out.push_str("  ");
                i += 2;
                continue;
            }

            // Raw string literal `r"..."`, `r#"..."#`, `br#"..."#`
            if (bytes[i] == b'r' || (bytes[i] == b'b' && i + 1 < len && bytes[i + 1] == b'r'))
                && (i == 0 || !is_ident_char(bytes[i - 1]))
            {
                let r_pos = if bytes[i] == b'b' { i + 1 } else { i };
                let mut j = r_pos + 1;
                while j < len && bytes[j] == b'#' {
                    j += 1;
                }
                if j < len && bytes[j] == b'"' {
                    let hashes = j - (r_pos + 1);
                    self.raw_string_hashes = Some(hashes);
                    for _ in i..=j {
                        out.push(' ');
                    }
                    i = j + 1;
                    continue;
                }
            }

            // Regular string literal `"..."`
            if bytes[i] == b'"' {
                self.in_string = true;
                out.push(' ');
                i += 1;
                continue;
            }

            // Character literal `'a'` or `'\''` (distinguished from lifetime `'a`)
            if bytes[i] == b'\'' {
                if i + 2 < len && bytes[i + 1] == b'\\' {
                    // Escaped char literal such as `'\''`, `'\n'`, `'\x7f'`, `'\u{...}'`
                    if let Some(rel_end) = bytes[i + 2..].iter().position(|&b| b == b'\'') {
                        let end = i + 2 + rel_end;
                        for _ in i..=end {
                            out.push(' ');
                        }
                        i = end + 1;
                        continue;
                    }
                } else if i + 2 < len && bytes[i + 2] == b'\'' {
                    out.push_str("   ");
                    i += 3;
                    continue;
                }
            }

            out.push(bytes[i] as char);
            i += 1;
        }

        out
    }
}

fn is_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// Extracts all production lines `(1-based line number, sanitized code)` from a Rust source file,
/// skipping every `#[cfg(test)]`-annotated item by brace depth.
fn extract_prod_lines(source: &str) -> Vec<(usize, String)> {
    let mut sanitizer = RustLineSanitizer::default();
    let mut prod_lines = Vec::new();
    let mut pending_cfg_test = false;
    let mut in_cfg_test_block = false;
    let mut brace_depth: usize = 0;

    for (idx, raw_line) in source.lines().enumerate() {
        let line_no = idx + 1;
        let clean = sanitizer.sanitize_line(raw_line);
        let compact: String = clean.chars().filter(|c| !c.is_whitespace()).collect();

        if !in_cfg_test_block && !pending_cfg_test && compact.contains("#[cfg(test)]") {
            pending_cfg_test = true;
        }

        if pending_cfg_test || in_cfg_test_block {
            for ch in clean.chars() {
                match ch {
                    '{' => {
                        brace_depth += 1;
                        in_cfg_test_block = true;
                        pending_cfg_test = false;
                    }
                    '}' => {
                        brace_depth = brace_depth.saturating_sub(1);
                        if in_cfg_test_block && brace_depth == 0 {
                            in_cfg_test_block = false;
                        }
                    }
                    ';' if pending_cfg_test && brace_depth == 0 => {
                        // Single-statement cfg(test) item such as `#[cfg(test)] mod tests;`
                        pending_cfg_test = false;
                    }
                    _ => {}
                }
            }
            continue;
        }

        prod_lines.push((line_no, clean));
    }

    prod_lines
}

/// Returns true if the production code references `std::sync::Mutex` via a path or `use` import.
fn prod_uses_std_sync_mutex(prod_lines: &[(usize, String)]) -> bool {
    let joined: String = prod_lines
        .iter()
        .map(|(_, line)| line.as_str())
        .collect::<Vec<_>>()
        .join("\n");

    if joined.contains("std::sync::Mutex") {
        return true;
    }

    // Check `use std::sync::{ ... Mutex ... };` imports (single-line or multi-line).
    let mut search_from = 0;
    while let Some(rel) = joined[search_from..].find("std::sync::{") {
        let start = search_from + rel + "std::sync::{".len();
        if let Some(end_rel) = joined[start..].find('}') {
            let group = &joined[start..start + end_rel];
            if contains_identifier(group, "Mutex") {
                return true;
            }
            search_from = start + end_rel + 1;
        } else {
            break;
        }
    }

    false
}

fn contains_identifier(haystack: &str, ident: &str) -> bool {
    let bytes = haystack.as_bytes();
    let mut offset = 0;
    while let Some(rel) = haystack[offset..].find(ident) {
        let start = offset + rel;
        let end = start + ident.len();
        let left_ok = start == 0 || !is_ident_char(bytes[start - 1]);
        let right_ok = end == bytes.len() || !is_ident_char(bytes[end]);
        if left_ok && right_ok {
            return true;
        }
        offset = end;
    }
    false
}

/// Detects raw `std::sync::Mutex::lock()` calls in production code of a single Rust source snippet.
/// Returns a list of `(1-based line number, trimmed line)` violations.
fn detect_raw_std_mutex_locks(source: &str) -> Vec<(usize, String)> {
    let prod_lines = extract_prod_lines(source);
    if !prod_uses_std_sync_mutex(&prod_lines) {
        return Vec::new();
    }

    let mut violations = Vec::new();
    for (line_no, clean) in &prod_lines {
        if has_raw_mutex_lock_call(clean) {
            violations.push((*line_no, clean.trim().to_owned()));
        }
    }
    violations
}

/// Checks whether a sanitized production code line invokes `.lock()` (excluding async `.lock().await`)
/// or UFCS `std::sync::Mutex::lock(`.
fn has_raw_mutex_lock_call(line: &str) -> bool {
    if line.contains("std::sync::Mutex::lock(") {
        return true;
    }

    let bytes = line.as_bytes();
    let mut offset = 0;
    while let Some(rel) = line[offset..].find(".lock") {
        let start = offset + rel;
        let mut cursor = start + ".lock".len();

        // Ensure `.lock` is not a prefix of another identifier like `.locked()` or `.lock_file()`.
        if cursor < bytes.len() && is_ident_char(bytes[cursor]) {
            offset = cursor;
            continue;
        }

        // Skip optional whitespace before `(`.
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= bytes.len() || bytes[cursor] != b'(' {
            offset = cursor;
            continue;
        }
        cursor += 1;

        // Skip optional whitespace inside `()` — `Mutex::lock(&self)` takes zero arguments.
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= bytes.len() || bytes[cursor] != b')' {
            offset = cursor;
            continue;
        }
        cursor += 1;

        // Skip optional whitespace after `)` and ignore `tokio::sync::Mutex::lock().await`.
        let mut after = cursor;
        while after < bytes.len() && bytes[after].is_ascii_whitespace() {
            after += 1;
        }
        if line[after..].starts_with(".await") {
            let after_await = after + ".await".len();
            if after_await == bytes.len() || !is_ident_char(bytes[after_await]) {
                offset = after_await;
                continue;
            }
        }

        return true;
    }

    false
}

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .collect();
    paths.sort();

    for path in paths {
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

fn collect_prod_rs_files(root: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for top in ["crates", "bins"] {
        let top_dir = root.join(top);
        let Ok(entries) = fs::read_dir(&top_dir) else {
            continue;
        };
        let mut subdirs: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|entry| entry.path())
            .filter(|path| path.is_dir())
            .collect();
        subdirs.sort();

        for subdir in subdirs {
            let src_dir = subdir.join("src");
            if src_dir.is_dir() {
                collect_rs_files(&src_dir, &mut files);
            }
        }
    }
    files
}

#[test]
fn arch_no_raw_std_mutex_lock_in_prod() {
    let root = workspace_root();
    let rs_files = collect_prod_rs_files(&root);
    assert!(
        !rs_files.is_empty(),
        "expected Rust source files under crates/*/src and bins/*/src"
    );

    let mut violations = Vec::new();

    for path in rs_files {
        let rel = path
            .strip_prefix(&root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");

        if LOCK_EXT_ALLOWLIST.contains(&rel.as_str()) {
            continue;
        }

        let content = fs::read_to_string(&path)
            .unwrap_or_else(|err| panic!("failed reading {}: {err}", path.display()));

        for (line_no, snippet) in detect_raw_std_mutex_locks(&content) {
            violations.push(format!(
                "{rel}:{line_no}: raw `std::sync::Mutex::lock()` forbidden in production code (use `fdbase_proto::sync::LockExt::locked()`): `{snippet}`"
            ));
        }
    }

    assert!(
        violations.is_empty(),
        "Raw `std::sync::Mutex::lock()` violations in production code:\n  - {}",
        violations.join("\n  - ")
    );
}

#[test]
fn arch_std_mutex_detector_catches_raw_lock_and_ignores_safe_patterns() {
    let raw_direct = r#"
use std::sync::Mutex;

pub fn bad(m: &Mutex<u32>) -> u32 {
    *m.lock().unwrap()
}
"#;
    let hits = detect_raw_std_mutex_locks(raw_direct);
    assert_eq!(
        hits.len(),
        1,
        "detector must catch direct `std::sync::Mutex` `.lock()`"
    );
    assert_eq!(hits[0].0, 5);

    let raw_grouped = r#"
use std::sync::{Arc, Mutex};

pub fn bad_grouped(m: &Arc<Mutex<Vec<String>>>) {
    let _guard = m.lock();
}
"#;
    let hits_grouped = detect_raw_std_mutex_locks(raw_grouped);
    assert_eq!(
        hits_grouped.len(),
        1,
        "detector must catch grouped `use std::sync::{{Arc, Mutex}}` `.lock()`"
    );
    assert_eq!(hits_grouped[0].0, 5);

    let safe_locked = r#"
use std::sync::{Arc, Mutex};
use fdbase_proto::sync::LockExt;

pub fn good(m: &Arc<Mutex<u32>>) -> u32 {
    // comment mentioning m.lock() must be ignored
    let _msg = "m.lock() inside string literal";
    *m.locked()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn test_code_may_call_lock() {
        let m = Mutex::new(1);
        let _g = m.lock();
    }
}
"#;
    assert!(
        detect_raw_std_mutex_locks(safe_locked).is_empty(),
        "detector must not flag `.locked()`, comments, strings, or `#[cfg(test)]` blocks"
    );

    let safe_tokio = r#"
use tokio::sync::Mutex;

pub async fn good_tokio(m: &Mutex<u32>) -> u32 {
    *m.lock().await
}
"#;
    assert!(
        detect_raw_std_mutex_locks(safe_tokio).is_empty(),
        "detector must not false-positive on `tokio::sync::Mutex::lock().await`"
    );
}

#[test]
fn arch_openapi_zero_drift() {
    let root = monorepo_root();
    let openapi_path = root.join("docs/openapi.json");
    let committed_raw = fs::read_to_string(&openapi_path).unwrap_or_else(|err| {
        panic!(
            "failed to read committed OpenAPI spec at {}: {err}",
            openapi_path.display()
        )
    });

    let spec = fdbase_server::openapi_spec();
    let formatted = serde_json::to_string_pretty(&spec)
        .unwrap_or_else(|err| panic!("failed to serialize live OpenAPI spec: {err}"));
    let live_raw = format!("{formatted}\n");

    let live_value: Value = serde_json::from_str(&live_raw)
        .unwrap_or_else(|err| panic!("failed to parse live OpenAPI JSON: {err}"));
    let committed_value: Value = serde_json::from_str(&committed_raw).unwrap_or_else(|err| {
        panic!(
            "failed to parse committed {}: {err}",
            openapi_path.display()
        )
    });

    if live_value != committed_value {
        let mut diffs = Vec::new();
        if let (Some(live_obj), Some(comm_obj)) =
            (live_value.as_object(), committed_value.as_object())
        {
            let all_keys: BTreeSet<&String> = live_obj.keys().chain(comm_obj.keys()).collect();
            for key in all_keys {
                if live_obj.get(key) != comm_obj.get(key) {
                    diffs.push(format!("top-level key `{key}` differs"));
                }
            }
            if let (Some(live_paths), Some(comm_paths)) = (
                live_obj.get("paths").and_then(Value::as_object),
                comm_obj.get("paths").and_then(Value::as_object),
            ) {
                let all_paths: BTreeSet<&String> =
                    live_paths.keys().chain(comm_paths.keys()).collect();
                for path_key in all_paths {
                    match (live_paths.get(path_key), comm_paths.get(path_key)) {
                        (Some(_), None) => {
                            diffs.push(format!("path `{path_key}` present in live spec but missing from docs/openapi.json"));
                        }
                        (None, Some(_)) => {
                            diffs.push(format!("path `{path_key}` present in docs/openapi.json but missing from live spec"));
                        }
                        (Some(a), Some(b)) if a != b => {
                            diffs.push(format!("path `{path_key}` definition differs"));
                        }
                        _ => {}
                    }
                }
            }
        }
        panic!(
            "docs/openapi.json drifted semantically from fdbase_server::openapi_spec(). Run 'make openapi' and commit the updated spec.\nDifferences:\n  - {}",
            diffs.join("\n  - ")
        );
    }

    assert_eq!(
        live_raw, committed_raw,
        "docs/openapi.json drifted from fdbase_server::openapi_spec(). Run 'make openapi' and commit the updated spec."
    );
}

#[test]
fn arch_t25_refactored_services_budget() {
    let root = workspace_root();
    let deleted_monolith = root.join("crates/fdbase-core/src/gateway.rs");
    assert!(
        !deleted_monolith.exists(),
        "deleted monolith `{}` must not reappear; keep thin `gateway/{{mod,domain,repo,client,service}}.rs` split",
        deleted_monolith.display()
    );

    let mut violations = Vec::new();
    for rel in T25_REFACTORED_FILES {
        let full_path = root.join(rel);
        if !full_path.is_file() {
            violations.push(format!(
                "{rel}: missing required T25 refactored service file"
            ));
            continue;
        }
        let content = fs::read_to_string(&full_path)
            .unwrap_or_else(|err| panic!("failed to read {}: {err}", full_path.display()));
        let prod_lines = extract_prod_lines(&content).len();
        if prod_lines > T25_PROD_LINE_BUDGET {
            violations.push(format!(
                "{rel}: {prod_lines} production lines exceeds budget of {T25_PROD_LINE_BUDGET}"
            ));
        }
    }

    assert!(
        violations.is_empty(),
        "T25 refactored service layout/budget violations:\n  - {}",
        violations.join("\n  - ")
    );
}
