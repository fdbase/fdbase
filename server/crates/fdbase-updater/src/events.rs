//! Read-only ADR-0010 `updater.*` lifecycle event observer hub and payload sanitizers.
//!
//! Keeps `fdbase-updater` strictly decoupled from `fdbase-core` and all L3 crates while
//! ensuring every emitted `updater.*` event is scrubbed of credentials, bearer tokens,
//! private keys, query secrets, and sensitive absolute filesystem paths.

use std::sync::{Arc, Mutex};

use fdbase_proto::dto::events::{SystemEvent, UPDATER_TARGET_SERVER};
use fdbase_proto::dto::updater::{UPDATE_STATUS_AVAILABLE, UpdateCheckResponse};
use fdbase_proto::{AppError, LockExt};

/// Maximum character length for `updater.available.notes_summary`.
pub const MAX_NOTES_SUMMARY_CHARS: usize = 280;
/// Maximum character length for sanitized error / rollback reasons in `updater.*` events.
pub const MAX_EVENT_MESSAGE_CHARS: usize = 240;
/// Maximum character length for `updater.rolled_back.backup_ref` filename/id.
pub const MAX_BACKUP_REF_CHARS: usize = 120;

/// Read-only observer receiving sanitized ADR-0010 `updater.*` lifecycle events.
///
/// Implemented in L4 (`fdbase-server`) to bridge updater transitions onto `EventBus` without
/// introducing any dependency from `fdbase-updater` to `fdbase-core`.
pub trait UpdaterEventObserver: Send + Sync + std::fmt::Debug {
    fn on_event(&self, event: SystemEvent);
}

/// Thread-safe, cloneable handle for attaching an [`UpdaterEventObserver`] and publishing
/// sanitized read-only `updater.*` events.
#[derive(Debug, Clone, Default)]
pub struct UpdaterEventHub {
    observer: Arc<Mutex<Option<Arc<dyn UpdaterEventObserver>>>>,
}

impl UpdaterEventHub {
    /// Creates a new hub with no observer attached.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Attaches or replaces the active observer.
    pub fn set_observer(&self, observer: Arc<dyn UpdaterEventObserver>) {
        *self.observer.locked() = Some(observer);
    }

    /// Detaches any active observer.
    pub fn clear_observer(&self) {
        *self.observer.locked() = None;
    }

    /// Publishes an event to the currently attached observer, if any.
    pub fn emit(&self, event: SystemEvent) {
        let observer = self.observer.locked().clone();
        if let Some(obs) = observer {
            obs.on_event(event);
        }
    }
}

/// Classifies an [`AppError`] into a stable, concise machine-readable `updater.failed.error_code`.
#[must_use]
pub fn classify_updater_error_code(err: &AppError) -> &'static str {
    match err {
        AppError::Forbidden(msg) => {
            let lower = msg.to_ascii_lowercase();
            if lower.contains("revoked") {
                "key_revoked"
            } else if lower.contains("expired") {
                "manifest_expired"
            } else if lower.contains("rollback") || lower.contains("seq") {
                "seq_rollback"
            } else if lower.contains("sha-256")
                || lower.contains("sha256")
                || lower.contains("digest")
                || lower.contains("checksum")
            {
                "checksum_mismatch"
            } else if lower.contains("signature") || lower.contains("ed25519") {
                "signature_invalid"
            } else {
                "forbidden"
            }
        }
        AppError::BadRequest(msg) => {
            let lower = msg.to_ascii_lowercase();
            if lower.contains("sha-256")
                || lower.contains("sha256")
                || lower.contains("digest")
                || lower.contains("checksum")
            {
                "checksum_mismatch"
            } else if lower.contains("signature") || lower.contains("ed25519") {
                "signature_invalid"
            } else {
                "bad_request"
            }
        }
        AppError::Config(_) => "config_error",
        AppError::Unauthorized(_) => "unauthorized",
        AppError::NotFound(_) => "not_found",
        AppError::Conflict(_) => "conflict",
        AppError::RateLimited(_) => "rate_limited",
        AppError::Internal(msg) => {
            let lower = msg.to_ascii_lowercase();
            if lower.contains("rollback") {
                "rollback_failed"
            } else if lower.contains("download") {
                "download_failed"
            } else if lower.contains("http") {
                "http_error"
            } else {
                "internal_error"
            }
        }
        _ => "internal_error",
    }
}

/// Sanitizes an artifact or manifest URL by stripping userinfo credentials, query parameters,
/// and URL fragments so tokens/passwords/signed query parameters never leak into events.
#[must_use]
pub fn sanitize_source_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(mut parsed) = url::Url::parse(trimmed)
        && matches!(parsed.scheme(), "http" | "https")
    {
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        parsed.set_query(None);
        parsed.set_fragment(None);
        return truncate_chars(parsed.as_str(), MAX_EVENT_MESSAGE_CHARS);
    }

    // Fallback for malformed or relative URLs: strip userinfo, query, and fragment defensively.
    let without_frag = trimmed.split('#').next().unwrap_or(trimmed);
    let without_query = without_frag.split('?').next().unwrap_or(without_frag);
    let stripped_userinfo = if let Some((scheme, rest)) = without_query.split_once("://") {
        let host_and_path = match rest.split_once('@') {
            Some((before_at, after_at)) if !before_at.contains('/') => after_at,
            _ => rest,
        };
        format!("{scheme}://{host_and_path}")
    } else {
        without_query.to_string()
    };
    sanitize_event_text(&stripped_userinfo, MAX_EVENT_MESSAGE_CHARS)
}

/// Extracts a safe filename-only `backup_ref` from a backup path, never exposing host directories.
#[must_use]
pub fn sanitize_backup_ref(raw: &str) -> String {
    let cleaned_controls: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let trimmed = cleaned_controls.trim();
    let candidate = trimmed
        .rsplit(['/', '\\'])
        .find(|seg| !seg.trim().is_empty())
        .map(str::trim)
        .unwrap_or_default();

    if candidate.is_empty() || candidate == "." || candidate == ".." || candidate.contains("..") {
        return "backup".to_string();
    }

    let safe: String = candidate
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '/' && *ch != '\\')
        .collect();
    let safe = safe.trim();
    if safe.is_empty() {
        "backup".to_string()
    } else {
        truncate_chars(safe, MAX_BACKUP_REF_CHARS)
    }
}

/// Sanitizes and truncates release notes into a concise single-line summary for `updater.available`.
#[must_use]
pub fn sanitize_notes_summary(notes_md: &str) -> String {
    sanitize_event_text(notes_md, MAX_NOTES_SUMMARY_CHARS)
}

/// Sanitizes free-form text (release notes, error diagnostics, rollback reasons) so NO
/// credentials, bearer tokens, private keys, query secrets, or sensitive host paths leak.
#[must_use]
pub fn sanitize_event_text(raw: &str, max_chars: usize) -> String {
    let redacted_pem = redact_pem_blocks(raw);
    let single_line: String = redacted_pem
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();

    let raw_tokens: Vec<&str> = single_line.split_whitespace().collect();
    let mut out_tokens: Vec<String> = Vec::with_capacity(raw_tokens.len());
    let mut redact_next_auth_value = false;

    for token in raw_tokens {
        let (lead, core, trail) = split_token_delimiters(token);
        if redact_next_auth_value {
            let lower = core.to_ascii_lowercase();
            if matches!(lower.as_str(), "bearer" | "basic") {
                // Keep redacting the actual credential token following `Authorization: Bearer`.
                out_tokens.push(format!("{lead}{core}{trail}"));
                continue;
            }
            redact_next_auth_value = false;
            out_tokens.push(format!("{lead}[redacted]{trail}"));
            continue;
        }

        if core.is_empty() {
            out_tokens.push(token.to_string());
            continue;
        }

        let lower = core.to_ascii_lowercase();
        if matches!(lower.as_str(), "bearer" | "basic") {
            redact_next_auth_value = true;
            out_tokens.push(format!("{lead}{core}{trail}"));
            continue;
        }

        if matches!(
            lower.as_str(),
            "authorization:" | "x-api-key:" | "password:" | "passwd:" | "secret:" | "token:"
        ) {
            redact_next_auth_value = true;
            out_tokens.push(format!("{lead}{core}{trail}"));
            continue;
        }

        let sanitized_core = sanitize_single_token(core);
        out_tokens.push(format!("{lead}{sanitized_core}{trail}"));
    }

    let joined = out_tokens.join(" ");
    truncate_chars(&joined, max_chars)
}

/// Builds a sanitized `updater.available` event from an `UpdateCheckResponse` when an update is
/// available (`status == "available"` and `latest_version` is present).
#[must_use]
pub fn build_available_event(resp: &UpdateCheckResponse) -> Option<SystemEvent> {
    if resp.status != UPDATE_STATUS_AVAILABLE || !resp.update_available {
        return None;
    }
    let latest_version = resp.latest_version.as_deref()?.trim();
    if latest_version.is_empty() {
        return None;
    }
    Some(SystemEvent::UpdaterAvailable {
        target: UPDATER_TARGET_SERVER.to_string(),
        channel: resp.channel.trim().to_string(),
        current_version: resp.current_version.trim().to_string(),
        latest_version: latest_version.to_string(),
        published_at: resp.published_at,
        notes_summary: sanitize_notes_summary(&resp.notes_md),
    })
}

/// Builds a sanitized `updater.downloading` event.
#[must_use]
pub fn build_downloading_event(
    job_id: &str,
    target_version: &str,
    source_url: &str,
    size_bytes: Option<u64>,
) -> SystemEvent {
    SystemEvent::UpdaterDownloading {
        job_id: job_id.trim().to_string(),
        target_version: target_version.trim().to_string(),
        source_url: sanitize_source_url(source_url),
        size_bytes,
    }
}

/// Builds a sanitized `updater.verified` event.
#[must_use]
pub fn build_verified_event(
    job_id: &str,
    target_version: &str,
    verified_sha256: &str,
) -> SystemEvent {
    SystemEvent::UpdaterVerified {
        job_id: job_id.trim().to_string(),
        target_version: target_version.trim().to_string(),
        verified_sha256: verified_sha256.trim().to_ascii_lowercase(),
    }
}

/// Builds a sanitized `updater.completed` event.
#[must_use]
pub fn build_completed_event(
    job_id: &str,
    from_version: &str,
    to_version: &str,
    duration_ms: u64,
) -> SystemEvent {
    SystemEvent::UpdaterCompleted {
        job_id: job_id.trim().to_string(),
        from_version: from_version.trim().to_string(),
        to_version: to_version.trim().to_string(),
        duration_ms,
    }
}

/// Builds a sanitized `updater.rolled_back` event.
#[must_use]
pub fn build_rolled_back_event(
    job_id: &str,
    from_version: &str,
    to_version: &str,
    reason: &str,
    backup_path: &str,
) -> SystemEvent {
    SystemEvent::UpdaterRolledBack {
        job_id: job_id.trim().to_string(),
        from_version: from_version.trim().to_string(),
        to_version: to_version.trim().to_string(),
        reason: sanitize_event_text(reason, MAX_EVENT_MESSAGE_CHARS),
        backup_ref: sanitize_backup_ref(backup_path),
    }
}

/// Builds a sanitized `updater.failed` event.
#[must_use]
pub fn build_failed_event(
    job_id: Option<&str>,
    phase: &str,
    error_code: &str,
    raw_message: &str,
) -> SystemEvent {
    SystemEvent::UpdaterFailed {
        job_id: job_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        phase: phase.trim().to_string(),
        error_code: error_code.trim().to_string(),
        sanitized_message: sanitize_event_text(raw_message, MAX_EVENT_MESSAGE_CHARS),
    }
}

fn redact_pem_blocks(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("-----BEGIN ") {
        out.push_str(&rest[..start]);
        out.push_str("[redacted-key]");
        let after_start = &rest[start + "-----BEGIN ".len()..];
        if let Some(end_marker) = after_start.find("-----END ") {
            let after_end_label = &after_start[end_marker + "-----END ".len()..];
            if let Some(end_dashes) = after_end_label.find("-----") {
                rest = &after_end_label[end_dashes + "-----".len()..];
                continue;
            }
        }
        return out;
    }
    out.push_str(rest);
    out
}

fn split_token_delimiters(token: &str) -> (&str, &str, &str) {
    let is_lead = |c: char| matches!(c, '(' | '[' | '{' | '\'' | '"' | '<');
    let is_trail = |c: char| matches!(c, ')' | ']' | '}' | '\'' | '"' | '>' | ',' | ';');

    let start = token
        .char_indices()
        .find(|(_, c)| !is_lead(*c))
        .map_or(token.len(), |(idx, _)| idx);
    let trimmed_start = &token[start..];

    let mut end = trimmed_start.len();
    for (idx, c) in trimmed_start.char_indices().rev() {
        if is_trail(c) {
            end = idx;
        } else {
            break;
        }
    }
    let core = &trimmed_start[..end];
    let lead = &token[..start];
    let trail = &trimmed_start[end..];
    (lead, core, trail)
}

fn sanitize_single_token(core: &str) -> String {
    let lower = core.to_ascii_lowercase();

    // 1. Embedded HTTP/HTTPS URLs: strip userinfo, query params, and fragments.
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let (clean_url, trailing_dot) = match core.strip_suffix('.') {
            Some(stripped) => (stripped, "."),
            None => (core, ""),
        };
        return format!("{}{trailing_dot}", sanitize_source_url(clean_url));
    }

    // 2. Key-value secret pairs (`token=...`, `api_key=...`, `password:...`, etc.).
    if let Some(redacted_kv) = redact_secret_kv(core) {
        return redacted_kv;
    }

    // 3. Well-known API token / JWT prefixes.
    if looks_like_secret_token(core, &lower) {
        return "[redacted]".to_string();
    }

    // 4. Absolute Unix or Windows filesystem paths (and home-relative `~/...`).
    let (path_no_colon, trailing_colon) = match core.strip_suffix(':') {
        Some(stripped) => (stripped, ":"),
        None => (core, ""),
    };
    let (path_candidate, trailing_quote) = match path_no_colon.strip_suffix(['\'', '"']) {
        Some(stripped) => (stripped, &path_no_colon[stripped.len()..]),
        None => (path_no_colon, ""),
    };
    if looks_like_sensitive_path(path_candidate) {
        return format!("[path]{trailing_quote}{trailing_colon}");
    }

    core.to_string()
}

fn redact_secret_kv(core: &str) -> Option<String> {
    const SECRET_KEYS: &[&str] = &[
        "password",
        "passwd",
        "pwd",
        "secret",
        "token",
        "jwt",
        "bearer",
        "credential",
        "api_key",
        "apikey",
        "access_token",
        "refresh_token",
        "private_key",
        "client_secret",
        "authorization",
        "x-api-key",
        "signature",
        "sig",
        "key",
        "cookie",
    ];
    for sep in ['=', ':'] {
        if let Some((lhs, rhs)) = core.split_once(sep) {
            let key_norm = lhs.trim().to_ascii_lowercase();
            let rhs_trimmed = rhs.trim();
            if !rhs_trimmed.is_empty()
                && (SECRET_KEYS
                    .iter()
                    .any(|k| key_norm == *k || key_norm.ends_with(&format!("_{k}")))
                    || looks_like_secret_token(rhs_trimmed, &rhs_trimmed.to_ascii_lowercase()))
            {
                return Some(format!("{lhs}{sep}[redacted]"));
            }
        }
    }
    None
}

fn looks_like_secret_token(core: &str, lower: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "sk-", "sk_", "pk_live_", "ghp_", "gho_", "ghu_", "ghs_", "glpat-", "xoxb-", "xoxp-",
        "fdb_", "akia",
    ];
    if PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix) && core.len() >= prefix.len() + 6)
    {
        return true;
    }
    // JWT shape: three dot-separated base64url segments beginning with `eyJ`.
    if core.starts_with("eyJ") && core.split('.').count() == 3 && core.len() >= 24 {
        return true;
    }
    false
}

fn looks_like_sensitive_path(core: &str) -> bool {
    let bytes = core.as_bytes();
    // Windows drive path such as `C:\Users\...` or `D:/opt/...`
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
    {
        return true;
    }
    // Home-relative path `~/...`
    if core.starts_with("~/") && core.len() > 2 {
        return true;
    }
    // Unix absolute filesystem paths
    if let Some(after_slash) = core.strip_prefix('/') {
        let first_seg = after_slash.split('/').next().unwrap_or_default();
        const SENSITIVE_ROOTS: &[&str] = &[
            "Users",
            "home",
            "var",
            "opt",
            "etc",
            "tmp",
            "private",
            "root",
            "srv",
            "usr",
            "bin",
            "sbin",
            "lib",
            "proc",
            "sys",
            "dev",
            "mnt",
            "media",
            "run",
            "boot",
            "Library",
            "Applications",
            "Volumes",
            "System",
        ];
        if SENSITIVE_ROOTS.contains(&first_seg) {
            return true;
        }
        // Any multi-segment absolute path with >= 2 slashes (excluding well-known API routes).
        if core.matches('/').count() >= 2
            && !core.starts_with("/api/")
            && !core.starts_with("/healthz")
        {
            return true;
        }
    }
    false
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return String::new();
    }
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    if max_chars <= 3 {
        return input.chars().take(max_chars).collect();
    }
    let truncated: String = input.chars().take(max_chars - 3).collect();
    format!("{truncated}...")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_source_url_strips_userinfo_query_and_fragment() {
        assert_eq!(
            sanitize_source_url(
                "https://alice:supersecret@mirror.example.com:8443/releases/v1.1.0/fdbase.tar.gz?token=abc123&sig=xyz#top"
            ),
            "https://mirror.example.com:8443/releases/v1.1.0/fdbase.tar.gz"
        );
        assert_eq!(
            sanitize_source_url("http://user@127.0.0.1:9000/bin/fdbased?api_key=secret"),
            "http://127.0.0.1:9000/bin/fdbased"
        );
        assert_eq!(
            sanitize_source_url("https://fdbase.com/releases/manifest.json"),
            "https://fdbase.com/releases/manifest.json"
        );
    }

    #[test]
    fn sanitize_backup_ref_keeps_filename_only_and_drops_host_directories() {
        assert_eq!(
            sanitize_backup_ref("/Users/alice/private/fdbase/bin/fdbased.bak"),
            "fdbased.bak"
        );
        assert_eq!(
            sanitize_backup_ref(r"C:\Users\Admin\AppData\Local\FDBase\fdbased.exe.bak"),
            "fdbased.exe.bak"
        );
        assert_eq!(sanitize_backup_ref("/opt/fdbase/../.."), "backup");
        assert_eq!(sanitize_backup_ref("   "), "backup");
    }

    #[test]
    fn sanitize_event_text_redacts_secrets_tokens_pem_keys_and_absolute_paths() {
        let raw = concat!(
            "download failed from https://deploy:p4ssw0rd@internal.corp/rel.tar.gz?access_token=topsecret ",
            "with Authorization: Bearer my-opaque-bearer-secret ",
            "jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.signature123 ",
            "api_key=sk-1234567890abcdef ",
            "password=hunter2 ",
            "writing '/Users/alice/.fdbase/bin/fdbased': ",
            "and C:\\Users\\Admin\\secret\\key.pem ",
            "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIN...\n-----END PRIVATE KEY-----"
        );
        let cleaned = sanitize_event_text(raw, 400);

        for forbidden in [
            "deploy",
            "p4ssw0rd",
            "topsecret",
            "my-opaque-bearer-secret",
            "eyJhbGci",
            "signature123",
            "sk-1234567890abcdef",
            "hunter2",
            "/Users/alice",
            "C:\\Users\\Admin",
            "MC4CAQAw",
            "BEGIN PRIVATE KEY",
        ] {
            assert!(
                !cleaned.contains(forbidden),
                "sanitized text leaked '{forbidden}': {cleaned}"
            );
        }
        assert!(cleaned.contains("https://internal.corp/rel.tar.gz"));
        assert!(cleaned.contains("[redacted]"));
        assert!(cleaned.contains("[path]"));
        assert!(cleaned.contains("[redacted-key]"));
    }

    #[test]
    fn sanitize_notes_summary_truncates_and_normalizes_multiline_text() {
        let long_notes = format!("## Release 1.1.0\n\n- Fixed bug\n- {}", "x".repeat(400));
        let summary = sanitize_notes_summary(&long_notes);
        assert!(!summary.contains('\n'));
        assert!(summary.ends_with("..."));
        assert!(summary.chars().count() <= MAX_NOTES_SUMMARY_CHARS);
    }

    #[test]
    fn event_hub_delivers_to_attached_observer() {
        #[derive(Debug, Default)]
        struct RecordingObserver {
            events: Mutex<Vec<SystemEvent>>,
        }
        impl UpdaterEventObserver for RecordingObserver {
            fn on_event(&self, event: SystemEvent) {
                self.events.locked().push(event);
            }
        }

        let hub = UpdaterEventHub::new();
        let obs = Arc::new(RecordingObserver::default());
        hub.set_observer(obs.clone());

        let ev = build_verified_event("job-9", "1.2.0", "ABCDEF");
        hub.emit(ev.clone());

        let recorded = obs.events.locked().clone();
        assert_eq!(recorded, vec![ev]);
    }
}
