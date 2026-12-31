//! Pure domain validation, project key derivation, URI sanitization, and explicit task status
//! state-machine enforcement for the Projects module.

use std::collections::HashSet;
use std::fmt;
use std::str::FromStr;

use fdbase_proto::{AppError, MilestoneId, TaskPriority, TaskStatus};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// Maximum allowed character length for project names, milestone titles, and task titles.
pub const MAX_TITLE_CHARS: usize = 240;

/// Maximum allowed character length for descriptions.
pub const MAX_DESCRIPTION_CHARS: usize = 65_536;

/// Maximum allowed character length for short fields such as `lead_name` or `assignee_name`.
pub const MAX_SHORT_FIELD_CHARS: usize = 240;

/// Maximum allowed character length for project color tokens.
pub const MAX_COLOR_CHARS: usize = 32;

/// Maximum allowed character length for a single label.
pub const MAX_LABEL_CHARS: usize = 64;

/// Maximum number of labels stored on a single task.
pub const MAX_LABELS: usize = 20;

/// Maximum allowed character length for a single linked URI.
pub const MAX_URI_CHARS: usize = 2048;

/// Maximum number of soft-linked URIs stored on a single task.
pub const MAX_LINKED_URIS: usize = 100;

/// Maximum number of tasks allowed in a single batch transition request.
pub const MAX_BATCH_TRANSITION_TASKS: usize = 200;

/// Maximum number of rows returned by global task search queries.
pub const MAX_SEARCH_LIMIT: usize = 200;

/// Default number of rows returned when search limit is omitted or zero.
pub const DEFAULT_SEARCH_LIMIT: usize = 20;

/// Supported sort orders for listing tasks within a project.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskSortOrder {
    #[default]
    Position,
    Priority,
    DueAt,
    UpdatedAt,
}

impl TaskSortOrder {
    /// Returns the canonical `snake_case` representation.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Position => "position",
            Self::Priority => "priority",
            Self::DueAt => "due_at",
            Self::UpdatedAt => "updated_at",
        }
    }
}

impl fmt::Display for TaskSortOrder {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for TaskSortOrder {
    type Err = AppError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "position" => Ok(Self::Position),
            "priority" => Ok(Self::Priority),
            "due_at" => Ok(Self::DueAt),
            "updated_at" => Ok(Self::UpdatedAt),
            other => Err(AppError::BadRequest(format!(
                "invalid TaskSortOrder value '{other}'"
            ))),
        }
    }
}

/// Filter and sort options for listing tasks inside a project.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ListTasksFilter {
    pub status: Option<TaskStatus>,
    pub priority: Option<TaskPriority>,
    pub milestone_id: Option<MilestoneId>,
    pub assignee: Option<String>,
    pub query: Option<String>,
    pub sort: TaskSortOrder,
}

/// Enforces the explicit task lifecycle state machine defined on `TaskStatus`.
///
/// Returns `AppError::BadRequest` detailing the allowed target statuses when the requested
/// transition is forbidden.
pub fn validate_task_transition(current: TaskStatus, next: TaskStatus) -> Result<(), AppError> {
    if current.can_transition_to(next) {
        return Ok(());
    }
    let allowed = current
        .allowed_transitions()
        .iter()
        .map(TaskStatus::as_str)
        .collect::<Vec<_>>()
        .join(", ");
    Err(AppError::BadRequest(format!(
        "invalid task status transition '{}' -> '{}'; allowed targets: [{}]",
        current.as_str(),
        next.as_str(),
        allowed
    )))
}

/// Validates an explicit project key (`^[A-Z][A-Z0-9]{1,9}$`) or derives a clean 2–6 character
/// uppercase ASCII key from `project_name` when `explicit_key` is omitted or blank.
pub fn normalize_or_derive_project_key(
    explicit_key: Option<&str>,
    project_name: &str,
) -> Result<String, AppError> {
    if let Some(raw) = explicit_key {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            let normalized = trimmed.to_ascii_uppercase();
            if !is_valid_project_key(&normalized) {
                return Err(AppError::BadRequest(format!(
                    "invalid project key '{trimmed}'; must match ^[A-Z][A-Z0-9]{{1,9}}$"
                )));
            }
            return Ok(normalized);
        }
    }

    Ok(derive_project_key(project_name))
}

fn is_valid_project_key(key: &str) -> bool {
    let bytes = key.as_bytes();
    if !(2..=10).contains(&bytes.len()) {
        return false;
    }
    bytes[0].is_ascii_uppercase()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

fn derive_project_key(project_name: &str) -> String {
    let ascii_alnum: Vec<char> = project_name
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|ch| ch.to_ascii_uppercase())
        .collect();

    if let Some(first_letter_pos) = ascii_alnum.iter().position(char::is_ascii_alphabetic) {
        let candidate: String = ascii_alnum[first_letter_pos..].iter().take(6).collect();
        if candidate.len() >= 2 {
            return candidate;
        }
    }

    // Deterministic fallback for CJK-only or single-character names: "PRJ" + 3 uppercase hex digits.
    let mut hash: u32 = 0x811c_9dc5;
    for byte in project_name.trim().as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    format!("PRJ{:03X}", hash & 0x0FFF)
}

/// Validates and trims a project name (`1..=240` chars, no control characters).
pub fn validate_project_name(raw: &str) -> Result<String, AppError> {
    validate_title(raw, "project name")
}

/// Validates and trims a milestone title (`1..=240` chars, no control characters).
pub fn validate_milestone_title(raw: &str) -> Result<String, AppError> {
    validate_title(raw, "milestone title")
}

/// Validates and trims a task title (`1..=240` chars, no control characters).
pub fn validate_task_title(raw: &str) -> Result<String, AppError> {
    validate_title(raw, "task title")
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

/// Validates a multi-line description, permitting newlines/tabs while rejecting NUL and other
/// disallowed control characters.
pub fn validate_description(raw: &str) -> Result<String, AppError> {
    if raw.chars().count() > MAX_DESCRIPTION_CHARS {
        return Err(AppError::BadRequest(format!(
            "description exceeds maximum length of {MAX_DESCRIPTION_CHARS} characters"
        )));
    }
    if raw
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
    {
        return Err(AppError::BadRequest(
            "description must not contain control characters".into(),
        ));
    }
    Ok(raw.to_string())
}

/// Validates an optional short text field (`lead_name`, `assignee_name`), collapsing blank input
/// to `None`.
pub fn sanitize_optional_short_field(
    raw: Option<String>,
    field: &str,
) -> Result<Option<String>, AppError> {
    match raw {
        None => Ok(None),
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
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
            Ok(Some(trimmed.to_string()))
        }
    }
}

/// Validates a project color token, defaulting blank/omitted values to `"accent"`.
pub fn sanitize_color(raw: Option<String>) -> Result<String, AppError> {
    let Some(value) = raw else {
        return Ok("accent".to_string());
    };
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Ok("accent".to_string());
    }
    if trimmed.chars().count() > MAX_COLOR_CHARS {
        return Err(AppError::BadRequest(format!(
            "color exceeds maximum length of {MAX_COLOR_CHARS} characters"
        )));
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '#'))
    {
        return Err(AppError::BadRequest(format!(
            "invalid project color token '{trimmed}'"
        )));
    }
    Ok(trimmed.to_string())
}

/// Trims, validates, and deduplicates task labels (max `MAX_LABELS` entries).
pub fn sanitize_labels(labels: Vec<String>) -> Result<Vec<String>, AppError> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(labels.len());
    for raw in labels {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > MAX_LABEL_CHARS {
            return Err(AppError::BadRequest(format!(
                "label exceeds maximum length of {MAX_LABEL_CHARS} characters"
            )));
        }
        if trimmed.chars().any(char::is_control) {
            return Err(AppError::BadRequest(
                "label must not contain control characters".into(),
            ));
        }
        let owned = trimmed.to_string();
        if seen.insert(owned.clone()) {
            out.push(owned);
            if out.len() > MAX_LABELS {
                return Err(AppError::BadRequest(format!(
                    "labels exceeds maximum count of {MAX_LABELS}"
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

/// Validates and deduplicates a list of soft-linked URIs.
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

/// Clamps global task search limits to `[1, MAX_SEARCH_LIMIT]`.
#[must_use]
pub fn normalize_search_limit(limit: usize) -> i64 {
    let effective = if limit == 0 {
        DEFAULT_SEARCH_LIMIT
    } else {
        limit.min(MAX_SEARCH_LIMIT)
    };
    i64::try_from(effective).unwrap_or(MAX_SEARCH_LIMIT as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_task_transition_enforces_allowed_and_forbidden_edges()
    -> Result<(), Box<dyn std::error::Error>> {
        // Valid lifecycle progression and idempotent self-transitions
        validate_task_transition(TaskStatus::Backlog, TaskStatus::Backlog)?;
        validate_task_transition(TaskStatus::Backlog, TaskStatus::Todo)?;
        validate_task_transition(TaskStatus::Todo, TaskStatus::InProgress)?;
        validate_task_transition(TaskStatus::InProgress, TaskStatus::InReview)?;
        validate_task_transition(TaskStatus::InReview, TaskStatus::Done)?;
        validate_task_transition(TaskStatus::Done, TaskStatus::InProgress)?;
        validate_task_transition(TaskStatus::Cancelled, TaskStatus::Todo)?;

        // Forbidden jumps must fail with a descriptive BadRequest listing allowed targets
        for (from, to) in [
            (TaskStatus::Backlog, TaskStatus::Done),
            (TaskStatus::Backlog, TaskStatus::InReview),
            (TaskStatus::Todo, TaskStatus::InReview),
            (TaskStatus::Todo, TaskStatus::Done),
            (TaskStatus::Done, TaskStatus::Cancelled),
            (TaskStatus::Cancelled, TaskStatus::Done),
        ] {
            let err = validate_task_transition(from, to);
            match err {
                Err(AppError::BadRequest(msg)) => {
                    assert!(msg.contains(from.as_str()));
                    assert!(msg.contains(to.as_str()));
                    assert!(msg.contains("allowed targets:"));
                }
                other => return Err(format!("expected BadRequest, got {other:?}").into()),
            }
        }
        Ok(())
    }

    #[test]
    fn project_key_normalization_and_derivation_handles_ascii_and_cjk()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            normalize_or_derive_project_key(Some("fdb"), "Ignored")?,
            "FDB"
        );
        assert_eq!(
            normalize_or_derive_project_key(Some("  ops2026 "), "Ignored")?,
            "OPS2026"
        );
        assert_eq!(
            normalize_or_derive_project_key(None, "FDBase Core")?,
            "FDBASE"
        );
        assert_eq!(normalize_or_derive_project_key(Some("   "), "Ops")?, "OPS");

        let cjk_key = normalize_or_derive_project_key(None, "研发核心项目")?;
        assert!(cjk_key.starts_with("PRJ"));
        assert_eq!(cjk_key.len(), 6);
        assert!(is_valid_project_key(&cjk_key));

        let other_cjk_key = normalize_or_derive_project_key(None, "产品路线图")?;
        assert!(is_valid_project_key(&other_cjk_key));
        assert_ne!(cjk_key, other_cjk_key);

        for invalid in ["A", "1ABC", "AB-CD", "ABCDEFGHIJK", "项目"] {
            assert!(matches!(
                normalize_or_derive_project_key(Some(invalid), "Fallback"),
                Err(AppError::BadRequest(_))
            ));
        }
        Ok(())
    }

    #[test]
    fn uri_validation_allows_soft_fdb_and_http_and_rejects_unsafe_schemes()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(validate_uri("fdb://kb/doc/42")?, "fdb://kb/doc/42");
        assert_eq!(
            validate_uri("fdb://meetings/record/99")?,
            "fdb://meetings/record/99"
        );
        assert_eq!(
            validate_uri("fdb://tables/record/7")?,
            "fdb://tables/record/7"
        );
        let https_url = ["https", "://", "example.test/spec/1"].concat();
        assert_eq!(validate_uri(&https_url)?, https_url);

        for bad in [
            "",
            "javascript:alert(1)",
            "JAVASCRIPT:void(0)",
            "data:text/html,<b>x</b>",
            "file:///etc/passwd",
            "fdb://",
            "fdb:///no-host",
            "fdb://kb/doc/1\nnewline",
            "fdb://kb/doc/has space",
        ] {
            assert!(
                matches!(validate_uri(bad), Err(AppError::BadRequest(_))),
                "expected URI '{bad}' to be rejected"
            );
        }

        let deduped = sanitize_linked_uris(vec![
            " fdb://kb/doc/1 ".to_string(),
            "".to_string(),
            "fdb://kb/doc/1".to_string(),
            "fdb://calendar/event/2".to_string(),
        ])?;
        assert_eq!(deduped, vec!["fdb://kb/doc/1", "fdb://calendar/event/2"]);
        Ok(())
    }

    #[test]
    fn label_sanitization_trims_deduplicates_and_enforces_limit()
    -> Result<(), Box<dyn std::error::Error>> {
        let cleaned = sanitize_labels(vec![
            " backend ".to_string(),
            "".to_string(),
            "rust".to_string(),
            "backend".to_string(),
            "   ".to_string(),
        ])?;
        assert_eq!(cleaned, vec!["backend", "rust"]);

        let too_many: Vec<String> = (0..=MAX_LABELS).map(|i| format!("lbl-{i}")).collect();
        assert!(matches!(
            sanitize_labels(too_many),
            Err(AppError::BadRequest(_))
        ));

        assert!(matches!(
            sanitize_labels(vec!["bad\nlabel".to_string()]),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[test]
    fn task_sort_order_roundtrips_str() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            "position".parse::<TaskSortOrder>()?,
            TaskSortOrder::Position
        );
        assert_eq!(
            "priority".parse::<TaskSortOrder>()?,
            TaskSortOrder::Priority
        );
        assert_eq!("due_at".parse::<TaskSortOrder>()?, TaskSortOrder::DueAt);
        assert_eq!(
            "updated_at".parse::<TaskSortOrder>()?,
            TaskSortOrder::UpdatedAt
        );
        assert!("invalid".parse::<TaskSortOrder>().is_err());
        Ok(())
    }
}
