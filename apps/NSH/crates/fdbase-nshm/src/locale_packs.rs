//! Real on-disk Language Pack Plugin manager (`<app_data_dir>/plugins/locales/`).
//!
//! Manages declarative G0 language-pack plugins (`fdbase.locale.pack/v1`) as real `.json`
//! files on disk:
//! - First-run seeding of the 2 default official packs (`zh-CN.json`, `en.json`) gated by a
//!   `.seeded` marker so user-uninstalled packs are NEVER silently resurrected on restart.
//! - Strict validation of every pack (official or arbitrary third-party/community) with
//!   `O_NOFOLLOW` regular-file checks, a 2 MiB size ceiling, safe filename/id slugs, and
//!   string-only `messages` maps.
//! - Atomic `0600` installation writes and genuine `std::fs::remove_file` uninstallation with
//!   a `LAST_LOCALE_GUARD` invariant ensuring at least one language pack always remains.

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use url::{Host, Url};

use edge_core::credentials::{atomic_write_private_file, ensure_private_dir};
use edge_core::discovery::{build_loopback_http_client, default_edge_data_dir};
use edge_core::tls::build_http_client;

use crate::runtime::LiveEdgeContext;

/// Expected `schema_version` string for FDBase declarative language-pack plugins.
pub const LOCALE_PACK_SCHEMA_VERSION: &str = "fdbase.locale.pack/v1";

/// Hard size ceiling for any locale pack `.json` file or payload (2 MiB).
pub const MAX_LOCALE_PACK_BYTES: usize = 2 * 1024 * 1024;

const MAX_PLUGIN_ID_LEN: usize = 128;
const MAX_LOCALE_SLUG_LEN: usize = 64;
const MAX_LOCALE_DOWNLOAD_URL_LEN: usize = 2048;
const MAX_LOCALE_DOWNLOAD_REDIRECTS: usize = 5;
const LOCALE_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30);
const SEED_MARKER_FILENAME: &str = ".seeded";
const SEED_MARKER_CONTENT: &[u8] = b"seeded-v1\n";

const DEFAULT_ZH_CN_PACK_JSON: &str = include_str!("../../../../../plugins/locales/zh-CN.json");
const DEFAULT_EN_PACK_JSON: &str = include_str!("../../../../../plugins/locales/en.json");

static LOCALE_PACKS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn lock_locale_packs() -> std::sync::MutexGuard<'static, ()> {
    LOCALE_PACKS_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Metadata and raw declarative JSON payload for a single installed locale pack file on disk.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstalledLocalePackFile {
    /// Canonical locale identifier slug (e.g. `"zh-CN"`, `"en"`, `"fr"`).
    pub locale: String,
    /// Canonical plugin identifier (e.g. `"fdbase.locale.zh-cn"`, `"community.locale.fr"`).
    pub plugin_id: String,
    /// Absolute on-disk path of the installed `.json` language pack file.
    pub file_path: String,
    /// Size of the installed `.json` file on disk in bytes.
    pub size_bytes: u64,
    /// Raw UTF-8 JSON contents of the language pack file.
    pub raw_json: String,
}

/// Directory listing of all valid installed language pack plugins on disk.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalePacksListResponse {
    /// Managed on-disk plugin directory (`<app_data_dir>/plugins/locales`).
    pub dir: String,
    /// Every valid installed language pack discovered in `dir` (official and third-party).
    pub packs: Vec<InstalledLocalePackFile>,
}

/// Result of uninstalling a language pack plugin file from disk.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalePackUninstallResponse {
    /// Locale identifier of the language pack that was removed.
    pub removed_locale: String,
    /// Absolute on-disk path of the deleted `.json` file.
    pub removed_path: String,
    /// Number of valid installed language packs remaining on disk after removal.
    pub remaining_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ValidatedLocalePackHeader {
    plugin_id: String,
    locale: String,
}

/// Resolves the root application data directory (matching `AppStateStore`) from a live context.
pub fn resolve_app_data_dir(ctx: &LiveEdgeContext) -> PathBuf {
    if let Some(edge_dir) = ctx.state.data_dir.as_deref() {
        if edge_dir.file_name().and_then(|n| n.to_str()) == Some("edge")
            && let Some(parent) = edge_dir.parent()
            && !parent.as_os_str().is_empty()
        {
            return parent.to_path_buf();
        }
        return edge_dir.to_path_buf();
    }
    default_edge_data_dir()
}

/// Runs a blocking locale-pack filesystem operation using the live context's root data directory.
pub async fn run_for_ctx<T, F>(ctx: &LiveEdgeContext, op: F) -> Result<T, (String, String)>
where
    T: Send + 'static,
    F: FnOnce(&Path) -> Result<T, (&'static str, String)> + Send + 'static,
{
    let data_dir = resolve_app_data_dir(ctx);
    tokio::task::spawn_blocking(move || op(&data_dir))
        .await
        .map_err(|e| ("INTERNAL_ERROR".to_string(), e.to_string()))?
        .map_err(|(c, m)| (c.to_string(), m))
}

/// Returns the managed language-pack plugin directory `<app_data_dir>/plugins/locales`.
pub fn locale_packs_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("plugins").join("locales")
}

fn is_safe_plugin_id(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > MAX_PLUGIN_ID_LEN || raw.contains("..") {
        return false;
    }
    raw.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_safe_locale_slug(raw: &str) -> bool {
    if raw.is_empty()
        || raw.len() > MAX_LOCALE_SLUG_LEN
        || raw.contains("..")
        || raw.contains('/')
        || raw.contains('\\')
    {
        return false;
    }
    raw.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn require_non_empty_string<'a>(
    obj: &'a serde_json::Map<String, Value>,
    field: &str,
) -> Result<&'a str, (&'static str, String)> {
    match obj.get(field).and_then(Value::as_str) {
        Some(val) if !val.trim().is_empty() => Ok(val),
        _ => Err((
            "INVALID_LOCALE_PACK",
            format!("locale pack field '{field}' must be a non-empty string"),
        )),
    }
}

fn validate_locale_pack_json(
    raw_json: &str,
) -> Result<ValidatedLocalePackHeader, (&'static str, String)> {
    if raw_json.is_empty() {
        return Err((
            "INVALID_LOCALE_PACK",
            "locale pack JSON payload cannot be empty".to_string(),
        ));
    }
    if raw_json.len() > MAX_LOCALE_PACK_BYTES {
        return Err((
            "PAYLOAD_TOO_LARGE",
            format!(
                "locale pack exceeds {MAX_LOCALE_PACK_BYTES} byte limit ({} bytes)",
                raw_json.len()
            ),
        ));
    }
    let parsed: Value = serde_json::from_str(raw_json)
        .map_err(|e| ("INVALID_LOCALE_PACK", format!("invalid JSON: {e}")))?;
    let Some(obj) = parsed.as_object() else {
        return Err((
            "INVALID_LOCALE_PACK",
            "locale pack root must be a JSON object".to_string(),
        ));
    };

    let schema_version = require_non_empty_string(obj, "schema_version")?;
    if schema_version != LOCALE_PACK_SCHEMA_VERSION {
        return Err((
            "INVALID_LOCALE_PACK",
            format!(
                "unsupported schema_version '{schema_version}'; expected '{LOCALE_PACK_SCHEMA_VERSION}'"
            ),
        ));
    }

    let plugin_id = require_non_empty_string(obj, "id")?;
    if !is_safe_plugin_id(plugin_id) {
        return Err((
            "INVALID_LOCALE_PACK",
            format!("invalid locale pack id '{plugin_id}': allowed characters are [A-Za-z0-9._-]"),
        ));
    }

    let locale = require_non_empty_string(obj, "locale")?;
    if !is_safe_locale_slug(locale) {
        return Err((
            "INVALID_LOCALE_PACK",
            format!(
                "invalid locale slug '{locale}': allowed characters are [A-Za-z0-9_-] with no path separators"
            ),
        ));
    }

    for field in [
        "nativeName",
        "englishName",
        "scriptGlyph",
        "specimen",
        "bcp47",
    ] {
        let _ = require_non_empty_string(obj, field)?;
    }

    let Some(prefixes) = obj.get("matchPrefixes").and_then(Value::as_array) else {
        return Err((
            "INVALID_LOCALE_PACK",
            "locale pack field 'matchPrefixes' must be a string array".to_string(),
        ));
    };
    for prefix in prefixes {
        if !matches!(prefix.as_str(), Some(s) if !s.trim().is_empty()) {
            return Err((
                "INVALID_LOCALE_PACK",
                "every entry in 'matchPrefixes' must be a non-empty string".to_string(),
            ));
        }
    }

    let Some(messages) = obj.get("messages").and_then(Value::as_object) else {
        return Err((
            "INVALID_LOCALE_PACK",
            "locale pack field 'messages' must be a JSON object mapping string -> string"
                .to_string(),
        ));
    };
    for (key, value) in messages {
        if !value.is_string() {
            return Err((
                "INVALID_LOCALE_PACK",
                format!("locale pack message '{key}' must have a string value"),
            ));
        }
    }

    Ok(ValidatedLocalePackHeader {
        plugin_id: plugin_id.to_string(),
        locale: locale.to_string(),
    })
}

fn read_locale_pack_file_nofollow(path: &Path) -> Result<(String, u64), (&'static str, String)> {
    let link_meta = fs::symlink_metadata(path).map_err(|e| {
        (
            "FILE_OPEN_FAILED",
            format!("failed to stat locale pack: {e}"),
        )
    })?;
    if link_meta.file_type().is_symlink() {
        return Err((
            "SYMLINK_BLOCKED",
            format!("refusing to read symlink locale pack '{}'", path.display()),
        ));
    }
    if !link_meta.is_file() {
        return Err((
            "NOT_A_FILE",
            format!(
                "locale pack path '{}' is not a regular file",
                path.display()
            ),
        ));
    }

    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts.open(path).map_err(|e| {
        (
            "FILE_OPEN_FAILED",
            format!("failed to open locale pack: {e}"),
        )
    })?;
    let meta = file.metadata().map_err(|e| {
        (
            "FILE_STAT_FAILED",
            format!("failed to stat locale pack: {e}"),
        )
    })?;
    if !meta.is_file() {
        return Err((
            "NOT_A_FILE",
            format!(
                "locale pack path '{}' is not a regular file",
                path.display()
            ),
        ));
    }
    if meta.len() > MAX_LOCALE_PACK_BYTES as u64 {
        return Err((
            "PAYLOAD_TOO_LARGE",
            format!(
                "locale pack file exceeds {MAX_LOCALE_PACK_BYTES} byte limit ({} bytes)",
                meta.len()
            ),
        ));
    }

    let cap = MAX_LOCALE_PACK_BYTES as u64;
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_LOCALE_PACK_BYTES));
    file.take(cap + 1).read_to_end(&mut bytes).map_err(|e| {
        (
            "FILE_READ_FAILED",
            format!("failed to read locale pack: {e}"),
        )
    })?;
    if bytes.len() > MAX_LOCALE_PACK_BYTES {
        return Err((
            "PAYLOAD_TOO_LARGE",
            format!("locale pack file exceeds {MAX_LOCALE_PACK_BYTES} byte limit"),
        ));
    }
    let size_bytes = bytes.len() as u64;
    let text = String::from_utf8(bytes).map_err(|e| {
        (
            "INVALID_LOCALE_PACK",
            format!("locale pack file is not valid UTF-8: {e}"),
        )
    })?;
    Ok((text, size_bytes))
}

fn mark_seeded(dir: &Path) -> Result<(), (&'static str, String)> {
    let marker = dir.join(SEED_MARKER_FILENAME);
    if fs::symlink_metadata(&marker).is_ok() {
        return Ok(());
    }
    atomic_write_private_file(&marker, SEED_MARKER_CONTENT).map_err(|e| {
        (
            "IO_ERROR",
            format!("failed to write locale seed marker: {e}"),
        )
    })
}

fn dir_has_json_files(dir: &Path) -> Result<bool, (&'static str, String)> {
    let entries = fs::read_dir(dir)
        .map_err(|e| ("IO_ERROR", format!("failed to read locale packs dir: {e}")))?;
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            continue;
        };
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if !name_str.starts_with('.') && name_str.ends_with(".json") {
            return Ok(true);
        }
    }
    Ok(false)
}

fn ensure_seeded_locked(dir: &Path) -> Result<(), (&'static str, String)> {
    ensure_private_dir(dir).map_err(|e| {
        (
            "IO_ERROR",
            format!("failed to create locale packs dir: {e}"),
        )
    })?;
    let marker = dir.join(SEED_MARKER_FILENAME);
    if fs::symlink_metadata(&marker).is_ok() {
        return Ok(());
    }
    if dir_has_json_files(dir)? {
        mark_seeded(dir)?;
        return Ok(());
    }

    for (filename, payload) in [
        ("zh-CN.json", DEFAULT_ZH_CN_PACK_JSON),
        ("en.json", DEFAULT_EN_PACK_JSON),
    ] {
        let _ = validate_locale_pack_json(payload)?;
        let target = dir.join(filename);
        atomic_write_private_file(&target, payload.as_bytes()).map_err(|e| {
            (
                "IO_ERROR",
                format!("failed to seed default locale pack '{filename}': {e}"),
            )
        })?;
    }
    mark_seeded(dir)?;
    Ok(())
}

fn pack_sort_key(locale: &str) -> (u8, String) {
    match locale {
        "zh-CN" => (0, String::new()),
        "en" => (1, String::new()),
        other => (2, other.to_ascii_lowercase()),
    }
}

fn scan_valid_packs_locked(
    dir: &Path,
) -> Result<Vec<InstalledLocalePackFile>, (&'static str, String)> {
    let entries = fs::read_dir(dir)
        .map_err(|e| ("IO_ERROR", format!("failed to scan locale packs dir: {e}")))?;
    let mut paths = Vec::new();
    for entry_res in entries {
        let Ok(entry) = entry_res else {
            continue;
        };
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.') || !name_str.ends_with(".json") {
            continue;
        }
        paths.push(entry.path());
    }
    paths.sort();

    let mut by_locale: HashMap<String, InstalledLocalePackFile> = HashMap::new();
    for path in paths {
        let (raw_json, size_bytes) = match read_locale_pack_file_nofollow(&path) {
            Ok(pair) => pair,
            Err((code, msg)) => {
                tracing::warn!(
                    path = %path.display(),
                    code,
                    error = %msg,
                    "skipping unreadable locale pack file"
                );
                continue;
            }
        };
        let header = match validate_locale_pack_json(&raw_json) {
            Ok(h) => h,
            Err((code, msg)) => {
                tracing::warn!(
                    path = %path.display(),
                    code,
                    error = %msg,
                    "skipping invalid locale pack file"
                );
                continue;
            }
        };

        let expected_filename = format!("{}.json", header.locale);
        let is_canonical_filename = path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == expected_filename);
        let key = header.locale.to_ascii_lowercase();
        let record = InstalledLocalePackFile {
            locale: header.locale,
            plugin_id: header.plugin_id,
            file_path: path.to_string_lossy().to_string(),
            size_bytes,
            raw_json,
        };
        if !by_locale.contains_key(&key) || is_canonical_filename {
            by_locale.insert(key, record);
        }
    }

    let mut packs: Vec<InstalledLocalePackFile> = by_locale.into_values().collect();
    packs.sort_by(|a, b| {
        pack_sort_key(&a.locale)
            .cmp(&pack_sort_key(&b.locale))
            .then_with(|| a.locale.cmp(&b.locale))
    });
    Ok(packs)
}

fn install_locale_pack_json_locked(
    dir: &Path,
    raw_json: &str,
) -> Result<InstalledLocalePackFile, (&'static str, String)> {
    let header = validate_locale_pack_json(raw_json)?;
    ensure_private_dir(dir).map_err(|e| {
        (
            "IO_ERROR",
            format!("failed to create locale packs dir: {e}"),
        )
    })?;

    let target = dir.join(format!("{}.json", header.locale));
    if let Ok(meta) = fs::symlink_metadata(&target)
        && meta.file_type().is_symlink()
    {
        return Err((
            "SYMLINK_BLOCKED",
            format!("refusing to overwrite symlink '{}'", target.display()),
        ));
    }

    let bytes = raw_json.as_bytes();
    atomic_write_private_file(&target, bytes).map_err(|e| {
        (
            "IO_ERROR",
            format!("failed to write locale pack '{}': {e}", target.display()),
        )
    })?;
    mark_seeded(dir)?;

    Ok(InstalledLocalePackFile {
        locale: header.locale,
        plugin_id: header.plugin_id,
        file_path: target.to_string_lossy().to_string(),
        size_bytes: bytes.len() as u64,
        raw_json: raw_json.to_string(),
    })
}

/// Lists all valid installed language pack `.json` files in `<app_data_dir>/plugins/locales/`.
/// Runs first-run default seeding (`zh-CN.json` + `en.json`) when `.seeded` is absent and the
/// directory contains no `.json` files.
pub fn list_installed_locale_packs(
    app_data_dir: &Path,
) -> Result<LocalePacksListResponse, (&'static str, String)> {
    let _guard = lock_locale_packs();
    let dir = locale_packs_dir(app_data_dir);
    ensure_seeded_locked(&dir)?;
    let packs = scan_valid_packs_locked(&dir)?;
    Ok(LocalePacksListResponse {
        dir: dir.to_string_lossy().to_string(),
        packs,
    })
}

/// Validates a `fdbase.locale.pack/v1` JSON payload and atomically installs it into
/// `<app_data_dir>/plugins/locales/<locale>.json` (marking `.seeded`).
pub fn install_locale_pack_json(
    app_data_dir: &Path,
    raw_json: &str,
) -> Result<InstalledLocalePackFile, (&'static str, String)> {
    let _guard = lock_locale_packs();
    let dir = locale_packs_dir(app_data_dir);
    install_locale_pack_json_locked(&dir, raw_json)
}

/// Safely reads an arbitrary user-picked `.json` file (`O_NOFOLLOW`, regular file, <= 2 MiB),
/// validates it as a `fdbase.locale.pack/v1` pack, and atomically installs it into
/// `<app_data_dir>/plugins/locales/<locale>.json`.
pub fn install_locale_pack_file(
    app_data_dir: &Path,
    source_path: &str,
) -> Result<InstalledLocalePackFile, (&'static str, String)> {
    let trimmed = source_path.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(("INVALID_PATH", "invalid locale pack file path".to_string()));
    }
    let (raw_json, _size) = read_locale_pack_file_nofollow(Path::new(trimmed))?;
    let _guard = lock_locale_packs();
    let dir = locale_packs_dir(app_data_dir);
    install_locale_pack_json_locked(&dir, &raw_json)
}

/// Uninstalls an installed language pack by `locale` or `plugin_id`, genuinely removing its
/// `.json` file from disk while enforcing `LAST_LOCALE_GUARD` when only one pack remains.
pub fn uninstall_locale_pack(
    app_data_dir: &Path,
    locale_or_plugin_id: &str,
) -> Result<LocalePackUninstallResponse, (&'static str, String)> {
    let query = locale_or_plugin_id.trim();
    if query.is_empty() {
        return Err((
            "INVALID_INPUT",
            "locale or plugin id cannot be empty".to_string(),
        ));
    }

    let _guard = lock_locale_packs();
    let dir = locale_packs_dir(app_data_dir);
    ensure_seeded_locked(&dir)?;
    let packs = scan_valid_packs_locked(&dir)?;

    let target = packs
        .iter()
        .find(|p| p.locale == query || p.plugin_id == query)
        .or_else(|| {
            packs.iter().find(|p| {
                p.locale.eq_ignore_ascii_case(query) || p.plugin_id.eq_ignore_ascii_case(query)
            })
        })
        .ok_or_else(|| {
            (
                "LOCALE_PACK_NOT_FOUND",
                format!("installed locale pack '{query}' not found"),
            )
        })?;

    if packs.len() <= 1 {
        return Err((
            "LAST_LOCALE_GUARD",
            "LAST_LOCALE_GUARD: at least one interface language pack must remain installed"
                .to_string(),
        ));
    }

    let target_path = PathBuf::from(&target.file_path);
    fs::remove_file(&target_path).map_err(|e| {
        (
            "IO_ERROR",
            format!(
                "failed to remove locale pack file '{}': {e}",
                target_path.display()
            ),
        )
    })?;
    mark_seeded(&dir)?;

    let remaining_count = u32::try_from(packs.len().saturating_sub(1)).unwrap_or(u32::MAX);
    Ok(LocalePackUninstallResponse {
        removed_locale: target.locale.clone(),
        removed_path: target.file_path.clone(),
        remaining_count,
    })
}

fn lp_err(code: &'static str, msg: impl Into<String>) -> (&'static str, String) {
    (code, msg.into())
}

fn validate_locale_pack_download_url(raw_url: &str) -> Result<(Url, bool), (&'static str, String)> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_LOCALE_DOWNLOAD_URL_LEN
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err(lp_err("INSECURE_URL", "INSECURE_URL: invalid URL"));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|e| lp_err("INSECURE_URL", format!("INSECURE_URL: invalid URL: {e}")))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(lp_err("INSECURE_URL", "INSECURE_URL: credentials in URL"));
    }
    match parsed.scheme() {
        "https" if parsed.host().is_some() => Ok((parsed, false)),
        "http" => {
            let is_loopback = matches!(parsed.host(), Some(Host::Domain(d)) if d.eq_ignore_ascii_case("localhost"))
                || matches!(parsed.host(), Some(Host::Ipv4(ip)) if ip == Ipv4Addr::LOCALHOST)
                || matches!(parsed.host(), Some(Host::Ipv6(ip)) if ip == Ipv6Addr::LOCALHOST);
            if is_loopback {
                Ok((parsed, true))
            } else {
                Err(lp_err(
                    "INSECURE_URL",
                    format!("INSECURE_URL: non-loopback http:// URL '{trimmed}' is forbidden"),
                ))
            }
        }
        scheme => Err(lp_err(
            "INSECURE_URL",
            format!("INSECURE_URL: unsupported scheme '{scheme}'"),
        )),
    }
}

fn normalize_expected_sha256(
    expected_sha256: Option<&str>,
) -> Result<Option<String>, (&'static str, String)> {
    let Some(trimmed) = expected_sha256.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(lp_err(
            "SHA256_MISMATCH",
            format!("SHA256_MISMATCH: expected 64-char hex digest, got '{trimmed}'"),
        ));
    }
    Ok(Some(trimmed.to_ascii_lowercase()))
}

async fn read_bounded_locale_response(
    mut resp: reqwest::Response,
) -> Result<Vec<u8>, (&'static str, String)> {
    if let Some(cl) = resp.content_length()
        && cl > MAX_LOCALE_PACK_BYTES as u64
    {
        return Err(lp_err(
            "PACK_TOO_LARGE",
            format!("PACK_TOO_LARGE: exceeds {MAX_LOCALE_PACK_BYTES} bytes ({cl})"),
        ));
    }
    let cap = resp
        .content_length()
        .and_then(|n| usize::try_from(n).ok())
        .map_or(0, |n| n.min(MAX_LOCALE_PACK_BYTES).min(64 * 1024));
    let mut bytes = Vec::with_capacity(cap);
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| lp_err("DOWNLOAD_FAILED", format!("stream error: {e}")))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_LOCALE_PACK_BYTES {
            return Err(lp_err(
                "PACK_TOO_LARGE",
                format!("PACK_TOO_LARGE: exceeds {MAX_LOCALE_PACK_BYTES} bytes"),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn select_download_client(
    is_loopback_http: bool,
) -> Result<reqwest::Client, (&'static str, String)> {
    if is_loopback_http {
        build_loopback_http_client(LOCALE_DOWNLOAD_TIMEOUT)
            .map_err(|e| lp_err("DOWNLOAD_FAILED", format!("loopback client error: {e}")))
    } else {
        build_http_client(None, LOCALE_DOWNLOAD_TIMEOUT, true)
            .map_err(|e| lp_err("DOWNLOAD_FAILED", format!("HTTPS client error: {e}")))
    }
}

/// Downloads a `fdbase.locale.pack/v1` JSON file from an `https://` (or loopback `http://`) URL,
/// enforces the 2 MiB ceiling and optional SHA-256 digest before touching disk, validates the
/// schema/slug/messages, and atomically writes `0600` to `<app_data_dir>/plugins/locales/<locale>.json`.
pub async fn install_locale_pack_from_url(
    app_data_dir: &Path,
    url: &str,
    expected_sha256: Option<&str>,
    client_override: Option<&reqwest::Client>,
) -> Result<InstalledLocalePackFile, (&'static str, String)> {
    let (mut current_url, mut is_loopback_http) = validate_locale_pack_download_url(url)?;
    let initial_was_https = !is_loopback_http;
    let expected_hex = normalize_expected_sha256(expected_sha256)?;

    let mut response = None;
    for hop in 0..=MAX_LOCALE_DOWNLOAD_REDIRECTS {
        let owned_client;
        let client = match client_override {
            Some(c) => c,
            None => {
                owned_client = select_download_client(is_loopback_http)?;
                &owned_client
            }
        };
        let resp = client
            .get(current_url.clone())
            .header(reqwest::header::ACCEPT, "application/json")
            .send()
            .await
            .map_err(|e| lp_err("DOWNLOAD_FAILED", format!("fetch '{current_url}': {e}")))?;

        if resp.status().is_redirection() {
            if hop == MAX_LOCALE_DOWNLOAD_REDIRECTS {
                return Err(lp_err("DOWNLOAD_FAILED", "too many redirects"));
            }
            let loc = resp
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| lp_err("DOWNLOAD_FAILED", "redirect missing Location"))?;
            let resolved = current_url
                .join(loc)
                .map_err(|e| lp_err("INSECURE_URL", format!("INSECURE_URL: bad redirect: {e}")))?;
            let (next_url, next_is_loopback) =
                validate_locale_pack_download_url(resolved.as_str())?;
            if initial_was_https && next_is_loopback {
                return Err(lp_err(
                    "INSECURE_URL",
                    format!("INSECURE_URL: refusing HTTPS downgrade to '{next_url}'"),
                ));
            }
            current_url = next_url;
            is_loopback_http = next_is_loopback;
            continue;
        }
        if !resp.status().is_success() {
            return Err(lp_err("DOWNLOAD_FAILED", format!("HTTP {}", resp.status())));
        }
        response = Some(resp);
        break;
    }

    let resp = response.ok_or_else(|| lp_err("DOWNLOAD_FAILED", "missing HTTP response"))?;
    let bytes = read_bounded_locale_response(resp).await?;

    let actual_sha256 = hex::encode(Sha256::digest(&bytes));
    if let Some(expected) = expected_hex.as_deref()
        && !actual_sha256.eq_ignore_ascii_case(expected)
    {
        return Err(lp_err(
            "SHA256_MISMATCH",
            format!("SHA256_MISMATCH: expected {expected}, got {actual_sha256}"),
        ));
    }

    let raw_json = String::from_utf8(bytes)
        .map_err(|e| lp_err("INVALID_LOCALE_PACK", format!("non-UTF-8 pack: {e}")))?;
    let data_dir = app_data_dir.to_path_buf();
    tokio::task::spawn_blocking(move || install_locale_pack_json(&data_dir, &raw_json))
        .await
        .map_err(|e| lp_err("INTERNAL_ERROR", e.to_string()))?
}

/// Lists installed locale packs using a live edge context.
pub async fn list_for_ctx(
    ctx: Arc<LiveEdgeContext>,
) -> Result<LocalePacksListResponse, (String, String)> {
    run_for_ctx(&ctx, list_installed_locale_packs).await
}

/// Installs a locale pack from raw JSON using a live edge context.
pub async fn install_json_for_ctx(
    ctx: Arc<LiveEdgeContext>,
    raw_json: String,
) -> Result<InstalledLocalePackFile, (String, String)> {
    run_for_ctx(&ctx, move |dir| install_locale_pack_json(dir, &raw_json)).await
}

/// Installs a locale pack from a local file path using a live edge context.
pub async fn install_file_for_ctx(
    ctx: Arc<LiveEdgeContext>,
    source_path: String,
) -> Result<InstalledLocalePackFile, (String, String)> {
    run_for_ctx(&ctx, move |dir| install_locale_pack_file(dir, &source_path)).await
}

/// Downloads and installs a remote locale pack URL using a live edge context.
pub async fn install_url_for_ctx(
    ctx: Arc<LiveEdgeContext>,
    url: String,
    expected_sha256: Option<String>,
) -> Result<InstalledLocalePackFile, (String, String)> {
    let data_dir = resolve_app_data_dir(&ctx);
    install_locale_pack_from_url(&data_dir, &url, expected_sha256.as_deref(), None)
        .await
        .map_err(|(c, m)| (c.to_string(), m))
}

/// Uninstalls a locale pack using a live edge context.
pub async fn uninstall_for_ctx(
    ctx: Arc<LiveEdgeContext>,
    locale_or_plugin_id: String,
) -> Result<LocalePackUninstallResponse, (String, String)> {
    run_for_ctx(&ctx, move |dir| {
        uninstall_locale_pack(dir, &locale_or_plugin_id)
    })
    .await
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn make_pack_json(locale: &str, plugin_id: &str, native_name: &str) -> String {
        serde_json::json!({
            "schema_version": LOCALE_PACK_SCHEMA_VERSION,
            "id": plugin_id,
            "locale": locale,
            "version": "1.0.0",
            "nativeName": native_name,
            "englishName": native_name,
            "scriptGlyph": "Fr",
            "specimen": "Bonjour, le monde",
            "bcp47": locale,
            "matchPrefixes": [locale.to_ascii_lowercase()],
            "messages": {
                "common.save": "Enregistrer",
                "common.cancel": "Annuler"
            }
        })
        .to_string()
    }

    #[test]
    fn first_run_seeding_writes_zh_cn_and_en_and_creates_marker() {
        let dir = tempdir().expect("tempdir");
        let list = list_installed_locale_packs(dir.path()).expect("seed and list");
        let locales_dir = locale_packs_dir(dir.path());

        assert_eq!(list.dir, locales_dir.to_string_lossy());
        let locales: Vec<&str> = list.packs.iter().map(|p| p.locale.as_str()).collect();
        assert_eq!(locales, vec!["zh-CN", "en"]);
        assert!(locales_dir.join("zh-CN.json").is_file());
        assert!(locales_dir.join("en.json").is_file());
        assert!(locales_dir.join(SEED_MARKER_FILENAME).is_file());
        assert_eq!(list.packs[0].plugin_id, "fdbase.locale.zh-cn");
        assert_eq!(list.packs[1].plugin_id, "fdbase.locale.en");
        assert!(list.packs[0].size_bytes > 1_000);
        assert!(list.packs[1].size_bytes > 1_000);
    }

    #[test]
    fn install_third_party_pack_via_json_and_file_and_list_from_disk() {
        let dir = tempdir().expect("tempdir");
        let _ = list_installed_locale_packs(dir.path()).expect("initial seed");

        let fr_json = make_pack_json("fr", "community.locale.fr", "Français");
        let installed_fr = install_locale_pack_json(dir.path(), &fr_json).expect("install fr");
        assert_eq!(installed_fr.locale, "fr");
        assert_eq!(installed_fr.plugin_id, "community.locale.fr");
        assert!(Path::new(&installed_fr.file_path).is_file());
        assert_eq!(installed_fr.size_bytes, fr_json.len() as u64);

        // Install another community pack from an external file path.
        let external_dir = tempdir().expect("external dir");
        let de_source = external_dir.path().join("my-custom-german.json");
        let de_json = make_pack_json("de", "community.locale.de", "Deutsch");
        fs::write(&de_source, &de_json).expect("write de source");

        let installed_de = install_locale_pack_file(dir.path(), &de_source.to_string_lossy())
            .expect("install de file");
        assert_eq!(installed_de.locale, "de");
        assert_eq!(installed_de.plugin_id, "community.locale.de");
        assert!(locale_packs_dir(dir.path()).join("de.json").is_file());

        let reloaded = list_installed_locale_packs(dir.path()).expect("reload list");
        let locales: Vec<&str> = reloaded.packs.iter().map(|p| p.locale.as_str()).collect();
        assert_eq!(locales, vec!["zh-CN", "en", "de", "fr"]);
    }

    #[test]
    fn uninstall_removes_files_from_disk_and_never_reseeds_defaults() {
        let dir = tempdir().expect("tempdir");
        let _ = list_installed_locale_packs(dir.path()).expect("seed");

        // Install a third-party pack so we can uninstall BOTH official zh-CN and en.
        let fr_json = make_pack_json("fr", "community.locale.fr", "Français");
        install_locale_pack_json(dir.path(), &fr_json).expect("install fr");

        let locales_dir = locale_packs_dir(dir.path());
        let rm_zh = uninstall_locale_pack(dir.path(), "zh-CN").expect("uninstall zh-CN");
        assert_eq!(rm_zh.removed_locale, "zh-CN");
        assert_eq!(rm_zh.remaining_count, 2);
        assert!(!locales_dir.join("zh-CN.json").exists());

        // Uninstall `en` using its plugin_id to verify both lookup keys work.
        let rm_en = uninstall_locale_pack(dir.path(), "fdbase.locale.en").expect("uninstall en");
        assert_eq!(rm_en.removed_locale, "en");
        assert_eq!(rm_en.remaining_count, 1);
        assert!(!locales_dir.join("en.json").exists());

        // Reloading must NEVER re-seed zh-CN.json or en.json because `.seeded` exists.
        let reloaded = list_installed_locale_packs(dir.path()).expect("reload after uninstall");
        let locales: Vec<&str> = reloaded.packs.iter().map(|p| p.locale.as_str()).collect();
        assert_eq!(locales, vec!["fr"]);
        assert!(!locales_dir.join("zh-CN.json").exists());
        assert!(!locales_dir.join("en.json").exists());

        // Enforcing LAST_LOCALE_GUARD when only 1 pack remains.
        let err = uninstall_locale_pack(dir.path(), "fr").unwrap_err();
        assert_eq!(err.0, "LAST_LOCALE_GUARD");
        assert_eq!(
            err.1,
            "LAST_LOCALE_GUARD: at least one interface language pack must remain installed"
        );
        assert!(locales_dir.join("fr.json").is_file());
    }

    #[test]
    fn validation_rejects_traversal_invalid_schema_oversized_and_non_string_messages() {
        let dir = tempdir().expect("tempdir");

        // 1. Path traversal in locale slug.
        let traversal = make_pack_json("../evil", "community.locale.evil", "Evil");
        let err = install_locale_pack_json(dir.path(), &traversal).unwrap_err();
        assert_eq!(err.0, "INVALID_LOCALE_PACK");

        let slash_locale = make_pack_json("foo/bar", "community.locale.slash", "Slash");
        assert_eq!(
            install_locale_pack_json(dir.path(), &slash_locale)
                .unwrap_err()
                .0,
            "INVALID_LOCALE_PACK"
        );

        let bad_id = make_pack_json("fr", "bad/id", "Français");
        assert_eq!(
            install_locale_pack_json(dir.path(), &bad_id).unwrap_err().0,
            "INVALID_LOCALE_PACK"
        );

        // 2. Wrong schema_version.
        let bad_schema = serde_json::json!({
            "schema_version": "fdbase.locale.pack/v99",
            "id": "community.locale.fr",
            "locale": "fr",
            "nativeName": "Français",
            "englishName": "French",
            "scriptGlyph": "Fr",
            "specimen": "Bonjour",
            "bcp47": "fr-FR",
            "matchPrefixes": ["fr"],
            "messages": { "common.save": "Enregistrer" }
        })
        .to_string();
        assert_eq!(
            install_locale_pack_json(dir.path(), &bad_schema)
                .unwrap_err()
                .0,
            "INVALID_LOCALE_PACK"
        );

        // 3. Non-string message values.
        let non_string_msg = serde_json::json!({
            "schema_version": LOCALE_PACK_SCHEMA_VERSION,
            "id": "community.locale.fr",
            "locale": "fr",
            "nativeName": "Français",
            "englishName": "French",
            "scriptGlyph": "Fr",
            "specimen": "Bonjour",
            "bcp47": "fr-FR",
            "matchPrefixes": ["fr"],
            "messages": { "common.save": 42 }
        })
        .to_string();
        assert_eq!(
            install_locale_pack_json(dir.path(), &non_string_msg)
                .unwrap_err()
                .0,
            "INVALID_LOCALE_PACK"
        );

        // 4. Oversized payload (> 2 MiB).
        let huge_val = "a".repeat(MAX_LOCALE_PACK_BYTES + 128);
        let oversized = serde_json::json!({
            "schema_version": LOCALE_PACK_SCHEMA_VERSION,
            "id": "community.locale.big",
            "locale": "big",
            "nativeName": "Big",
            "englishName": "Big",
            "scriptGlyph": "Bg",
            "specimen": "Big",
            "bcp47": "en",
            "matchPrefixes": ["en"],
            "messages": { "huge": huge_val }
        })
        .to_string();
        assert_eq!(
            install_locale_pack_json(dir.path(), &oversized)
                .unwrap_err()
                .0,
            "PAYLOAD_TOO_LARGE"
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_on_install_file_and_skips_symlink_in_directory() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().expect("tempdir");
        let ext = tempdir().expect("external");
        let real_file = ext.path().join("real-fr.json");
        let link_file = ext.path().join("link-fr.json");
        let fr_json = make_pack_json("fr", "community.locale.fr", "Français");
        fs::write(&real_file, &fr_json).expect("write real");
        symlink(&real_file, &link_file).expect("symlink");

        let err = install_locale_pack_file(dir.path(), &link_file.to_string_lossy()).unwrap_err();
        assert_eq!(err.0, "SYMLINK_BLOCKED");

        // Symlink dropped directly into plugins/locales must be skipped during listing.
        let _ = list_installed_locale_packs(dir.path()).expect("seed");
        let dir_link = locale_packs_dir(dir.path()).join("fr.json");
        symlink(&real_file, &dir_link).expect("dir symlink");
        let list = list_installed_locale_packs(dir.path()).expect("list");
        assert!(list.packs.iter().all(|p| p.locale != "fr"));
    }

    async fn spawn_locale_test_server(
        ja_bytes: Vec<u8>,
    ) -> (std::net::SocketAddr, tokio::task::JoinHandle<()>) {
        use axum::Router;
        use axum::body::Body;
        use axum::http::{StatusCode, header};
        use axum::response::IntoResponse;
        use axum::routing::get;

        let ja_payload = Arc::new(ja_bytes);
        let ja_for_route = ja_payload.clone();
        let app = Router::new()
            .route(
                "/ja.json",
                get(move || {
                    let body = ja_for_route.clone();
                    async move {
                        (
                            [(header::CONTENT_TYPE, "application/json")],
                            (*body).clone(),
                        )
                    }
                }),
            )
            .route(
                "/redirect-ja",
                get(|| async {
                    (
                        StatusCode::FOUND,
                        [(header::LOCATION, "/ja.json")],
                        String::new(),
                    )
                }),
            )
            .route(
                "/oversized.json",
                get(|| async {
                    let big = vec![b'x'; MAX_LOCALE_PACK_BYTES + 1024];
                    ([(header::CONTENT_TYPE, "application/json")], big)
                }),
            )
            .route(
                "/oversized-stream.json",
                get(|| async {
                    let chunk = vec![b'a'; 512 * 1024];
                    let stream = futures_util::stream::iter(
                        (0..5).map(move |_| Ok::<Vec<u8>, std::io::Error>(chunk.clone())),
                    );
                    (
                        [(header::CONTENT_TYPE, "application/json")],
                        Body::from_stream(stream),
                    )
                        .into_response()
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ephemeral 127.0.0.1:0");
        let addr = listener.local_addr().expect("local_addr");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (addr, handle)
    }

    fn read_repo_ja_json_bytes() -> Vec<u8> {
        let path =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../plugins/locales/ja.json");
        fs::read(&path).expect("read plugins/locales/ja.json from repo")
    }

    #[tokio::test]
    async fn install_from_url_valid_sha256_writes_lists_and_uninstalls_ja_pack() {
        let ja_bytes = read_repo_ja_json_bytes();
        let ja_sha256 = hex::encode(Sha256::digest(&ja_bytes));
        let (addr, server_handle) = spawn_locale_test_server(ja_bytes.clone()).await;

        let dir = tempdir().expect("tempdir");
        // Seed defaults first (`zh-CN`, `en`), then install `ja` over HTTP from loopback server.
        let initial = list_installed_locale_packs(dir.path()).expect("initial seed");
        assert_eq!(initial.packs.len(), 2);

        let url = format!("http://{addr}/ja.json");
        // Use uppercase SHA-256 to verify case-insensitive matching.
        let installed = install_locale_pack_from_url(
            dir.path(),
            &url,
            Some(&ja_sha256.to_ascii_uppercase()),
            None,
        )
        .await
        .expect("install ja from url");
        assert_eq!(installed.locale, "ja");
        assert_eq!(installed.plugin_id, "fdbase.locale.ja");
        assert_eq!(installed.size_bytes, ja_bytes.len() as u64);

        let locales_dir = locale_packs_dir(dir.path());
        assert!(locales_dir.join("ja.json").is_file());
        assert!(locales_dir.join(SEED_MARKER_FILENAME).is_file());

        // Listed by locale_packs_list.
        let listed = list_installed_locale_packs(dir.path()).expect("list after install");
        let locales: Vec<&str> = listed.packs.iter().map(|p| p.locale.as_str()).collect();
        assert_eq!(locales, vec!["zh-CN", "en", "ja"]);

        // Redirect follow also works cleanly on loopback.
        let redirect_url = format!("http://{addr}/redirect-ja");
        let reinstalled =
            install_locale_pack_from_url(dir.path(), &redirect_url, Some(&ja_sha256), None)
                .await
                .expect("install ja via redirect");
        assert_eq!(reinstalled.locale, "ja");

        // Uninstalled by locale_pack_uninstall.
        let removed = uninstall_locale_pack(dir.path(), "ja").expect("uninstall ja");
        assert_eq!(removed.removed_locale, "ja");
        assert_eq!(removed.remaining_count, 2);
        assert!(!locales_dir.join("ja.json").exists());

        let after_rm = list_installed_locale_packs(dir.path()).expect("list after uninstall");
        let locales_after: Vec<&str> = after_rm.packs.iter().map(|p| p.locale.as_str()).collect();
        assert_eq!(locales_after, vec!["zh-CN", "en"]);

        server_handle.abort();
    }

    #[tokio::test]
    async fn install_from_url_rejects_wrong_sha256_without_touching_disk() {
        let ja_bytes = read_repo_ja_json_bytes();
        let actual_sha = hex::encode(Sha256::digest(&ja_bytes));
        let (addr, server_handle) = spawn_locale_test_server(ja_bytes).await;

        let dir = tempdir().expect("tempdir");
        let wrong_sha = "0".repeat(64);
        let url = format!("http://{addr}/ja.json");
        let err = install_locale_pack_from_url(dir.path(), &url, Some(&wrong_sha), None)
            .await
            .unwrap_err();
        assert_eq!(err.0, "SHA256_MISMATCH");
        assert!(err.1.contains(&wrong_sha), "got: {}", err.1);
        assert!(err.1.contains(&actual_sha), "got: {}", err.1);
        assert!(!locale_packs_dir(dir.path()).join("ja.json").exists());
        assert!(!locale_packs_dir(dir.path()).exists());

        server_handle.abort();
    }

    #[tokio::test]
    async fn install_from_url_rejects_insecure_non_loopback_http_and_bad_schemes() {
        let dir = tempdir().expect("tempdir");
        for bad_url in [
            "http://example.com/ja.json",
            "http://192.168.1.50/ja.json",
            "file:///etc/passwd",
            "ftp://github.com/fdbase/fdbase/raw/main/plugins/locales/ja.json",
            "https://user:pass@github.com/fdbase/fdbase/raw/main/plugins/locales/ja.json",
        ] {
            let err = install_locale_pack_from_url(dir.path(), bad_url, None, None)
                .await
                .unwrap_err();
            assert_eq!(err.0, "INSECURE_URL", "url: {bad_url}, err: {:?}", err);
        }
        assert!(!locale_packs_dir(dir.path()).exists());
    }

    #[tokio::test]
    async fn install_from_url_rejects_oversized_response_both_known_and_chunked() {
        let ja_bytes = read_repo_ja_json_bytes();
        let (addr, server_handle) = spawn_locale_test_server(ja_bytes).await;
        let dir = tempdir().expect("tempdir");

        let url_cl = format!("http://{addr}/oversized.json");
        let err_cl = install_locale_pack_from_url(dir.path(), &url_cl, None, None)
            .await
            .unwrap_err();
        assert_eq!(err_cl.0, "PACK_TOO_LARGE", "err: {:?}", err_cl);

        let url_stream = format!("http://{addr}/oversized-stream.json");
        let err_stream = install_locale_pack_from_url(dir.path(), &url_stream, None, None)
            .await
            .unwrap_err();
        assert_eq!(err_stream.0, "PACK_TOO_LARGE", "err: {:?}", err_stream);
        assert!(!locale_packs_dir(dir.path()).exists());

        server_handle.abort();
    }
}
