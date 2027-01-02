//! Manifest v2 structural, security, SSRF egress, and ADR-0002/0008/0009 constitution validators.

use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::str::FromStr;

use thiserror::Error;

use crate::types::{
    MANIFEST_SCHEMA_VERSION_V2, MAX_DEPENDS_ON, MAX_PUBLIC_ROUTES, ManifestV2, NetworkPolicy,
    PluginCapabilitySlot, PluginDriver, PluginGrade, ResourceQuotaSpec, VaultSecretDecl,
};

/// Canonical plugin ID for `core.connect` (ADR-0009).
pub const CORE_CONNECT_PLUGIN_ID: &str = "core.connect";

pub const MAX_CPU_MILLIS: u32 = 64_000;
pub const MAX_MEMORY_MIB: u32 = 65_536;
pub const MAX_PIDS: u32 = 4_096;
pub const MAX_IDLE_TIMEOUT_SEC: u32 = 86_400;

/// Domain error returned by SSOT manifest schema and constitution validation.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SchemaError {
    #[error("{0}")]
    InvalidManifest(String),
}

impl ManifestV2 {
    /// Validates all structural, identifier, SemVer, SSRF egress, event anti-storm,
    /// Vault secret, public route, resource quota, and constitution invariants.
    pub fn validate(&self) -> Result<(), SchemaError> {
        if self.schema_version != MANIFEST_SCHEMA_VERSION_V2 {
            return Err(SchemaError::InvalidManifest(format!(
                "unsupported manifest schema_version '{}': expected '{MANIFEST_SCHEMA_VERSION_V2}'",
                self.schema_version
            )));
        }
        self.validate_body()
    }

    pub(crate) fn validate_body(&self) -> Result<(), SchemaError> {
        if !is_valid_manifest_id(&self.id) {
            return Err(SchemaError::InvalidManifest(format!(
                "invalid manifest id '{}': must match ^[a-z0-9][a-z0-9._-]{{1,127}}$",
                self.id
            )));
        }

        if !is_valid_manifest_slug(&self.slug) {
            return Err(SchemaError::InvalidManifest(format!(
                "invalid manifest slug '{}': must match ^[a-z][a-z0-9-]{{0,46}}[a-z0-9]$|^[a-z]$",
                self.slug
            )));
        }

        if !is_valid_semver(&self.version) {
            return Err(SchemaError::InvalidManifest(format!(
                "invalid manifest version '{}': expected SemVer MAJOR.MINOR.PATCH[-prerelease][+build]",
                self.version
            )));
        }

        if self.license.trim().is_empty() {
            return Err(SchemaError::InvalidManifest(
                "manifest license must not be empty".to_string(),
            ));
        }

        let has_non_empty_name = self
            .name
            .iter()
            .any(|(locale, value)| !locale.trim().is_empty() && !value.trim().is_empty());
        if !has_non_empty_name {
            return Err(SchemaError::InvalidManifest(
                "manifest name must contain at least one non-empty localized entry".to_string(),
            ));
        }

        if let Some(events) = &self.events {
            for topic in &events.subscribes {
                let trimmed = topic.trim();
                if trimmed.is_empty() {
                    return Err(SchemaError::InvalidManifest(
                        "events.subscribes must not contain blank entries".to_string(),
                    ));
                }
                if trimmed == "*" {
                    return Err(SchemaError::InvalidManifest(
                        "events.subscribes must not use wildcard '*' (anti-event-storm policy)"
                            .to_string(),
                    ));
                }
            }
        }

        for domain in &self.permissions.egress_domains {
            validate_egress_domain(domain)?;
        }

        validate_vault_secrets(&self.vault_secrets)?;
        validate_public_routes(&self.public_routes)?;

        if let Some(resources) = &self.resources {
            validate_resources(resources)?;
        }

        validate_constitution(self)?;

        Ok(())
    }
}

/// Validates ADR-0002 / ADR-0008 / ADR-0009 constitution invariants on a [`ManifestV2`].
pub fn validate_constitution(manifest: &ManifestV2) -> Result<(), SchemaError> {
    if manifest.permissions.network == Some(NetworkPolicy::None)
        && !manifest.permissions.egress_domains.is_empty()
    {
        return Err(SchemaError::InvalidManifest(
            "permissions.network='none' cannot be combined with non-empty permissions.egress_domains"
                .to_string(),
        ));
    }

    let driver = manifest.effective_driver();
    let effective_grade = manifest.effective_grade();

    if effective_grade == PluginGrade::G0
        && matches!(
            driver,
            PluginDriver::Sidecar | PluginDriver::Wasm | PluginDriver::Harness
        )
    {
        return Err(SchemaError::InvalidManifest(format!(
            "grade 'G0' is reserved for declarative/builtin plugins and cannot use driver '{}'",
            driver.as_str()
        )));
    }

    if effective_grade == PluginGrade::G1
        && manifest.permissions.network == Some(NetworkPolicy::Unrestricted)
    {
        return Err(SchemaError::InvalidManifest(
            "grade 'G1' plugins cannot declare permissions.network='unrestricted'".to_string(),
        ));
    }

    if manifest
        .capability_slots
        .contains(&PluginCapabilitySlot::ConnectTransport)
        && driver != PluginDriver::Builtin
        && (manifest.grade != Some(PluginGrade::G3)
            || manifest.parent_plugin.as_deref() != Some(CORE_CONNECT_PLUGIN_ID))
    {
        return Err(SchemaError::InvalidManifest(
            "third-party connect_transport requires grade G3 and parent core.connect".to_string(),
        ));
    }

    if effective_grade == PluginGrade::G3 {
        let is_privileged = manifest
            .permissions
            .required_role
            .as_deref()
            .map(|r| r.trim().to_ascii_lowercase())
            .is_some_and(|r| r == "admin" || r == "owner");
        if !is_privileged {
            return Err(SchemaError::InvalidManifest(
                "grade 'G3' infrastructure plugins require permissions.required_role to be 'admin' or 'owner'"
                    .to_string(),
            ));
        }
    }

    for pattern in &manifest.permissions.read {
        validate_permission_pattern("permissions.read", pattern)?;
    }
    for pattern in &manifest.permissions.write_via_hitl {
        validate_permission_pattern("permissions.write_via_hitl", pattern)?;
    }

    validate_depends_on(&manifest.id, &manifest.depends_on)?;
    validate_parent_plugin(&manifest.id, manifest.parent_plugin.as_deref())?;

    Ok(())
}

/// Validates ADR-0008 two-layer `parent_plugin` declaration on a single manifest:
/// - Must be a valid dot-namespaced manifest ID
/// - Must not reference self (including canonical/alias equivalence)
/// - Any `core.*` parent must exist and be a top-level parent container (`core.workspace`,
///   `core.chat`, `core.agent`, `core.connect`), rejecting core child plugins to enforce depth `<= 2`.
pub fn validate_parent_plugin(
    manifest_id: &str,
    parent_plugin: Option<&str>,
) -> Result<(), SchemaError> {
    let Some(parent) = parent_plugin else {
        return Ok(());
    };

    if parent.is_empty() || parent != parent.trim() || !is_valid_manifest_id(parent) {
        return Err(SchemaError::InvalidManifest(format!(
            "invalid parent_plugin id '{parent}': must match ^[a-z0-9][a-z0-9._-]{{1,127}}$"
        )));
    }
    if parent.starts_with('.')
        || parent.ends_with('.')
        || parent.contains("..")
        || !parent.contains('.')
    {
        return Err(SchemaError::InvalidManifest(format!(
            "invalid parent_plugin id '{parent}': must be a dot-namespaced plugin id (e.g. 'core.workspace' or 'core.agent')"
        )));
    }

    let normalized_self = normalize_core_plugin_id(manifest_id);
    let normalized_parent = normalize_core_plugin_id(parent);
    if parent == manifest_id || normalized_parent == normalized_self {
        return Err(SchemaError::InvalidManifest(format!(
            "parent_plugin must not reference self ('{manifest_id}')"
        )));
    }

    if parent.starts_with("core.") {
        if !is_known_core_plugin(parent) {
            return Err(SchemaError::InvalidManifest(format!(
                "parent_plugin references unknown core plugin '{parent}'"
            )));
        }
        if is_child_core_plugin(parent) {
            return Err(SchemaError::InvalidManifest(format!(
                "parent_plugin '{parent}' violates strict two-layer hierarchy (depth <= 2): cannot attach under child plugin '{parent}'"
            )));
        }
    }

    Ok(())
}

/// Validates strict two-layer (`depth <= 2`) `parent_plugin` relationships across a set of
/// manifests (rejecting grandchildren where an extension targets another extension that itself
/// declares `parent_plugin`, as well as cycles).
pub fn validate_manifest_parent_hierarchy(manifests: &[&ManifestV2]) -> Result<(), SchemaError> {
    let mut parent_by_id: HashMap<&str, Option<&str>> = HashMap::with_capacity(manifests.len());
    for manifest in manifests {
        validate_parent_plugin(&manifest.id, manifest.parent_plugin.as_deref())?;
        let canonical_id = normalize_core_plugin_id(&manifest.id);
        let canonical_parent = manifest
            .parent_plugin
            .as_deref()
            .map(normalize_core_plugin_id);
        parent_by_id.insert(canonical_id, canonical_parent);
    }

    for (&id, &parent_opt) in &parent_by_id {
        let Some(parent_id) = parent_opt else {
            continue;
        };
        if let Some(Some(grandparent)) = parent_by_id.get(parent_id) {
            return Err(SchemaError::InvalidManifest(format!(
                "manifest '{id}' violates strict two-layer hierarchy (depth <= 2): parent_plugin '{parent_id}' is itself a child of '{grandparent}'"
            )));
        }
    }

    Ok(())
}

/// Validates a single `permissions.egress_domains` entry.
///
/// Unified strict SSRF-safe policy:
/// - Rejects blanket/TLD wildcards (`*`, `*.*`, `*.com`), schemes, paths, whitespace, NUL
/// - Rejects all raw IP literals (IPv4 and IPv6, public or private) and non-standard
///   octal/hex/shorthand numeric IP literals
/// - Rejects local/internal/metadata/home.arpa domains
/// - Permits only valid DNS FQDNs and scoped `*.example.com` wildcards with alphabetic or
///   punycode (`xn--...`) TLDs.
pub fn validate_egress_domain(raw: &str) -> Result<(), SchemaError> {
    if raw.is_empty() || raw != raw.trim() || raw.chars().any(char::is_whitespace) {
        return Err(SchemaError::InvalidManifest(format!(
            "invalid egress domain '{raw}': must not be empty or contain whitespace"
        )));
    }
    if raw == "*" || raw == "*.*" {
        return Err(SchemaError::InvalidManifest(format!(
            "invalid egress domain '{raw}': blanket wildcards are forbidden"
        )));
    }
    if raw.contains("://") || raw.contains('/') || raw.contains('\\') || raw.contains('\0') {
        return Err(SchemaError::InvalidManifest(format!(
            "invalid egress domain '{raw}': must be a bare host without scheme or path"
        )));
    }

    let lower = raw.to_ascii_lowercase();
    let host = if let Some(stripped) = lower.strip_prefix("*.") {
        if stripped.contains('*') || !stripped.contains('.') {
            return Err(SchemaError::InvalidManifest(format!(
                "invalid wildcard egress domain '{raw}'"
            )));
        }
        stripped
    } else if lower.contains('*') {
        return Err(SchemaError::InvalidManifest(format!(
            "invalid egress domain '{raw}': wildcard is only allowed as a single leading '*.'"
        )));
    } else {
        lower.as_str()
    };

    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host == "metadata.google.internal"
        || host == "metadata.goog"
        || host == "instance-data"
        || host == "home.arpa"
        || host.ends_with(".home.arpa")
    {
        return Err(SchemaError::InvalidManifest(format!(
            "egress domain '{raw}' targets forbidden internal or local host"
        )));
    }

    let ip_candidate = host.trim_start_matches('[').trim_end_matches(']');
    if IpAddr::from_str(ip_candidate).is_ok() {
        return Err(SchemaError::InvalidManifest(format!(
            "egress domain '{raw}' must be a DNS hostname; raw IP literals are forbidden"
        )));
    }

    if host.contains(':') || host.len() > 253 {
        return Err(SchemaError::InvalidManifest(format!(
            "invalid egress domain '{raw}'"
        )));
    }

    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return Err(SchemaError::InvalidManifest(format!(
            "invalid egress domain '{raw}': must be a fully qualified domain"
        )));
    }
    for label in &labels {
        let bytes = label.as_bytes();
        if bytes.is_empty()
            || bytes.len() > 63
            || bytes[0] == b'-'
            || bytes[bytes.len() - 1] == b'-'
            || !bytes
                .iter()
                .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(SchemaError::InvalidManifest(format!(
                "invalid egress domain label in '{raw}'"
            )));
        }
    }

    let tld = labels.last().copied().unwrap_or("");
    if !is_valid_dns_tld(tld) || labels.iter().all(|l| is_numeric_or_hex_ip_label(l)) {
        return Err(SchemaError::InvalidManifest(format!(
            "invalid egress domain '{raw}': TLD must be alphabetic or punycode and non-standard IP literals are forbidden"
        )));
    }

    Ok(())
}

/// Validates that `id` matches `^[a-z0-9][a-z0-9._-]{1,127}$`.
#[must_use]
pub fn is_valid_manifest_id(id: &str) -> bool {
    let bytes = id.as_bytes();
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

fn is_valid_manifest_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    if bytes.is_empty() || bytes.len() > 48 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    if bytes.len() == 1 {
        return true;
    }
    let last = bytes[bytes.len() - 1];
    if !(last.is_ascii_lowercase() || last.is_ascii_digit()) {
        return false;
    }
    bytes[1..bytes.len() - 1]
        .iter()
        .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub(crate) fn is_valid_semver(version: &str) -> bool {
    let (without_build, build) = match version.split_once('+') {
        Some((left, right)) => (left, Some(right)),
        None => (version, None),
    };
    if let Some(build_meta) = build
        && (build_meta.is_empty()
            || build_meta.split('.').any(|ident| {
                ident.is_empty()
                    || !ident
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            }))
    {
        return false;
    }

    let (core, prerelease) = match without_build.split_once('-') {
        Some((left, right)) => (left, Some(right)),
        None => (without_build, None),
    };
    if let Some(pre) = prerelease
        && (pre.is_empty()
            || pre.split('.').any(|ident| {
                if ident.is_empty()
                    || !ident
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                {
                    return true;
                }
                let numeric_only = ident.bytes().all(|b| b.is_ascii_digit());
                numeric_only && ident.len() > 1 && ident.starts_with('0')
            }))
    {
        return false;
    }

    let mut parts = core.split('.');
    let (Some(major), Some(minor), Some(patch), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    [major, minor, patch]
        .iter()
        .all(|part| is_valid_semver_numeric(part))
}

fn is_valid_semver_numeric(part: &str) -> bool {
    if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    if part.len() > 1 && part.starts_with('0') {
        return false;
    }
    part.parse::<u64>().is_ok()
}

fn is_valid_dns_tld(tld: &str) -> bool {
    let bytes = tld.as_bytes();
    if bytes.len() < 2 {
        return false;
    }
    if bytes.iter().all(u8::is_ascii_lowercase) {
        return true;
    }
    tld.starts_with("xn--") && bytes.len() > 4
}

fn is_numeric_or_hex_ip_label(label: &str) -> bool {
    match label.strip_prefix("0x") {
        Some(hex) => !hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()),
        None => !label.is_empty() && label.bytes().all(|b| b.is_ascii_digit()),
    }
}

fn validate_vault_secrets(secrets: &[VaultSecretDecl]) -> Result<(), SchemaError> {
    let mut seen = HashSet::with_capacity(secrets.len());
    for secret in secrets {
        let bytes = secret.key.as_bytes();
        let valid_key = !bytes.is_empty()
            && bytes.len() <= 64
            && bytes
                .iter()
                .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
        if !valid_key {
            return Err(SchemaError::InvalidManifest(format!(
                "invalid vault_secrets key '{}': must match ^[a-zA-Z0-9_.-]{{1,64}}$",
                secret.key
            )));
        }
        if !seen.insert(secret.key.as_str()) {
            return Err(SchemaError::InvalidManifest(format!(
                "duplicate vault_secrets key '{}'",
                secret.key
            )));
        }
    }
    Ok(())
}

pub(crate) fn validate_public_routes(routes: &[String]) -> Result<(), SchemaError> {
    if routes.len() > MAX_PUBLIC_ROUTES {
        return Err(SchemaError::InvalidManifest(format!(
            "public_routes exceeds maximum of {MAX_PUBLIC_ROUTES} entries"
        )));
    }
    let mut seen = HashSet::with_capacity(routes.len());
    for route in routes {
        if !route.starts_with('/') {
            return Err(SchemaError::InvalidManifest(format!(
                "public_route '{route}' must start with '/'"
            )));
        }
        if route.contains("..")
            || route.contains("//")
            || route.contains('?')
            || route.contains('#')
            || route.contains('\\')
            || route.contains('\0')
            || route.chars().any(char::is_whitespace)
        {
            return Err(SchemaError::InvalidManifest(format!(
                "public_route '{route}' contains forbidden path traversal or control characters"
            )));
        }
        if !seen.insert(route.as_str()) {
            return Err(SchemaError::InvalidManifest(format!(
                "duplicate public_route '{route}'"
            )));
        }
    }
    Ok(())
}

fn validate_resources(resources: &ResourceQuotaSpec) -> Result<(), SchemaError> {
    if let Some(cpu) = resources.cpu_millis
        && cpu > MAX_CPU_MILLIS
    {
        return Err(SchemaError::InvalidManifest(format!(
            "resources.cpu_millis ({cpu}) exceeds maximum {MAX_CPU_MILLIS}"
        )));
    }
    if let Some(mem) = resources.memory_mib
        && mem > MAX_MEMORY_MIB
    {
        return Err(SchemaError::InvalidManifest(format!(
            "resources.memory_mib ({mem}) exceeds maximum {MAX_MEMORY_MIB}"
        )));
    }
    if let Some(pids) = resources.max_pids
        && pids > MAX_PIDS
    {
        return Err(SchemaError::InvalidManifest(format!(
            "resources.max_pids ({pids}) exceeds maximum {MAX_PIDS}"
        )));
    }
    if let Some(idle) = resources.idle_timeout_sec
        && idle > MAX_IDLE_TIMEOUT_SEC
    {
        return Err(SchemaError::InvalidManifest(format!(
            "resources.idle_timeout_sec ({idle}) exceeds maximum {MAX_IDLE_TIMEOUT_SEC}"
        )));
    }
    Ok(())
}

fn validate_depends_on(manifest_id: &str, depends_on: &[String]) -> Result<(), SchemaError> {
    if depends_on.len() > MAX_DEPENDS_ON {
        return Err(SchemaError::InvalidManifest(format!(
            "depends_on exceeds maximum of {MAX_DEPENDS_ON} entries"
        )));
    }

    let mut seen = HashSet::with_capacity(depends_on.len());
    for dep in depends_on {
        if dep.is_empty() || dep != dep.trim() || !is_valid_manifest_id(dep) {
            return Err(SchemaError::InvalidManifest(format!(
                "invalid depends_on plugin id '{dep}': must match ^[a-z0-9][a-z0-9._-]{{1,127}}$"
            )));
        }
        if dep.starts_with('.') || dep.ends_with('.') || dep.contains("..") || !dep.contains('.') {
            return Err(SchemaError::InvalidManifest(format!(
                "invalid depends_on plugin id '{dep}': must be a dot-namespaced plugin id (e.g. 'core.workspace')"
            )));
        }
        if dep == manifest_id {
            return Err(SchemaError::InvalidManifest(format!(
                "depends_on must not reference self ('{manifest_id}')"
            )));
        }
        if dep.starts_with("core.") && !is_known_core_plugin(dep) {
            return Err(SchemaError::InvalidManifest(format!(
                "depends_on references unknown core plugin '{dep}'"
            )));
        }
        if !seen.insert(dep.as_str()) {
            return Err(SchemaError::InvalidManifest(format!(
                "duplicate depends_on plugin id '{dep}'"
            )));
        }
    }

    Ok(())
}

fn validate_permission_pattern(field: &str, pattern: &str) -> Result<(), SchemaError> {
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return Err(SchemaError::InvalidManifest(format!(
            "{field} must not contain blank entries"
        )));
    }
    if trimmed.contains("..") || trimmed.contains('\0') {
        return Err(SchemaError::InvalidManifest(format!(
            "{field} entry '{pattern}' must not contain '..' traversal or NUL bytes"
        )));
    }
    Ok(())
}

/// Normalizes core plugin aliases (e.g. `core.agent` -> `core.chat`) to canonical IDs.
#[must_use]
pub fn normalize_core_plugin_id(plugin_id: &str) -> &str {
    match plugin_id {
        "core.agent" => "core.chat",
        "core.agent.bots" => "core.bots",
        "core.agent.workflows" => "core.workflows",
        other => other,
    }
}

pub(crate) fn is_known_core_plugin(plugin_id: &str) -> bool {
    matches!(
        normalize_core_plugin_id(plugin_id),
        "core.chat"
            | "core.bots"
            | "core.workflows"
            | "core.agent.harness"
            | "core.workspace"
            | "core.tables"
            | "core.meetings"
            | "core.calendar"
            | CORE_CONNECT_PLUGIN_ID
    )
}

fn is_child_core_plugin(plugin_id: &str) -> bool {
    matches!(
        normalize_core_plugin_id(plugin_id),
        "core.bots"
            | "core.workflows"
            | "core.agent.harness"
            | "core.tables"
            | "core.meetings"
            | "core.calendar"
    )
}
