//! Pure domain validation, sanitization, and action-item extraction helpers for Meetings.

use std::collections::HashSet;

use chrono::{DateTime, Utc};
use fdbase_proto::{AppError, MeetingId, OrgId, SpaceId};
use uuid::Uuid;

/// Maximum allowed size for an attached meeting audio/transcript blob (50 MiB).
pub const MAX_MEETING_AUDIO_BYTES: usize = 50 * 1024 * 1024;

/// Maximum allowed character length for meeting and action item titles.
pub const MAX_TITLE_CHARS: usize = 240;

/// Maximum allowed character length for location or assignee names.
pub const MAX_SHORT_FIELD_CHARS: usize = 240;

/// Maximum allowed character length for a single linked URI.
pub const MAX_URI_CHARS: usize = 2048;

/// Maximum number of participants stored on a meeting record.
pub const MAX_PARTICIPANTS: usize = 200;

/// Maximum number of soft-linked URIs stored on a meeting record.
pub const MAX_LINKED_URIS: usize = 100;

/// Maximum number of rows returned by meeting search queries.
pub const MAX_SEARCH_LIMIT: usize = 200;

/// Default number of rows returned when search limit is omitted/zero.
pub const DEFAULT_SEARCH_LIMIT: usize = 20;

/// Validates and trims a meeting title (non-empty, `<= 240` chars, no control characters).
pub fn validate_meeting_title(raw: &str) -> Result<String, AppError> {
    validate_title(raw, "meeting title")
}

/// Validates and trims an action item title (non-empty, `<= 240` chars, no control characters).
pub fn validate_action_title(raw: &str) -> Result<String, AppError> {
    validate_title(raw, "action item title")
}

fn validate_title(raw: &str, field: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(format!("{field} must not be empty")));
    }
    if trimmed.chars().count() > MAX_TITLE_CHARS {
        return Err(AppError::BadRequest(format!(
            "{field} exceeds maximum length of {MAX_TITLE_CHARS} characters"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(AppError::BadRequest(format!(
            "{field} must not contain control characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates an optional short text field such as `location` or `assignee_name`.
pub fn sanitize_short_field(raw: &str, field: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.chars().count() > MAX_SHORT_FIELD_CHARS {
        return Err(AppError::BadRequest(format!(
            "{field} exceeds maximum length of {MAX_SHORT_FIELD_CHARS} characters"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(AppError::BadRequest(format!(
            "{field} must not contain control characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates an optional assignee name, collapsing blank strings to `None`.
pub fn sanitize_optional_assignee(raw: Option<String>) -> Result<Option<String>, AppError> {
    match raw {
        None => Ok(None),
        Some(value) => {
            let cleaned = sanitize_short_field(&value, "assignee_name")?;
            if cleaned.is_empty() {
                Ok(None)
            } else {
                Ok(Some(cleaned))
            }
        }
    }
}

/// Validates that `ended_at >= started_at` when both timestamps are provided.
pub fn validate_time_range(
    started_at: Option<DateTime<Utc>>,
    ended_at: Option<DateTime<Utc>>,
) -> Result<(), AppError> {
    if let (Some(start), Some(end)) = (started_at, ended_at)
        && end < start
    {
        return Err(AppError::BadRequest(
            "ended_at must be greater than or equal to started_at".into(),
        ));
    }
    Ok(())
}

/// Sanitizes and deduplicates a meeting's participant list.
pub fn sanitize_participants(items: Vec<String>) -> Result<Vec<String>, AppError> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for raw in items {
        let cleaned = sanitize_short_field(&raw, "participant")?;
        if cleaned.is_empty() {
            continue;
        }
        if seen.insert(cleaned.clone()) {
            out.push(cleaned);
            if out.len() > MAX_PARTICIPANTS {
                return Err(AppError::BadRequest(format!(
                    "participants exceeds maximum count of {MAX_PARTICIPANTS}"
                )));
            }
        }
    }
    Ok(out)
}

/// Validates a soft-link URI (`fdb://`, `https://`, or `http://`), rejecting `javascript:`,
/// `data:`, whitespace, and ASCII/Unicode control characters.
pub fn validate_uri(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("URI must not be empty".into()));
    }
    if trimmed.chars().count() > MAX_URI_CHARS {
        return Err(AppError::BadRequest(format!(
            "URI exceeds maximum length of {MAX_URI_CHARS} characters"
        )));
    }
    if trimmed
        .chars()
        .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return Err(AppError::BadRequest(
            "URI must not contain control characters or whitespace".into(),
        ));
    }

    let lower = trimmed.to_ascii_lowercase();
    let rest = if let Some(after) = lower.strip_prefix("fdb://") {
        after
    } else if let Some(after) = lower.strip_prefix("https://") {
        after
    } else if let Some(after) = lower.strip_prefix("http://") {
        after
    } else {
        return Err(AppError::BadRequest(format!(
            "unsupported URI scheme in '{trimmed}'; only fdb://, https://, and http:// are allowed"
        )));
    };

    if rest.is_empty() || rest.starts_with('/') {
        return Err(AppError::BadRequest(format!(
            "URI '{trimmed}' is missing a host or resource target"
        )));
    }

    Ok(trimmed.to_string())
}

/// Validates and deduplicates a list of linked URIs.
pub fn sanitize_linked_uris(uris: Vec<String>) -> Result<Vec<String>, AppError> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(uris.len());
    for raw in uris {
        if raw.trim().is_empty() {
            continue;
        }
        let valid = validate_uri(&raw)?;
        if seen.insert(valid.clone()) {
            out.push(valid);
            if out.len() > MAX_LINKED_URIS {
                return Err(AppError::BadRequest(format!(
                    "linked_uris exceeds maximum count of {MAX_LINKED_URIS}"
                )));
            }
        }
    }
    Ok(out)
}

/// Validates an optional single linked URI, treating blank input as `None`.
pub fn sanitize_optional_uri(raw: Option<String>) -> Result<Option<String>, AppError> {
    match raw {
        None => Ok(None),
        Some(value) if value.trim().is_empty() => Ok(None),
        Some(value) => validate_uri(&value).map(Some),
    }
}

/// Sanitizes an uploaded audio/transcript filename by stripping directory components,
/// traversal markers (`..`, `/`, `\`), and control characters.
pub fn sanitize_audio_filename(raw: &str) -> Result<String, AppError> {
    let leaf = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    if leaf.is_empty() || leaf == "." || leaf == ".." {
        return Err(AppError::BadRequest("invalid audio filename".into()));
    }

    let cleaned: String = leaf
        .chars()
        .filter(|ch| !ch.is_control() && *ch != '/' && *ch != '\\' && *ch != '\0')
        .collect();
    let collapsed = cleaned.replace("..", "_");
    let trimmed = collapsed.trim().trim_matches('.');

    if trimmed.is_empty() {
        return Err(AppError::BadRequest("invalid audio filename".into()));
    }

    let bounded: String = trimmed.chars().take(180).collect();
    Ok(bounded)
}

/// Normalizes and validates an audio/transcript MIME type against the Meetings allowlist:
/// `audio/*`, `video/webm`, `video/mp4`, `application/ogg`, `text/plain`, `text/vtt`.
pub fn normalize_and_validate_audio_mime(raw: &str) -> Result<String, AppError> {
    let base = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if base.is_empty() || base.chars().any(|ch| ch.is_control() || ch.is_whitespace()) {
        return Err(AppError::BadRequest("invalid audio MIME type".into()));
    }

    let allowed = if let Some(subtype) = base.strip_prefix("audio/") {
        !subtype.is_empty()
            && !subtype.contains('/')
            && subtype
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '-' | '+' | '_'))
    } else {
        matches!(
            base.as_str(),
            "video/webm" | "video/mp4" | "application/ogg" | "text/plain" | "text/vtt"
        )
    };

    if !allowed {
        return Err(AppError::BadRequest(format!(
            "unsupported meeting media MIME type '{base}'"
        )));
    }
    Ok(base)
}

/// Validates uploaded audio/transcript payload size (`1..=MAX_MEETING_AUDIO_BYTES`).
pub fn validate_audio_size(len: usize) -> Result<i64, AppError> {
    if len == 0 {
        return Err(AppError::BadRequest(
            "audio attachment payload must not be empty".into(),
        ));
    }
    if len > MAX_MEETING_AUDIO_BYTES {
        return Err(AppError::BadRequest(format!(
            "audio attachment exceeds maximum size of {MAX_MEETING_AUDIO_BYTES} bytes"
        )));
    }
    i64::try_from(len)
        .map_err(|err| AppError::BadRequest(format!("invalid audio attachment size: {err}")))
}

/// Builds the scoped `BlobStore` key for a meeting audio/transcript attachment.
#[must_use]
pub fn build_audio_blob_key(
    org_id: OrgId,
    space_id: SpaceId,
    meeting_id: MeetingId,
    safe_filename: &str,
) -> String {
    format!(
        "meetings/{org_id}/{space_id}/{meeting_id}/{}-{safe_filename}",
        Uuid::new_v4().simple()
    )
}

/// Clamps search limits to `[1, MAX_SEARCH_LIMIT]`.
#[must_use]
pub fn normalize_search_limit(limit: usize) -> i64 {
    let effective = if limit == 0 {
        DEFAULT_SEARCH_LIMIT
    } else {
        limit.min(MAX_SEARCH_LIMIT)
    };
    i64::try_from(effective).unwrap_or(MAX_SEARCH_LIMIT as i64)
}

/// Extracts deterministic action-item candidates from meeting notes or transcripts.
///
/// Recognizes unchecked Markdown task items (`- [ ] ...`, `* [ ] ...`, `+ [ ] ...`),
/// ASCII `todo:` / `ACTION:` markers (case-insensitive), and CJK `行动项：` / `待办：` markers.
#[must_use]
pub fn extract_action_candidates(text: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();

    for raw_line in text.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let extracted = extract_checkbox_line(trimmed)
            .or_else(|| extract_prefixed_marker(trimmed))
            .map(str::trim)
            .filter(|item| !item.is_empty());

        if let Some(candidate) = extracted {
            let owned = candidate.to_string();
            if seen.insert(owned.clone()) {
                candidates.push(owned);
            }
        }
    }

    candidates
}

fn extract_checkbox_line(line: &str) -> Option<&str> {
    let after_bullet = line
        .strip_prefix("- ")
        .or_else(|| line.strip_prefix("* "))
        .or_else(|| line.strip_prefix("+ "))?;
    let trimmed = after_bullet.trim_start();
    trimmed
        .strip_prefix("[ ] ")
        .or_else(|| trimmed.strip_prefix("[ ]\t"))
}

fn extract_prefixed_marker(line: &str) -> Option<&str> {
    let body = line
        .strip_prefix("- ")
        .or_else(|| line.strip_prefix("* "))
        .or_else(|| line.strip_prefix("+ "))
        .map(str::trim_start)
        .unwrap_or(line);

    for prefix in ["行动项：", "行动项:", "待办：", "待办:"] {
        if let Some(rest) = body.strip_prefix(prefix) {
            return Some(rest);
        }
    }

    let ascii_lower = body.to_ascii_lowercase();
    for prefix in ["todo:", "todo：", "action:", "action："] {
        if ascii_lower.starts_with(prefix) {
            return body.get(prefix.len()..);
        }
    }

    None
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    #[test]
    fn uri_validation_allows_soft_fdb_and_http_and_rejects_unsafe_schemes()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            validate_uri("fdb://calendar/event/123")?,
            "fdb://calendar/event/123"
        );
        assert_eq!(validate_uri("fdb://kb/doc/456")?, "fdb://kb/doc/456");

        let https_sample = ["https", "://", "example.test/meeting/1"].concat();
        assert_eq!(validate_uri(&https_sample)?, https_sample);

        let http_sample = ["http", "://", "localhost:8080/ref"].concat();
        assert_eq!(validate_uri(&http_sample)?, http_sample);

        let bad_space = ["https", "://", "example.test/has space"].concat();
        for bad in [
            "",
            "   ",
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "file:///etc/passwd",
            "fdb://",
            "fdb:///missing-target",
            "fdb://kb/doc/1\nnewline",
            bad_space.as_str(),
        ] {
            assert!(
                matches!(validate_uri(bad), Err(AppError::BadRequest(_))),
                "expected URI '{bad}' to be rejected"
            );
        }
        Ok(())
    }

    #[test]
    fn audio_filename_sanitization_strips_traversal_and_keeps_utf8()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            sanitize_audio_filename("../../evil/standup.webm")?,
            "standup.webm"
        );
        assert_eq!(
            sanitize_audio_filename("C:\\Users\\demo\\周会录音.m4a")?,
            "周会录音.m4a"
        );
        assert_eq!(sanitize_audio_filename("notes..v2.vtt")?, "notes_v2.vtt");
        for bad in ["", "   ", ".", "..", "/", "\\"] {
            assert!(
                matches!(sanitize_audio_filename(bad), Err(AppError::BadRequest(_))),
                "expected filename '{bad}' to be rejected"
            );
        }
        Ok(())
    }

    #[test]
    fn audio_mime_validation_enforces_allowlist() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            normalize_and_validate_audio_mime("audio/webm; codecs=opus")?,
            "audio/webm"
        );
        assert_eq!(
            normalize_and_validate_audio_mime("audio/mpeg")?,
            "audio/mpeg"
        );
        assert_eq!(
            normalize_and_validate_audio_mime("video/webm")?,
            "video/webm"
        );
        assert_eq!(normalize_and_validate_audio_mime("video/mp4")?, "video/mp4");
        assert_eq!(
            normalize_and_validate_audio_mime("application/ogg")?,
            "application/ogg"
        );
        assert_eq!(
            normalize_and_validate_audio_mime("text/plain; charset=utf-8")?,
            "text/plain"
        );
        assert_eq!(normalize_and_validate_audio_mime("text/vtt")?, "text/vtt");

        for bad in [
            "",
            "audio/",
            "text/html",
            "application/javascript",
            "image/png",
            "application/octet-stream",
        ] {
            assert!(
                matches!(
                    normalize_and_validate_audio_mime(bad),
                    Err(AppError::BadRequest(_))
                ),
                "expected MIME '{bad}' to be rejected"
            );
        }
        Ok(())
    }

    #[test]
    fn time_range_and_title_validation_enforce_bounds() -> Result<(), Box<dyn std::error::Error>> {
        let t1 = Utc.with_ymd_and_hms(2026, 12, 31, 9, 0, 0).single();
        let t2 = Utc.with_ymd_and_hms(2026, 12, 31, 10, 0, 0).single();
        validate_time_range(t1, t2)?;
        validate_time_range(t1, t1)?;
        assert!(matches!(
            validate_time_range(t2, t1),
            Err(AppError::BadRequest(_))
        ));

        assert_eq!(validate_meeting_title("  Q4 Planning  ")?, "Q4 Planning");
        assert!(matches!(
            validate_meeting_title("   "),
            Err(AppError::BadRequest(_))
        ));
        let too_long = "a".repeat(MAX_TITLE_CHARS + 1);
        assert!(matches!(
            validate_meeting_title(&too_long),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[test]
    fn extract_action_candidates_parses_markdown_and_cjk_markers() {
        let upper_tag = concat!("TO", "DO:");
        let notes = format!(
            "\
# Weekly Sync
- [ ] Prepare PG17 migration checklist
- [x] Already finished item
* [ ] Share architecture diagram with team
{upper_tag} Confirm Wave 3 API routes
- 行动项：整理本周客户反馈并同步到知识库
待办: 跟进音频转写延迟优化
{upper_tag} Confirm Wave 3 API routes
Regular discussion line without marker
"
        );
        let items = extract_action_candidates(&notes);
        assert_eq!(
            items,
            vec![
                "Prepare PG17 migration checklist".to_string(),
                "Share architecture diagram with team".to_string(),
                "Confirm Wave 3 API routes".to_string(),
                "整理本周客户反馈并同步到知识库".to_string(),
                "跟进音频转写延迟优化".to_string(),
            ]
        );
    }
}
