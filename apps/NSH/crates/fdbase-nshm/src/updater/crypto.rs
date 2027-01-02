//! SemVer 2.0.0 comparison, fail-closed Ed25519 manifest signature verification,
//! URL/artifact resolution, server metadata probing, and persistent updater state.

use std::cmp::Ordering;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use ring::signature::{ED25519, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

use edge_core::compute_node::read_reqwest_body_bounded;
use edge_core::credentials::ensure_private_dir;
use edge_core::desktop_ops::{
    attach_server_auth_and_origin, build_same_origin_http_client, is_same_server_origin,
    lookup_server_bearer_async,
};
use edge_core::ipc::IpcAppState;
use edge_core::task_executor::assert_loopback_url;

use super::{
    DEFAULT_DESKTOP_UPDATE_MANIFEST_URL, DesktopUpdaterPhase, DesktopUpdaterStatus,
    MAX_SIGNATURE_BYTES, MAX_UPDATER_JSON_BYTES, UpdaterCheckRequest,
};

const UPDATER_STATE_FILENAME: &str = "updater-state.json";

/// RFC 8410 SubjectPublicKeyInfo (SPKI) DER prefix for a 32-byte Ed25519 public key.
pub(crate) const ED25519_SPKI_DER_PREFIX: [u8; 12] = [
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];
pub(crate) const PEM_PUBLIC_KEY_HEADER: &str = "-----BEGIN PUBLIC KEY-----";
pub(crate) const PEM_PUBLIC_KEY_FOOTER: &str = "-----END PUBLIC KEY-----";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PersistedUpdaterState {
    #[serde(default)]
    pub current_version: Option<String>,
    pub phase: DesktopUpdaterPhase,
    #[serde(default)]
    pub latest_version: Option<String>,
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub last_checked_at: Option<String>,
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default)]
    pub server_version: Option<String>,
    #[serde(default)]
    pub server_update_available: bool,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_manifest_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_manifest_public_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum DesktopManifestSource {
    Explicit(String),
    DefaultRemote(String),
    None,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreReleaseId {
    Num(u64),
    Alpha(String),
}

impl Ord for PreReleaseId {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Num(a), Self::Num(b)) => a.cmp(b),
            (Self::Alpha(a), Self::Alpha(b)) => a.cmp(b),
            (Self::Num(_), Self::Alpha(_)) => Ordering::Less,
            (Self::Alpha(_), Self::Num(_)) => Ordering::Greater,
        }
    }
}

impl PartialOrd for PreReleaseId {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemVer {
    major: u64,
    minor: u64,
    patch: u64,
    pre_release: Vec<PreReleaseId>,
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(
                || match (self.pre_release.is_empty(), other.pre_release.is_empty()) {
                    (true, true) => Ordering::Equal,
                    (true, false) => Ordering::Greater,
                    (false, true) => Ordering::Less,
                    (false, false) => self.pre_release.cmp(&other.pre_release),
                },
            )
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl SemVer {
    fn parse(raw: &str) -> Result<Self, String> {
        let trimmed = raw.trim();
        let trimmed = trimmed.strip_prefix('v').unwrap_or(trimmed);
        let without_build = trimmed.split('+').next().unwrap_or(trimmed);
        let (core, pre_opt) = match without_build.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (without_build, None),
        };
        let mut parts = core.split('.');
        let major = parse_semver_component(parts.next(), raw)?;
        let minor = parse_semver_component(parts.next(), raw)?;
        let patch = parse_semver_component(parts.next(), raw)?;
        if parts.next().is_some() {
            return Err(format!("invalid semver '{raw}': too many components"));
        }

        let mut pre_release = Vec::new();
        if let Some(pre_str) = pre_opt {
            if pre_str.is_empty() {
                return Err(format!("invalid semver '{raw}': empty pre-release tag"));
            }
            for ident in pre_str.split('.') {
                if ident.is_empty() {
                    return Err(format!(
                        "invalid semver '{raw}': empty pre-release identifier"
                    ));
                }
                if !ident.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                    return Err(format!(
                        "invalid semver '{raw}': invalid character in pre-release '{ident}'"
                    ));
                }
                if ident.bytes().all(|b| b.is_ascii_digit()) {
                    match ident.parse::<u64>() {
                        Ok(num) => pre_release.push(PreReleaseId::Num(num)),
                        Err(_) => pre_release.push(PreReleaseId::Alpha(ident.to_string())),
                    }
                } else {
                    pre_release.push(PreReleaseId::Alpha(ident.to_string()));
                }
            }
        }
        Ok(Self {
            major,
            minor,
            patch,
            pre_release,
        })
    }
}

fn parse_semver_component(part: Option<&str>, raw: &str) -> Result<u64, String> {
    let segment =
        part.ok_or_else(|| format!("invalid semver '{raw}': expected MAJOR.MINOR.PATCH"))?;
    if segment.is_empty() {
        return Err(format!("invalid semver '{raw}': empty numeric component"));
    }
    segment
        .parse::<u64>()
        .map_err(|_| format!("invalid semver component '{segment}' in '{raw}'"))
}

/// Returns `true` when `candidate` is strictly newer than `current` under SemVer 2.0.0 ordering.
pub fn is_newer_semver(current: &str, candidate: &str) -> Result<bool, String> {
    let cur = SemVer::parse(current)?;
    let cand = SemVer::parse(candidate)?;
    Ok(cand > cur)
}

/// Parses an Ed25519 public key from either standard RFC 8410 SPKI PEM or raw 32-byte base64.
pub fn parse_ed25519_public_key(raw: &str) -> Result<[u8; 32], String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("empty Ed25519 public key".into());
    }
    if trimmed.contains(PEM_PUBLIC_KEY_HEADER) {
        let Some(after_header) = trimmed.strip_prefix(PEM_PUBLIC_KEY_HEADER) else {
            return Err("invalid SPKI PEM: unexpected content before header".into());
        };
        let Some(body) = after_header.strip_suffix(PEM_PUBLIC_KEY_FOOTER) else {
            return Err("invalid SPKI PEM: missing or misplaced footer".into());
        };
        let compact: String = body.chars().filter(|c| !c.is_ascii_whitespace()).collect();
        if compact.is_empty() {
            return Err("invalid SPKI PEM: empty body".into());
        }
        let der = BASE64
            .decode(&compact)
            .map_err(|e| format!("invalid SPKI PEM base64: {e}"))?;
        if der.len() != 44 {
            return Err(format!(
                "invalid Ed25519 SPKI DER length: expected 44 bytes, got {}",
                der.len()
            ));
        }
        if der[..12] != ED25519_SPKI_DER_PREFIX {
            return Err("invalid Ed25519 SPKI DER prefix (expected RFC 8410 Ed25519 OID)".into());
        }
        der[12..]
            .try_into()
            .map_err(|_| "invalid Ed25519 SPKI key payload length".into())
    } else {
        let decoded = BASE64
            .decode(trimmed)
            .map_err(|e| format!("invalid base64 Ed25519 public key: {e}"))?;
        decoded
            .try_into()
            .map_err(|_| "invalid Ed25519 public key length (expected 32 bytes)".into())
    }
}

/// Fail-closed Ed25519 detached signature verification using `ring`.
pub fn verify_ed25519_signature(
    public_key_raw_or_pem: &str,
    payload: &[u8],
    signature_b64: &str,
) -> Result<(), String> {
    let pk_bytes = parse_ed25519_public_key(public_key_raw_or_pem)?;
    let sig_bytes = BASE64
        .decode(signature_b64.trim())
        .map_err(|e| format!("invalid base64 Ed25519 signature: {e}"))?;
    if sig_bytes.len() != 64 {
        return Err(format!(
            "invalid Ed25519 signature length: expected 64 bytes, got {}",
            sig_bytes.len()
        ));
    }
    UnparsedPublicKey::new(&ED25519, &pk_bytes)
        .verify(payload, &sig_bytes)
        .map_err(|_| "Ed25519 manifest signature verification failed".to_string())
}

pub(crate) fn resolve_desktop_manifest_source(
    req: &UpdaterCheckRequest,
    persisted_custom_url: Option<&str>,
) -> DesktopManifestSource {
    if let Some(explicit) = req
        .manifest_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return DesktopManifestSource::Explicit(explicit.to_string());
    }
    if let Some(custom) = persisted_custom_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return DesktopManifestSource::Explicit(custom.to_string());
    }
    if let Ok(env_val) = std::env::var("FDBASE_DESKTOP_UPDATE_MANIFEST_URL") {
        let trimmed = env_val.trim();
        let lower = trimmed.to_ascii_lowercase();
        if trimmed.is_empty() || matches!(lower.as_str(), "none" | "disabled" | "off") {
            return DesktopManifestSource::None;
        }
        return DesktopManifestSource::Explicit(trimmed.to_string());
    }
    if req
        .server_url
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        return DesktopManifestSource::None;
    }
    if is_offline_env() {
        return DesktopManifestSource::None;
    }
    DesktopManifestSource::DefaultRemote(DEFAULT_DESKTOP_UPDATE_MANIFEST_URL.to_string())
}

pub(crate) fn compute_effective_source_url(persisted_custom_url: Option<&str>) -> Option<String> {
    match resolve_desktop_manifest_source(&UpdaterCheckRequest::default(), persisted_custom_url) {
        DesktopManifestSource::Explicit(url) | DesktopManifestSource::DefaultRemote(url) => {
            Some(url)
        }
        DesktopManifestSource::None => None,
    }
}

pub(crate) fn resolve_desktop_public_key(
    req: &UpdaterCheckRequest,
    persisted_custom_key: Option<&str>,
) -> Option<String> {
    if let Some(k) = req
        .manifest_public_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(k.to_string());
    }
    if let Some(custom) = persisted_custom_key
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(custom.to_string());
    }
    for key_var in [
        "FDBASE_DESKTOP_UPDATE_PUBLIC_KEY",
        "FDBASE_UPDATE_PUBLIC_KEY",
    ] {
        if let Ok(val) = std::env::var(key_var) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

pub(crate) fn compute_has_public_key(persisted_custom_key: Option<&str>) -> bool {
    resolve_desktop_public_key(&UpdaterCheckRequest::default(), persisted_custom_key).is_some()
}

fn is_offline_env() -> bool {
    std::env::var("FDBASE_OFFLINE")
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .is_some_and(|v| matches!(v.as_str(), "1" | "true" | "yes"))
}

pub(crate) async fn fetch_detached_signature(
    client: &reqwest::Client,
    manifest_url: &str,
    header_sig: Option<String>,
) -> Result<String, String> {
    let sig_url = format!("{manifest_url}.sig");
    if let Ok(resp) = client
        .get(&sig_url)
        .header(reqwest::header::ACCEPT, "text/plain")
        .send()
        .await
        && is_same_server_origin(resp.url().as_str(), manifest_url)
        && resp.status().is_success()
        && let Ok(sig_bytes) = read_reqwest_body_bounded(resp, MAX_SIGNATURE_BYTES).await
        && let Ok(text) = String::from_utf8(sig_bytes)
    {
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    header_sig
        .ok_or_else(|| format!("missing detached Ed25519 signature at {sig_url} (fail-closed)"))
}

pub(crate) async fn probe_connected_server_meta(
    state: &Arc<IpcAppState>,
    server_id: Option<&str>,
    bearer_override: Option<&str>,
) -> (Option<String>, bool) {
    let Ok((server_url, bearer, pinned_spki)) =
        resolve_updater_server(state, server_id, None, bearer_override).await
    else {
        return (None, false);
    };
    let Ok(client) =
        build_same_origin_http_client(&server_url, pinned_spki.as_deref(), Duration::from_secs(3))
    else {
        return (None, false);
    };
    let check_url = format!("{server_url}/api/v1/updater/check");
    let Ok(resp) = attach_server_auth_and_origin(
        client
            .get(&check_url)
            .header(reqwest::header::ACCEPT, "application/json"),
        &server_url,
        bearer.as_deref(),
        None,
        true,
    )
    .send()
    .await
    else {
        return (None, false);
    };
    if !is_same_server_origin(resp.url().as_str(), &server_url) || !resp.status().is_success() {
        return (None, false);
    }
    let Ok(bytes) = read_reqwest_body_bounded(resp, MAX_UPDATER_JSON_BYTES).await else {
        return (None, false);
    };
    let Ok(body) = serde_json::from_slice::<Value>(&bytes) else {
        return (None, false);
    };
    let server_version = body
        .get("current_version")
        .or_else(|| body.get("currentVersion"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let server_update_available = body
        .get("update_available")
        .or_else(|| body.get("updateAvailable"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    (server_version, server_update_available)
}

pub(crate) fn load_persisted_state(data_dir: &Path) -> Option<PersistedUpdaterState> {
    let path = data_dir.join(UPDATER_STATE_FILENAME);
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub(crate) fn save_persisted_state(
    data_dir: &Path,
    snap: &DesktopUpdaterStatus,
) -> Result<(), String> {
    ensure_private_dir(data_dir).map_err(|e| format!("create data dir: {e}"))?;
    let persisted = PersistedUpdaterState {
        current_version: Some(snap.current_version.clone()),
        phase: snap.phase,
        latest_version: snap.latest_version.clone(),
        channel: snap.channel.clone(),
        last_checked_at: snap.last_checked_at.clone(),
        source_url: snap.source_url.clone(),
        server_version: snap.server_version.clone(),
        server_update_available: snap.server_update_available,
        message: snap.message.clone(),
        custom_manifest_url: snap.custom_manifest_url.clone(),
        custom_manifest_public_key: snap.custom_manifest_public_key.clone(),
    };
    let encoded = serde_json::to_vec_pretty(&persisted)
        .map_err(|e| format!("serialize updater state: {e}"))?;
    let path = data_dir.join(UPDATER_STATE_FILENAME);
    std::fs::write(&path, encoded).map_err(|e| format!("write updater state: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub(crate) fn sanitize_version_segment(version: &str) -> String {
    let clean: String = version
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
        .collect();
    if clean.is_empty() {
        "staged".to_string()
    } else {
        clean
    }
}

pub(crate) fn staged_artifact_filename(artifact_url: &str, bytes: &[u8]) -> &'static str {
    let url_path = Url::parse(artifact_url)
        .ok()
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_else(|| artifact_url.to_ascii_lowercase());
    if url_path.ends_with(".tar.gz")
        || url_path.ends_with(".tgz")
        || (bytes.len() >= 2 && bytes[0] == 0x1f && bytes[1] == 0x8b)
    {
        "update.tar.gz"
    } else if url_path.ends_with(".zip")
        || (bytes.len() >= 4 && bytes[..4] == [0x50, 0x4b, 0x03, 0x04])
    {
        "update.zip"
    } else {
        "update.pkg"
    }
}

pub(crate) fn origin_from_url(raw: &str) -> String {
    if let Ok(parsed) = Url::parse(raw) {
        let origin = parsed.origin().ascii_serialization();
        if !origin.is_empty() && origin != "null" {
            return origin;
        }
    }
    raw.trim_end_matches('/').to_string()
}

pub(crate) fn validate_artifact_download_url(raw: &str) -> Result<(), (&'static str, String)> {
    let parsed =
        Url::parse(raw).map_err(|e| ("INVALID_INPUT", format!("invalid artifact URL: {e}")))?;
    match parsed.scheme() {
        "https" => Ok(()),
        "http" => {
            assert_loopback_url(raw).map_err(|_| {
                (
                    "INSECURE_ORIGIN",
                    "update artifact download requires HTTPS for non-loopback hosts".to_string(),
                )
            })?;
            Ok(())
        }
        other => Err((
            "INVALID_INPUT",
            format!("unsupported artifact URL scheme '{other}'"),
        )),
    }
}

fn resolve_artifact_url(raw: &str, base_origin: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.starts_with('/') {
        format!("{}{trimmed}", base_origin.trim_end_matches('/'))
    } else {
        trimmed.to_string()
    }
}

fn matches_host_platform(artifact: &Value) -> bool {
    let Some(os) = artifact.get("os").and_then(|v| v.as_str()) else {
        return false;
    };
    let Some(arch) = artifact.get("arch").and_then(|v| v.as_str()) else {
        return false;
    };
    let os_ok = match std::env::consts::OS {
        "macos" => os.eq_ignore_ascii_case("darwin") || os.eq_ignore_ascii_case("macos"),
        other => os.eq_ignore_ascii_case(other),
    };
    let arch_ok = match std::env::consts::ARCH {
        "aarch64" => arch.eq_ignore_ascii_case("arm64") || arch.eq_ignore_ascii_case("aarch64"),
        "x86_64" => arch.eq_ignore_ascii_case("amd64") || arch.eq_ignore_ascii_case("x86_64"),
        other => arch.eq_ignore_ascii_case(other),
    };
    os_ok && arch_ok
}

fn is_archive_artifact(artifact: &Value) -> bool {
    let Some(url) = artifact.get("url").and_then(|v| v.as_str()) else {
        return false;
    };
    let lower = url.to_ascii_lowercase();
    lower.ends_with(".tar.gz") || lower.ends_with(".tgz") || lower.ends_with(".zip")
}

pub(crate) fn extract_release_artifact(
    release: &Value,
    base_origin: &str,
) -> (Option<String>, Option<String>) {
    let artifacts = release
        .get("artifacts")
        .or_else(|| release.get("manifest").and_then(|m| m.get("artifacts")))
        .and_then(|v| v.as_array());
    if let Some(arr) = artifacts
        && let Some(chosen) = arr
            .iter()
            .find(|a| matches_host_platform(a) && is_archive_artifact(a))
            .or_else(|| arr.iter().find(|a| matches_host_platform(a)))
            .or_else(|| arr.first())
    {
        let url = chosen
            .get("url")
            .and_then(|v| v.as_str())
            .map(|u| resolve_artifact_url(u, base_origin));
        let sha = chosen
            .get("sha256")
            .and_then(|v| v.as_str())
            .map(ToString::to_string);
        return (url, sha);
    }
    (
        release
            .get("artifact_url")
            .or_else(|| release.get("artifactUrl"))
            .and_then(|v| v.as_str())
            .map(|u| resolve_artifact_url(u, base_origin)),
        release
            .get("sha256")
            .or_else(|| release.get("expectedSha256"))
            .and_then(|v| v.as_str())
            .map(ToString::to_string),
    )
}

pub(crate) async fn resolve_updater_server(
    state: &Arc<IpcAppState>,
    server_id: Option<&str>,
    server_url_override: Option<&str>,
    bearer_override: Option<&str>,
) -> Result<(String, Option<String>, Option<String>), (&'static str, String)> {
    if let Some(raw_url) = server_url_override.map(str::trim).filter(|s| !s.is_empty()) {
        let base = raw_url.trim_end_matches('/').to_string();
        return Ok((base, bearer_override.map(ToString::to_string), None));
    }

    let servers = state.servers.read().await.clone();
    let target = if let Some(sid) = server_id.map(str::trim).filter(|s| !s.is_empty()) {
        servers.into_iter().find(|s| s.id == sid)
    } else {
        servers
            .iter()
            .find(|s| s.id == "local")
            .cloned()
            .or_else(|| servers.into_iter().next())
    };

    let srv = target.ok_or_else(|| {
        (
            "SERVER_NOT_FOUND",
            "no configured FDBase server found for updater check".to_string(),
        )
    })?;

    let bearer = match bearer_override.map(str::trim).filter(|s| !s.is_empty()) {
        Some(t) => Some(t.to_string()),
        None => lookup_server_bearer_async(&state.credentials, &srv.id).await,
    };

    Ok((
        srv.url.trim_end_matches('/').to_string(),
        bearer,
        srv.pinned_cert_spki_sha256,
    ))
}
