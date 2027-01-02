//! Canonical read-only `updater.*` EdgeEvents (ADR-0010 §2.2) with strict sanitization
//! (zero secrets, zero bearer/query tokens, zero raw local user paths) and boot-time
//! reconciliation of `<data_dir>/pending-update.json` into `updater.completed` / `updater.rolled_back`.

use chrono::{DateTime, Utc};
use serde_json::Value;
use url::Url;

use super::{DesktopUpdaterManager, DesktopUpdaterPhase, DesktopUpdaterStatus};

/// Canonical read-only lifecycle event names (ADR-0010 §2.2).
pub const EVENT_UPDATER_AVAILABLE: &str = "updater.available";
pub const EVENT_UPDATER_DOWNLOADING: &str = "updater.downloading";
pub const EVENT_UPDATER_VERIFIED: &str = "updater.verified";
pub const EVENT_UPDATER_COMPLETED: &str = "updater.completed";
pub const EVENT_UPDATER_ROLLED_BACK: &str = "updater.rolled_back";
pub const EVENT_UPDATER_FAILED: &str = "updater.failed";

const MAX_NOTES_SUMMARY_CHARS: usize = 280;
const MAX_ERROR_MESSAGE_CHARS: usize = 300;
const PENDING_UPDATE_FILENAME: &str = "pending-update.json";

/// Strips userinfo (`user:pass@`), query string (`?token=...`), and fragment (`#...`) from a URL
/// so read-only events never leak signed download tokens or embedded credentials.
pub(crate) fn sanitize_url_for_event(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let Ok(mut parsed) = Url::parse(trimmed) else {
        return String::new();
    };
    if !matches!(parsed.scheme(), "https" | "http") {
        return String::new();
    }
    let _ = parsed.set_username("");
    let _ = parsed.set_password(None);
    parsed.set_query(None);
    parsed.set_fragment(None);
    parsed.to_string()
}

/// Redacts secrets, credentials, URL query/userinfo tokens, and raw local user paths from text
/// before emitting it in a read-only `updater.*` event.
pub(crate) fn sanitize_event_message(raw: &str) -> String {
    let mut text = raw.trim().replace(['\r', '\n'], " ");
    if text.is_empty() {
        return String::new();
    }

    // 1. Strip PEM private key blocks completely.
    while let Some(start) = text.find("-----BEGIN ") {
        if let Some(end_rel) = text[start..].find("-----END ") {
            let after_end = start + end_rel + "-----END ".len();
            let block_end = text[after_end..]
                .find("-----")
                .map(|i| after_end + i + 5)
                .unwrap_or(text.len());
            text.replace_range(start..block_end, "<redacted-key>");
        } else {
            text.replace_range(start.., "<redacted-key>");
            break;
        }
    }

    // 2. Sanitize tokens, URLs, and local filesystem paths token-by-token.
    let mut cleaned_tokens: Vec<String> = Vec::new();
    let mut redact_next = false;

    for raw_tok in text.split_whitespace() {
        if redact_next {
            redact_next = false;
            cleaned_tokens.push("<redacted>".to_string());
            continue;
        }

        let lower = raw_tok.to_ascii_lowercase();
        if lower == "bearer" || lower == "basic" || lower == "authorization:" {
            cleaned_tokens.push(raw_tok.to_string());
            redact_next = true;
            continue;
        }

        if let Some(sanitized_url) = sanitize_embedded_url_token(raw_tok) {
            cleaned_tokens.push(sanitized_url);
            continue;
        }

        if looks_like_secret_token(raw_tok, &lower) {
            cleaned_tokens.push("<redacted>".to_string());
            continue;
        }

        if let Some(redacted_kv) = redact_secret_kv(raw_tok) {
            cleaned_tokens.push(redacted_kv);
            continue;
        }

        if looks_like_local_path(raw_tok) {
            cleaned_tokens.push(preserve_outer_punct(raw_tok, "<redacted-path>"));
            continue;
        }

        cleaned_tokens.push(raw_tok.to_string());
    }

    truncate_chars(&cleaned_tokens.join(" "), MAX_ERROR_MESSAGE_CHARS)
}

pub(crate) fn sanitize_notes_summary(notes: &str) -> String {
    let collapsed = notes
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let sanitized = sanitize_event_message(&collapsed);
    truncate_chars(&sanitized, MAX_NOTES_SUMMARY_CHARS)
}

fn sanitize_embedded_url_token(tok: &str) -> Option<String> {
    let (prefix, core, suffix) = split_outer_punct(tok);
    if core.starts_with("https://") || core.starts_with("http://") {
        let clean = sanitize_url_for_event(core);
        if !clean.is_empty() {
            return Some(format!("{prefix}{clean}{suffix}"));
        }
    }
    None
}

fn looks_like_secret_token(tok: &str, lower: &str) -> bool {
    let (_, core, _) = split_outer_punct(tok);
    let core_lower = core.to_ascii_lowercase();
    core_lower.starts_with("sk-")
        || core_lower.starts_with("tok_")
        || core_lower.starts_with("ghp_")
        || core_lower.starts_with("xoxb-")
        || (lower.starts_with("bearer:") && core.len() > 7)
}

fn redact_secret_kv(tok: &str) -> Option<String> {
    let (prefix, core, suffix) = split_outer_punct(tok);
    let (k, _) = core.split_once('=').or_else(|| core.split_once(':'))?;
    let k_lower = k.trim().to_ascii_lowercase();
    let sensitive = matches!(
        k_lower.as_str(),
        "token"
            | "access_token"
            | "refresh_token"
            | "bearer"
            | "bearer_token"
            | "api_key"
            | "apikey"
            | "secret"
            | "password"
            | "passwd"
            | "passphrase"
            | "private_key"
            | "authorization"
    );
    if sensitive {
        let sep = if core.contains('=') { '=' } else { ':' };
        Some(format!("{prefix}{k}{sep}<redacted>{suffix}"))
    } else {
        None
    }
}

fn looks_like_local_path(tok: &str) -> bool {
    let (_, core, _) = split_outer_punct(tok);
    if core.starts_with("http://") || core.starts_with("https://") {
        return false;
    }
    let lower = core.to_ascii_lowercase();
    core.starts_with("/Users/")
        || core.starts_with("/home/")
        || core.starts_with("/private/")
        || core.starts_with("/var/")
        || core.starts_with("/tmp/")
        || core.starts_with("/Applications/")
        || core.starts_with("~/")
        || lower.starts_with("c:\\users\\")
        || lower.starts_with("c:/users/")
}

fn split_outer_punct(tok: &str) -> (&str, &str, &str) {
    let is_trim = |c: char| {
        matches!(
            c,
            '(' | ')' | '[' | ']' | '{' | '}' | '"' | '\'' | ',' | ';'
        )
    };
    let start = tok.find(|c: char| !is_trim(c)).unwrap_or(tok.len());
    let rest = &tok[start..];
    let end_rel = rest
        .rfind(|c: char| !is_trim(c) && c != '.')
        .map(|i| i + rest[i..].chars().next().map_or(0, char::len_utf8))
        .unwrap_or(0);
    (&tok[..start], &rest[..end_rel], &rest[end_rel..])
}

fn preserve_outer_punct(tok: &str, replacement: &str) -> String {
    let (prefix, _, suffix) = split_outer_punct(tok);
    format!("{prefix}{replacement}{suffix}")
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    let mut out: String = input.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

pub(crate) fn phase_as_str(phase: DesktopUpdaterPhase) -> &'static str {
    match phase {
        DesktopUpdaterPhase::Idle => "idle",
        DesktopUpdaterPhase::Checking => "checking",
        DesktopUpdaterPhase::Unconfigured => "unconfigured",
        DesktopUpdaterPhase::NotPublished => "not_published",
        DesktopUpdaterPhase::UpToDate => "up_to_date",
        DesktopUpdaterPhase::Available => "available",
        DesktopUpdaterPhase::Downloading => "downloading",
        DesktopUpdaterPhase::Verified => "verified",
        DesktopUpdaterPhase::ReadyToRestart => "ready_to_restart",
        DesktopUpdaterPhase::Error => "error",
    }
}

impl DesktopUpdaterManager {
    pub(super) fn emit_available_event(&self, snap: &DesktopUpdaterStatus) {
        let Some(latest_version) = snap.latest_version.as_deref() else {
            return;
        };
        self.event_replay.emit(
            &self.events_tx,
            EVENT_UPDATER_AVAILABLE,
            serde_json::json!({
                "target": "desktop",
                "channel": snap.channel.as_deref().unwrap_or("stable"),
                "current_version": snap.current_version,
                "latest_version": latest_version,
                "published_at": snap.published_at,
                "notes_summary": sanitize_notes_summary(&snap.notes_md),
            }),
        );
    }

    pub(super) fn emit_downloading_event(
        &self,
        job_id: &str,
        target_version: &str,
        source_url: &str,
        size_bytes: Option<u64>,
    ) {
        self.event_replay.emit(
            &self.events_tx,
            EVENT_UPDATER_DOWNLOADING,
            serde_json::json!({
                "target": "desktop",
                "job_id": job_id,
                "target_version": target_version,
                "source_url": sanitize_url_for_event(source_url),
                "size_bytes": size_bytes,
            }),
        );
    }

    pub(super) fn emit_verified_event(
        &self,
        job_id: &str,
        target_version: &str,
        verified_sha256: &str,
    ) {
        self.event_replay.emit(
            &self.events_tx,
            EVENT_UPDATER_VERIFIED,
            serde_json::json!({
                "target": "desktop",
                "job_id": job_id,
                "target_version": target_version,
                "verified_sha256": verified_sha256,
            }),
        );
    }

    pub(super) fn emit_completed_event(
        &self,
        job_id: &str,
        from_version: &str,
        to_version: &str,
        duration_ms: u64,
    ) {
        self.event_replay.emit(
            &self.events_tx,
            EVENT_UPDATER_COMPLETED,
            serde_json::json!({
                "target": "desktop",
                "job_id": job_id,
                "from_version": from_version,
                "to_version": to_version,
                "duration_ms": duration_ms,
            }),
        );
    }

    pub(super) fn emit_rolled_back_event(
        &self,
        job_id: &str,
        from_version: &str,
        to_version: &str,
        reason: &str,
        backup_ref: &str,
    ) {
        self.event_replay.emit(
            &self.events_tx,
            EVENT_UPDATER_ROLLED_BACK,
            serde_json::json!({
                "target": "desktop",
                "job_id": job_id,
                "from_version": from_version,
                "to_version": to_version,
                "reason": sanitize_event_message(reason),
                "backup_ref": sanitize_event_message(backup_ref),
            }),
        );
    }

    pub(super) fn emit_failed_event(
        &self,
        job_id: Option<&str>,
        phase: DesktopUpdaterPhase,
        error_code: &str,
        raw_message: &str,
    ) {
        self.event_replay.emit(
            &self.events_tx,
            EVENT_UPDATER_FAILED,
            serde_json::json!({
                "target": "desktop",
                "job_id": job_id,
                "phase": phase_as_str(phase),
                "error_code": error_code,
                "sanitized_message": sanitize_event_message(raw_message),
            }),
        );
    }

    /// Reconciles `<data_dir>/pending-update.json` on desktop startup after a real (`dryRun == false`)
    /// update handoff, emitting either `updater.completed` or `updater.rolled_back` and cleaning up
    /// the consumed marker file.
    pub(super) fn reconcile_pending_update_on_boot(&self, current_version: &str) {
        let marker_path = self.data_dir.join(PENDING_UPDATE_FILENAME);
        let Ok(bytes) = std::fs::read(&marker_path) else {
            return;
        };
        let Ok(doc) = serde_json::from_slice::<Value>(&bytes) else {
            let _ = std::fs::remove_file(&marker_path);
            return;
        };
        if doc.get("dryRun").and_then(Value::as_bool).unwrap_or(false) {
            return;
        }
        let target_version = doc
            .get("targetVersion")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown");
        let from_version = doc
            .get("fromVersion")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(current_version);
        let job_id = doc
            .get("jobId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("desktop-handoff");

        if current_version == target_version {
            let duration_ms = doc
                .get("requestedAt")
                .and_then(Value::as_str)
                .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
                .map(|started| {
                    let delta = Utc::now().signed_duration_since(started.with_timezone(&Utc));
                    u64::try_from(delta.num_milliseconds().max(0)).unwrap_or(0)
                })
                .unwrap_or(0);
            self.emit_completed_event(job_id, from_version, target_version, duration_ms);
        } else {
            // `from_version` = failed candidate version rolled back from;
            // `to_version` = restored active version rolled back to (1:1 parity with server/web).
            self.emit_rolled_back_event(
                job_id,
                target_version,
                current_version,
                "Desktop bundle swap rolled back to previous version on relaunch",
                "app_bundle_backup",
            );
        }
        let _ = std::fs::remove_file(&marker_path);
    }
}
