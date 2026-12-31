//! Canonical `fdbase-extension.json` v2 manifest schema and security validator.
//!
//! Aligned 100% with `fdbase`'s `fdbase_ext::manifest` SSOT.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::str::FromStr;

use serde::{Deserialize, Serialize};

use crate::error::SdkError;
use crate::protocol::ToolDescriptor;

/// Canonical schema version string for `fdbase-extension.json` v2 manifests.
pub const MANIFEST_SCHEMA_VERSION_V2: &str = "fdbase.ext/v2";

/// Hard upper bound on `public_routes` entries declared by a single extension.
pub const MAX_PUBLIC_ROUTES: usize = 32;

const MAX_CPU_MILLIS: u32 = 64_000;
const MAX_MEMORY_MIB: u32 = 65_536;
const MAX_PIDS: u32 = 4_096;
const MAX_IDLE_TIMEOUT_SEC: u32 = 86_400;

/// Execution isolation tier of an FDBase extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeTier {
    Declarative,
    InProcess,
    #[default]
    Sidecar,
    Container,
}

/// Wire/RPC transport binding for an FDBase extension.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransportType {
    #[default]
    None,
    Builtin,
    ReverseWs,
    HttpWebhook,
    StreamableHttp,
    UnixSocket,
    Container,
}

/// PostgreSQL storage isolation mode granted to an extension.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PgIsolationMode {
    #[default]
    None,
    ModuleNamespace,
    AppSchema,
    SeparateDb,
}

/// Freedom and stability grade defined by ADR-0002 (§5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PluginGrade {
    #[serde(rename = "G0", alias = "g0")]
    G0,
    #[serde(rename = "G1", alias = "g1")]
    G1,
    #[serde(rename = "G2", alias = "g2")]
    G2,
    #[serde(rename = "G3", alias = "g3")]
    G3,
}

/// Runtime driver carrier defined by ADR-0002 (§4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginDriver {
    Skill,
    Mcp,
    Harness,
    Sidecar,
    Wasm,
    Builtin,
}

/// Canonical plugin capability slot defined by ADR-0002 (§4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginCapabilitySlot {
    Data,
    Tools,
    Agent,
    Memory,
    Ui,
}

/// Controlled frontend UI extension slot defined by ADR-0002 (§5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UiSlot {
    ContextAction,
    FileRenderer,
    TableView,
    ChatArtifact,
    Inspector,
    StandalonePage,
}

/// Outbound network access policy for a plugin.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkPolicy {
    None,
    Allowlist,
    Unrestricted,
}

/// Runtime tier, transport, and healthcheck specification inside [`ManifestV2`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeSpec {
    pub tier: RuntimeTier,
    #[serde(default)]
    pub transport: TransportType,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub healthcheck: Option<String>,
    #[serde(
        default,
        alias = "rpcTimeoutSec",
        skip_serializing_if = "Option::is_none"
    )]
    pub rpc_timeout_sec: Option<u32>,
}

/// Vault v2 secret declaration required or optionally consumed by an extension.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VaultSecretDecl {
    pub key: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// Role, capability scope, and outbound network egress policy for an extension.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionsSpec {
    #[serde(
        default,
        alias = "requiredRole",
        skip_serializing_if = "Option::is_none"
    )]
    pub required_role: Option<String>,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default, alias = "egressDomains")]
    pub egress_domains: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub read: Vec<String>,
    #[serde(default, alias = "writeViaHitl", skip_serializing_if = "Vec::is_empty")]
    pub write_via_hitl: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<NetworkPolicy>,
}

/// Event subscription and emission declarations for an extension.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventHooksSpec {
    #[serde(default)]
    pub subscribes: Vec<String>,
    #[serde(default)]
    pub emits: Vec<String>,
}

/// Compute and lifecycle resource quotas for sidecar/container extensions.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResourceQuotaSpec {
    #[serde(default, alias = "cpuMillis", skip_serializing_if = "Option::is_none")]
    pub cpu_millis: Option<u32>,
    #[serde(default, alias = "memoryMib", skip_serializing_if = "Option::is_none")]
    pub memory_mib: Option<u32>,
    #[serde(default, alias = "maxPids", skip_serializing_if = "Option::is_none")]
    pub max_pids: Option<u32>,
    #[serde(
        default,
        alias = "idleTimeoutSec",
        skip_serializing_if = "Option::is_none"
    )]
    pub idle_timeout_sec: Option<u32>,
}

/// Canonical `fdbase-extension.json` v2 manifest descriptor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestV2 {
    #[serde(alias = "schemaVersion")]
    pub schema_version: String,
    pub id: String,
    pub slug: String,
    pub version: String,
    pub name: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<HashMap<String, String>>,
    pub license: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grade: Option<PluginGrade>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub driver: Option<PluginDriver>,
    #[serde(
        default,
        alias = "capabilitySlots",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub capability_slots: Vec<PluginCapabilitySlot>,
    #[serde(default, alias = "uiSlots", skip_serializing_if = "Vec::is_empty")]
    pub ui_slots: Vec<UiSlot>,
    pub runtime: RuntimeSpec,
    #[serde(default)]
    pub permissions: PermissionsSpec,
    #[serde(default, alias = "vaultSecrets")]
    pub vault_secrets: Vec<VaultSecretDecl>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub events: Option<EventHooksSpec>,
    #[serde(default, alias = "publicRoutes")]
    pub public_routes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resources: Option<ResourceQuotaSpec>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub tools: Vec<ToolDescriptor>,
}

impl ManifestV2 {
    /// Returns the declared [`PluginDriver`] or derives a legacy default from [`RuntimeTier`].
    #[must_use]
    pub fn effective_driver(&self) -> PluginDriver {
        if let Some(driver) = self.driver {
            return driver;
        }
        match self.runtime.tier {
            RuntimeTier::Declarative => PluginDriver::Skill,
            RuntimeTier::InProcess => PluginDriver::Builtin,
            RuntimeTier::Sidecar | RuntimeTier::Container => PluginDriver::Sidecar,
        }
    }

    /// Returns the declared [`PluginGrade`] or derives a legacy default from the effective driver.
    #[must_use]
    pub fn effective_grade(&self) -> PluginGrade {
        if let Some(grade) = self.grade {
            return grade;
        }
        match self.effective_driver() {
            PluginDriver::Skill => PluginGrade::G0,
            PluginDriver::Mcp
            | PluginDriver::Sidecar
            | PluginDriver::Wasm
            | PluginDriver::Builtin => PluginGrade::G1,
            PluginDriver::Harness => PluginGrade::G3,
        }
    }

    /// Validates all structural, identifier, SemVer, ADR-0002 constitution, SSRF egress,
    /// event anti-storm, Vault secret, public route, and resource quota invariants.
    pub fn validate(&self) -> Result<(), SdkError> {
        if self.schema_version != MANIFEST_SCHEMA_VERSION_V2 {
            return Err(SdkError::InvalidManifest(format!(
                "unsupported manifest schema_version '{}': expected '{MANIFEST_SCHEMA_VERSION_V2}'",
                self.schema_version
            )));
        }

        if !is_valid_manifest_id(&self.id) {
            return Err(SdkError::InvalidManifest(format!(
                "invalid manifest id '{}': must match ^[a-z0-9][a-z0-9._-]{{1,127}}$",
                self.id
            )));
        }

        if !is_valid_manifest_slug(&self.slug) {
            return Err(SdkError::InvalidManifest(format!(
                "invalid manifest slug '{}': must match ^[a-z][a-z0-9-]{{0,46}}[a-z0-9]$|^[a-z]$",
                self.slug
            )));
        }

        if !is_valid_semver(&self.version) {
            return Err(SdkError::InvalidManifest(format!(
                "invalid manifest version '{}': expected SemVer MAJOR.MINOR.PATCH[-prerelease][+build]",
                self.version
            )));
        }

        if self.license.trim().is_empty() {
            return Err(SdkError::InvalidManifest(
                "manifest license must not be empty".to_string(),
            ));
        }

        let has_non_empty_name = self
            .name
            .iter()
            .any(|(locale, value)| !locale.trim().is_empty() && !value.trim().is_empty());
        if !has_non_empty_name {
            return Err(SdkError::InvalidManifest(
                "manifest name must contain at least one non-empty localized entry".to_string(),
            ));
        }

        if let Some(events) = &self.events {
            for topic in &events.subscribes {
                let trimmed = topic.trim();
                if trimmed.is_empty() {
                    return Err(SdkError::InvalidManifest(
                        "events.subscribes must not contain blank entries".to_string(),
                    ));
                }
                if trimmed == "*" {
                    return Err(SdkError::InvalidManifest(
                        "events.subscribes must not use wildcard '*' (anti-event-storm policy)"
                            .to_string(),
                    ));
                }
            }
        }

        if self.permissions.network == Some(NetworkPolicy::None)
            && !self.permissions.egress_domains.is_empty()
        {
            return Err(SdkError::InvalidManifest(
                "permissions.network = 'none' forbids declaring egress_domains".to_string(),
            ));
        }

        let grade = self.effective_grade();
        let driver = self.effective_driver();

        if grade == PluginGrade::G0
            && matches!(
                driver,
                PluginDriver::Sidecar | PluginDriver::Wasm | PluginDriver::Harness
            )
        {
            return Err(SdkError::InvalidManifest(
                "grade G0 plugins cannot use executable sidecar, wasm, or harness drivers"
                    .to_string(),
            ));
        }

        if grade == PluginGrade::G1 && self.permissions.network == Some(NetworkPolicy::Unrestricted)
        {
            return Err(SdkError::InvalidManifest(
                "grade G1 plugins cannot request unrestricted network access".to_string(),
            ));
        }

        if grade == PluginGrade::G3 {
            let is_privileged = self
                .permissions
                .required_role
                .as_deref()
                .map(|r| r.trim().to_ascii_lowercase())
                .is_some_and(|r| r == "admin" || r == "owner");
            if !is_privileged {
                return Err(SdkError::InvalidManifest(
                    "grade G3 plugins require permissions.required_role to be 'admin' or 'owner'"
                        .to_string(),
                ));
            }
        }

        validate_resource_patterns("permissions.read", &self.permissions.read)?;
        validate_resource_patterns(
            "permissions.write_via_hitl",
            &self.permissions.write_via_hitl,
        )?;

        for domain in &self.permissions.egress_domains {
            validate_egress_domain(domain)?;
        }

        validate_vault_secrets(&self.vault_secrets)?;
        validate_public_routes(&self.public_routes)?;

        if let Some(resources) = &self.resources {
            validate_resources(resources)?;
        }

        Ok(())
    }
}

fn validate_resource_patterns(field: &str, patterns: &[String]) -> Result<(), SdkError> {
    for pattern in patterns {
        let trimmed = pattern.trim();
        if trimmed.is_empty() {
            return Err(SdkError::InvalidManifest(format!(
                "{field} must not contain blank entries"
            )));
        }
        if trimmed.contains("..") || trimmed.contains('\0') {
            return Err(SdkError::InvalidManifest(format!(
                "{field} entry '{pattern}' must not contain '..' traversal or NUL bytes"
            )));
        }
    }
    Ok(())
}

fn is_valid_manifest_id(id: &str) -> bool {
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

fn is_valid_semver(version: &str) -> bool {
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

fn validate_egress_domain(raw: &str) -> Result<(), SdkError> {
    if raw.is_empty() || raw != raw.trim() || raw.chars().any(char::is_whitespace) {
        return Err(SdkError::InvalidManifest(format!(
            "invalid egress domain '{raw}': must not be empty or contain whitespace"
        )));
    }
    if raw == "*" || raw == "*.*" {
        return Err(SdkError::InvalidManifest(format!(
            "invalid egress domain '{raw}': blanket wildcards are forbidden"
        )));
    }
    if raw.contains("://") || raw.contains('/') || raw.contains('\\') || raw.contains('\0') {
        return Err(SdkError::InvalidManifest(format!(
            "invalid egress domain '{raw}': must be a bare host without scheme or path"
        )));
    }

    let lower = raw.to_ascii_lowercase();
    let host = if let Some(stripped) = lower.strip_prefix("*.") {
        if stripped.contains('*') || !stripped.contains('.') {
            return Err(SdkError::InvalidManifest(format!(
                "invalid wildcard egress domain '{raw}'"
            )));
        }
        stripped
    } else if lower.contains('*') {
        return Err(SdkError::InvalidManifest(format!(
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
    {
        return Err(SdkError::InvalidManifest(format!(
            "egress domain '{raw}' targets forbidden internal or local host"
        )));
    }

    let ip_candidate = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = IpAddr::from_str(ip_candidate) {
        if is_forbidden_ip(ip) {
            return Err(SdkError::InvalidManifest(format!(
                "egress domain '{raw}' targets forbidden private, loopback, IMDS, or NAT64 IP"
            )));
        }
        return Ok(());
    }

    if host.contains(':') || host.len() > 253 {
        return Err(SdkError::InvalidManifest(format!(
            "invalid egress domain '{raw}'"
        )));
    }

    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return Err(SdkError::InvalidManifest(format!(
            "invalid egress domain '{raw}': must be a fully qualified domain"
        )));
    }
    for label in labels {
        let bytes = label.as_bytes();
        if bytes.is_empty()
            || bytes.len() > 63
            || bytes[0] == b'-'
            || bytes[bytes.len() - 1] == b'-'
            || !bytes
                .iter()
                .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(SdkError::InvalidManifest(format!(
                "invalid egress domain label in '{raw}'"
            )));
        }
    }

    Ok(())
}

fn is_forbidden_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_forbidden_ipv4(v4),
        IpAddr::V6(v6) => is_forbidden_ipv6(v6),
    }
}

fn is_forbidden_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (64..=127).contains(&octets[1]);
    let is_current_net = octets[0] == 0;
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || ip.is_documentation()
        || is_cgnat
        || is_current_net
}

fn is_forbidden_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return is_forbidden_ipv4(v4);
    }
    let segs = ip.segments();
    let is_unique_local = (segs[0] & 0xfe00) == 0xfc00;
    let is_link_local = (segs[0] & 0xffc0) == 0xfe80;
    // RFC 6052 well-known NAT64 prefix `64:ff9b::/96` and RFC 8215 local-use `64:ff9b:1::/48`
    let is_nat64_well_known = segs[0] == 0x0064
        && segs[1] == 0xff9b
        && segs[2] == 0
        && segs[3] == 0
        && segs[4] == 0
        && segs[5] == 0;
    let is_nat64_local = segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001;
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || is_unique_local
        || is_link_local
        || is_nat64_well_known
        || is_nat64_local
}

fn validate_vault_secrets(secrets: &[VaultSecretDecl]) -> Result<(), SdkError> {
    let mut seen = HashSet::with_capacity(secrets.len());
    for secret in secrets {
        let bytes = secret.key.as_bytes();
        let valid_key = !bytes.is_empty()
            && bytes.len() <= 64
            && bytes
                .iter()
                .all(|&b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'));
        if !valid_key {
            return Err(SdkError::InvalidManifest(format!(
                "invalid vault_secrets key '{}': must match ^[a-zA-Z0-9_.-]{{1,64}}$",
                secret.key
            )));
        }
        if !seen.insert(secret.key.as_str()) {
            return Err(SdkError::InvalidManifest(format!(
                "duplicate vault_secrets key '{}'",
                secret.key
            )));
        }
    }
    Ok(())
}

fn validate_public_routes(routes: &[String]) -> Result<(), SdkError> {
    if routes.len() > MAX_PUBLIC_ROUTES {
        return Err(SdkError::InvalidManifest(format!(
            "public_routes exceeds maximum of {MAX_PUBLIC_ROUTES} entries"
        )));
    }
    let mut seen = HashSet::with_capacity(routes.len());
    for route in routes {
        if !route.starts_with('/') {
            return Err(SdkError::InvalidManifest(format!(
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
            return Err(SdkError::InvalidManifest(format!(
                "public_route '{route}' contains forbidden path traversal or control characters"
            )));
        }
        if !seen.insert(route.as_str()) {
            return Err(SdkError::InvalidManifest(format!(
                "duplicate public_route '{route}'"
            )));
        }
    }
    Ok(())
}

fn validate_resources(resources: &ResourceQuotaSpec) -> Result<(), SdkError> {
    if let Some(cpu) = resources.cpu_millis
        && cpu > MAX_CPU_MILLIS
    {
        return Err(SdkError::InvalidManifest(format!(
            "resources.cpu_millis ({cpu}) exceeds maximum {MAX_CPU_MILLIS}"
        )));
    }
    if let Some(mem) = resources.memory_mib
        && mem > MAX_MEMORY_MIB
    {
        return Err(SdkError::InvalidManifest(format!(
            "resources.memory_mib ({mem}) exceeds maximum {MAX_MEMORY_MIB}"
        )));
    }
    if let Some(pids) = resources.max_pids
        && pids > MAX_PIDS
    {
        return Err(SdkError::InvalidManifest(format!(
            "resources.max_pids ({pids}) exceeds maximum {MAX_PIDS}"
        )));
    }
    if let Some(idle) = resources.idle_timeout_sec
        && idle > MAX_IDLE_TIMEOUT_SEC
    {
        return Err(SdkError::InvalidManifest(format!(
            "resources.idle_timeout_sec ({idle}) exceeds maximum {MAX_IDLE_TIMEOUT_SEC}"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn valid_manifest() -> ManifestV2 {
        let mut name = HashMap::new();
        name.insert("en".to_string(), "Feishu Connector".to_string());
        ManifestV2 {
            schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
            id: "com.fdbase.feishu-connector".to_string(),
            slug: "feishu-connector".to_string(),
            version: "1.2.3-rc.1+build.42".to_string(),
            name,
            description: None,
            license: "Apache-2.0".to_string(),
            grade: None,
            driver: None,
            capability_slots: Vec::new(),
            ui_slots: Vec::new(),
            runtime: RuntimeSpec {
                tier: RuntimeTier::Sidecar,
                transport: TransportType::ReverseWs,
                endpoint: Some("ws://127.0.0.1:9000".to_string()),
                healthcheck: Some("/healthz".to_string()),
                rpc_timeout_sec: Some(30),
            },
            permissions: PermissionsSpec {
                required_role: Some("admin".to_string()),
                scopes: vec!["kb.read".to_string()],
                egress_domains: vec!["open.feishu.cn".to_string(), "*.github.com".to_string()],
                read: Vec::new(),
                write_via_hitl: Vec::new(),
                network: None,
            },
            vault_secrets: vec![VaultSecretDecl {
                key: "FEISHU_APP_SECRET".to_string(),
                label: "App Secret".to_string(),
                required: true,
                description: Some("Feishu bot secret".to_string()),
            }],
            events: Some(EventHooksSpec {
                subscribes: vec!["channel.inbound".to_string()],
                emits: vec!["channel.outbound".to_string()],
            }),
            public_routes: vec!["/webhooks/feishu".to_string()],
            resources: Some(ResourceQuotaSpec {
                cpu_millis: Some(1000),
                memory_mib: Some(512),
                max_pids: Some(64),
                idle_timeout_sec: Some(300),
            }),
            capabilities: vec!["channel".to_string(), "tools".to_string()],
            tools: Vec::new(),
        }
    }

    #[test]
    fn valid_manifest_passes_validation_and_camel_case_deserialization()
    -> Result<(), Box<dyn std::error::Error>> {
        let manifest = valid_manifest();
        manifest.validate()?;

        let raw = json!({
            "schemaVersion": "fdbase.ext/v2",
            "id": "org.example.sync",
            "slug": "a",
            "version": "0.1.0",
            "name": { "en": "Sync" },
            "license": "MIT",
            "runtime": {
                "tier": "container",
                "transport": "streamable_http",
                "rpcTimeoutSec": 15
            },
            "permissions": {
                "requiredRole": "owner",
                "egressDomains": ["api.openai.com"]
            },
            "vaultSecrets": [
                { "key": "api.key-1", "label": "API Key", "required": true }
            ],
            "publicRoutes": ["/hook/v1"],
            "resources": {
                "cpuMillis": 2000,
                "memoryMib": 1024,
                "maxPids": 128,
                "idleTimeoutSec": 600
            }
        });
        let parsed: ManifestV2 = serde_json::from_value(raw)?;
        parsed.validate()?;
        assert_eq!(parsed.runtime.rpc_timeout_sec, Some(15));
        assert_eq!(parsed.permissions.egress_domains, vec!["api.openai.com"]);
        Ok(())
    }

    #[test]
    fn rejects_invalid_schema_id_slug_semver_license_and_name() {
        let mut m = valid_manifest();
        m.schema_version = "fdbase.ext/v1".to_string();
        assert!(matches!(m.validate(), Err(SdkError::InvalidManifest(_))));

        for bad_id in ["a", "-bad", "BadUpper", "bad/id", "bad space"] {
            let mut m = valid_manifest();
            m.id = bad_id.to_string();
            assert!(m.validate().is_err(), "expected id '{bad_id}' to fail");
        }

        for bad_slug in ["", "1abc", "abc-", "Bad", "a_b"] {
            let mut m = valid_manifest();
            m.slug = bad_slug.to_string();
            assert!(m.validate().is_err(), "expected slug '{bad_slug}' to fail");
        }

        for bad_ver in ["1.0", "01.0.0", "1.2.3-", "1.2.3+", "v1.2.3", "1.2.3-01"] {
            let mut m = valid_manifest();
            m.version = bad_ver.to_string();
            assert!(
                m.validate().is_err(),
                "expected version '{bad_ver}' to fail"
            );
        }

        let mut m = valid_manifest();
        m.license = "   ".to_string();
        assert!(m.validate().is_err());

        let mut m = valid_manifest();
        m.name.clear();
        assert!(m.validate().is_err());
    }

    #[test]
    fn rejects_event_storm_wildcard_and_blank_subscriptions() {
        let mut m = valid_manifest();
        m.events = Some(EventHooksSpec {
            subscribes: vec!["*".to_string()],
            emits: Vec::new(),
        });
        assert!(m.validate().is_err());

        let mut m = valid_manifest();
        m.events = Some(EventHooksSpec {
            subscribes: vec!["   ".to_string()],
            emits: Vec::new(),
        });
        assert!(m.validate().is_err());
    }

    #[test]
    fn rejects_unsafe_egress_domains_and_allows_valid_public_hosts() {
        let rejected = [
            "",
            "*",
            "*.*",
            "*.com",
            "https://open.feishu.cn",
            "open.feishu.cn/api",
            "open.feishu.cn ",
            "localhost",
            "svc.local",
            "db.internal",
            "metadata.google.internal",
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.5",
            "192.168.1.10",
            "169.254.169.254",
            "::1",
            "fc00::1",
            "fe80::1",
            "64:ff9b::169.254.169.254",
            "::ffff:127.0.0.1",
        ];
        for bad in rejected {
            let mut m = valid_manifest();
            m.permissions.egress_domains = vec![bad.to_string()];
            assert!(
                m.validate().is_err(),
                "expected egress domain '{bad}' to be rejected"
            );
        }

        let mut m = valid_manifest();
        m.permissions.egress_domains = vec![
            "open.feishu.cn".to_string(),
            "*.github.com".to_string(),
            "1.1.1.1".to_string(),
        ];
        assert!(m.validate().is_ok());
    }

    #[test]
    fn rejects_invalid_vault_secrets_public_routes_and_resources() {
        let mut m = valid_manifest();
        m.vault_secrets.push(VaultSecretDecl {
            key: "bad key!".to_string(),
            label: "Bad".to_string(),
            required: false,
            description: None,
        });
        assert!(m.validate().is_err());

        let mut m = valid_manifest();
        let dup = m.vault_secrets[0].clone();
        m.vault_secrets.push(dup);
        assert!(m.validate().is_err());

        let mut m = valid_manifest();
        m.public_routes = (0..=MAX_PUBLIC_ROUTES).map(|i| format!("/r/{i}")).collect();
        assert!(m.validate().is_err());

        for bad_route in [
            "no-leading-slash",
            "/a/../b",
            "/a//b",
            "/a?x=1",
            "/a#frag",
            "/a\\b",
            "/a b",
            "/a\0b",
        ] {
            let mut m = valid_manifest();
            m.public_routes = vec![bad_route.to_string()];
            assert!(
                m.validate().is_err(),
                "expected public_route '{bad_route}' to be rejected"
            );
        }

        let mut m = valid_manifest();
        m.public_routes = vec!["/hook".to_string(), "/hook".to_string()];
        assert!(m.validate().is_err());

        let mut m = valid_manifest();
        m.resources = Some(ResourceQuotaSpec {
            cpu_millis: Some(MAX_CPU_MILLIS + 1),
            ..Default::default()
        });
        assert!(m.validate().is_err());

        let mut m = valid_manifest();
        m.resources = Some(ResourceQuotaSpec {
            memory_mib: Some(MAX_MEMORY_MIB + 1),
            ..Default::default()
        });
        assert!(m.validate().is_err());

        let mut m = valid_manifest();
        m.resources = Some(ResourceQuotaSpec {
            max_pids: Some(MAX_PIDS + 1),
            ..Default::default()
        });
        assert!(m.validate().is_err());

        let mut m = valid_manifest();
        m.resources = Some(ResourceQuotaSpec {
            idle_timeout_sec: Some(MAX_IDLE_TIMEOUT_SEC + 1),
            ..Default::default()
        });
        assert!(m.validate().is_err());
    }

    #[test]
    fn constitution_fields_aliases_and_legacy_defaults() -> Result<(), Box<dyn std::error::Error>> {
        let legacy = valid_manifest();
        assert_eq!(legacy.effective_driver(), PluginDriver::Sidecar);
        assert_eq!(legacy.effective_grade(), PluginGrade::G1);
        legacy.validate()?;

        let mut decl = valid_manifest();
        decl.runtime.tier = RuntimeTier::Declarative;
        decl.permissions.egress_domains.clear();
        assert_eq!(decl.effective_driver(), PluginDriver::Skill);
        assert_eq!(decl.effective_grade(), PluginGrade::G0);
        decl.validate()?;

        let mut builtin = valid_manifest();
        builtin.runtime.tier = RuntimeTier::InProcess;
        assert_eq!(builtin.effective_driver(), PluginDriver::Builtin);
        assert_eq!(builtin.effective_grade(), PluginGrade::G1);
        builtin.validate()?;

        let raw = json!({
            "schemaVersion": "fdbase.ext/v2",
            "id": "ext.matrix-extractor",
            "slug": "ext-matrix-extractor",
            "version": "1.0.0",
            "name": { "en": "Matrix Extractor" },
            "license": "Apache-2.0",
            "grade": "g1",
            "driver": "sidecar",
            "capabilitySlots": ["data", "tools", "ui"],
            "uiSlots": ["context_action", "chat_artifact", "inspector"],
            "runtime": {
                "tier": "sidecar",
                "transport": "reverse_ws"
            },
            "permissions": {
                "read": ["fdb://<space>/file/*"],
                "writeViaHitl": ["fdb://<space>/table/*"],
                "network": "none"
            }
        });
        let parsed: ManifestV2 = serde_json::from_value(raw)?;
        parsed.validate()?;
        assert_eq!(parsed.effective_grade(), PluginGrade::G1);
        assert_eq!(parsed.effective_driver(), PluginDriver::Sidecar);
        assert_eq!(
            parsed.capability_slots,
            vec![
                PluginCapabilitySlot::Data,
                PluginCapabilitySlot::Tools,
                PluginCapabilitySlot::Ui,
            ]
        );
        assert_eq!(
            parsed.ui_slots,
            vec![
                UiSlot::ContextAction,
                UiSlot::ChatArtifact,
                UiSlot::Inspector
            ]
        );
        assert_eq!(parsed.permissions.read, vec!["fdb://<space>/file/*"]);
        assert_eq!(
            parsed.permissions.write_via_hitl,
            vec!["fdb://<space>/table/*"]
        );
        assert_eq!(parsed.permissions.network, Some(NetworkPolicy::None));
        Ok(())
    }

    #[test]
    fn constitution_invariants_reject_invalid_combinations() {
        // network: none with non-empty egress_domains
        let mut m = valid_manifest();
        m.permissions.network = Some(NetworkPolicy::None);
        assert!(m.validate().is_err());

        // G0 with executable drivers (sidecar, wasm, harness)
        for exec_driver in [
            PluginDriver::Sidecar,
            PluginDriver::Wasm,
            PluginDriver::Harness,
        ] {
            let mut m = valid_manifest();
            m.grade = Some(PluginGrade::G0);
            m.driver = Some(exec_driver);
            assert!(
                m.validate().is_err(),
                "expected G0 with driver {exec_driver:?} to be rejected"
            );
        }

        // G0 with skill or mcp driver is allowed
        for non_exec_driver in [PluginDriver::Skill, PluginDriver::Mcp] {
            let mut m = valid_manifest();
            m.grade = Some(PluginGrade::G0);
            m.driver = Some(non_exec_driver);
            assert!(
                m.validate().is_ok(),
                "expected G0 with driver {non_exec_driver:?} to pass"
            );
        }

        // G1 with network: unrestricted
        let mut m = valid_manifest();
        m.grade = Some(PluginGrade::G1);
        m.permissions.network = Some(NetworkPolicy::Unrestricted);
        assert!(m.validate().is_err());

        // G2 with network: unrestricted is allowed
        let mut m = valid_manifest();
        m.grade = Some(PluginGrade::G2);
        m.permissions.network = Some(NetworkPolicy::Unrestricted);
        assert!(m.validate().is_ok());

        // G3 without admin/owner required_role
        for bad_role in [None, Some("member"), Some("guest"), Some("   ")] {
            let mut m = valid_manifest();
            m.grade = Some(PluginGrade::G3);
            m.driver = Some(PluginDriver::Harness);
            m.permissions.required_role = bad_role.map(str::to_string);
            assert!(
                m.validate().is_err(),
                "expected G3 with required_role {bad_role:?} to be rejected"
            );
        }

        // G3 with admin or owner passes
        for good_role in ["admin", "owner"] {
            let mut m = valid_manifest();
            m.grade = Some(PluginGrade::G3);
            m.driver = Some(PluginDriver::Harness);
            m.permissions.required_role = Some(good_role.to_string());
            assert!(
                m.validate().is_ok(),
                "expected G3 with required_role '{good_role}' to pass"
            );
        }

        // Blank or '..' traversal in permissions.read and permissions.write_via_hitl
        for bad_pat in ["", "   ", "fdb://<space>/../secret", "../etc/passwd"] {
            let mut m = valid_manifest();
            m.permissions.read = vec![bad_pat.to_string()];
            assert!(
                m.validate().is_err(),
                "expected permissions.read '{bad_pat}' to be rejected"
            );

            let mut m = valid_manifest();
            m.permissions.write_via_hitl = vec![bad_pat.to_string()];
            assert!(
                m.validate().is_err(),
                "expected permissions.write_via_hitl '{bad_pat}' to be rejected"
            );
        }
    }
}
