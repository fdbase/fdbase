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
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use edge_core::credentials::{atomic_write_private_file, ensure_private_dir};
use edge_core::discovery::default_edge_data_dir;

use crate::runtime::LiveEdgeContext;

/// Expected `schema_version` string for FDBase declarative language-pack plugins.
pub const LOCALE_PACK_SCHEMA_VERSION: &str = "fdbase.locale.pack/v1";

/// Hard size ceiling for any locale pack `.json` file or payload (2 MiB).
pub const MAX_LOCALE_PACK_BYTES: usize = 2 * 1024 * 1024;

const MAX_PLUGIN_ID_LEN: usize = 128;
const MAX_LOCALE_SLUG_LEN: usize = 64;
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
}
