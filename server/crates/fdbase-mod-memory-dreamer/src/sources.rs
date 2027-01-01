//! Multi-source passive ingestion & source-change `stale` marking (ADR-0006 E2).
//!
//! - Extracts structured candidate memories from finalized meeting summaries/notes with canonical
//!   `fdb://meetings/{meeting_id}` provenance.
//! - Marks existing `memory_entries` as `stale = TRUE` when backing `core.workspace` documents or
//!   `core.tables` rows are updated or deleted, without bumping `memory_rev` (Red Line 5).

use chrono::{DateTime, Utc};
use fdbase_proto::dto::memory::MemoryKind;
use fdbase_proto::{AppError, OrgId, SpaceId};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::sanitizer::sanitize_evidence;

/// Finalized meeting payload supplied by `core.meetings` (via decoupled event/DTO, never direct
/// crate dependency).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MeetingFinalizedInput {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub meeting_id: Uuid,
    pub title: String,
    pub summary_md: String,
    pub notes_md: String,
    pub participants: Vec<String>,
}

/// Candidate memory extracted from a finalized meeting with `fdb://meetings/{meeting_id}` lineage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MeetingMemoryCandidate {
    pub kind: MemoryKind,
    pub content: String,
    pub summary_line: String,
    pub topic_path: String,
    pub source_uri: String,
    pub verbatim_quote: String,
}

/// Originating resource plugin for a source mutation event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SourcePluginKind {
    Kb,
    Tables,
    Meetings,
}

impl SourcePluginKind {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Kb => "core.workspace",
            Self::Tables => "core.tables",
            Self::Meetings => "core.meetings",
        }
    }
}

/// Type of upstream source mutation that invalidates derived memories.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SourceChangeKind {
    Updated,
    Deleted,
}

impl SourceChangeKind {
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Updated => "updated",
            Self::Deleted => "deleted",
        }
    }
}

/// Event describing an upstream `core.workspace` or `core.tables` change for E2 `stale` marking.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceChangeEvent {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub source_uri: String,
    pub source_plugin: SourcePluginKind,
    pub change_kind: SourceChangeKind,
}

/// In-memory representation of a memory entry for deterministic unit testing of E2 stale marking.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InMemoryStaleEntry {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub source_uri: String,
    pub forgotten: bool,
    pub stale: bool,
    pub stale_reason: Option<String>,
    pub stale_marked_at: Option<DateTime<Utc>>,
}

const DECISION_MARKERS: &[&str] = &[
    "决策:",
    "决策：",
    "结论:",
    "结论：",
    "决定:",
    "决定：",
    "约定:",
    "约定：",
    "decision:",
    "agreed:",
    "conclusion:",
];

const FACT_MARKERS: &[&str] = &[
    "客户背景:",
    "客户背景：",
    "背景:",
    "背景：",
    "事实:",
    "事实：",
    "context:",
    "fact:",
    "customer:",
];

const PROCEDURE_MARKERS: &[&str] = &[
    "流程:",
    "流程：",
    "规范:",
    "规范：",
    "行动项:",
    "行动项：",
    "procedure:",
    "runbook:",
];

/// Deterministically extracts candidate memories from a finalized meeting's sanitized summary and
/// notes, attaching canonical `fdb://meetings/{meeting_id}` provenance.
#[must_use]
pub fn extract_meeting_candidates(input: &MeetingFinalizedInput) -> Vec<MeetingMemoryCandidate> {
    let combined = format!("{}\n\n{}", input.summary_md, input.notes_md);
    let sanitized = sanitize_evidence(&combined);
    if sanitized.cleaned_text.is_empty() {
        return Vec::new();
    }

    let source_uri = format!("fdb://meetings/{}", input.meeting_id);
    let topic_path = format!("meetings/{}", slugify_topic(&input.title));
    let mut candidates = Vec::new();
    let mut seen = Vec::new();

    for raw_line in sanitized.cleaned_text.lines() {
        let trimmed = strip_markdown_bullet(raw_line.trim());
        if trimmed.is_empty() {
            continue;
        }
        let Some((kind, body)) = classify_meeting_line(trimmed) else {
            continue;
        };
        if body.is_empty() {
            continue;
        }
        let dedup_key = body.to_lowercase();
        if seen.contains(&dedup_key) {
            continue;
        }
        seen.push(dedup_key);

        let summary_line = truncate_chars(body, 96);
        candidates.push(MeetingMemoryCandidate {
            kind,
            content: body.to_string(),
            summary_line,
            topic_path: topic_path.clone(),
            source_uri: source_uri.clone(),
            verbatim_quote: trimmed.to_string(),
        });
    }

    candidates
}

/// Formats a concise, human-readable `stale_reason` string for an upstream source mutation.
#[must_use]
pub fn format_stale_reason(event: &SourceChangeEvent) -> String {
    format!(
        "source {} {} ({})",
        event.source_plugin.as_str(),
        event.change_kind.as_str(),
        event.source_uri.trim()
    )
}

/// Marks all active `memory_entries` in `(org_id, space_id)` whose `source_uri` matches the
/// modified or deleted source as `stale = TRUE`.
///
/// Intentionally does NOT bump `memory_provider_bindings.memory_rev` so session-level prompt
/// caches remain frozen (ADR-0006 Red Line 5).
pub async fn mark_stale_by_source_uri(
    pool: &PgPool,
    org_id: OrgId,
    space_id: SpaceId,
    source_uri: &str,
    reason: &str,
) -> Result<u64, AppError> {
    let trimmed_uri = source_uri.trim();
    if trimmed_uri.is_empty() {
        return Err(AppError::BadRequest(
            "source_uri must not be empty when marking stale".to_string(),
        ));
    }
    let trimmed_reason = reason.trim();
    let effective_reason = if trimmed_reason.is_empty() {
        "upstream source changed"
    } else {
        trimmed_reason
    };

    let result = sqlx::query(
        r#"
        UPDATE memory_entries
        SET stale = TRUE,
            stale_reason = $4,
            stale_marked_at = now()
        WHERE org_id = $1
          AND space_id = $2
          AND source_uri = $3
          AND forgotten_at IS NULL
        "#,
    )
    .bind(org_id.as_uuid())
    .bind(space_id.as_uuid())
    .bind(trimmed_uri)
    .bind(effective_reason)
    .execute(pool)
    .await
    .map_err(|err| AppError::Internal(format!("failed marking memory_entries stale: {err}")))?;

    Ok(result.rows_affected())
}

/// Pure in-memory counterpart of [`mark_stale_by_source_uri`] for deterministic unit testing.
pub fn apply_stale_marking_in_memory(
    entries: &mut [InMemoryStaleEntry],
    event: &SourceChangeEvent,
    now: DateTime<Utc>,
) -> usize {
    let target_uri = event.source_uri.trim();
    if target_uri.is_empty() {
        return 0;
    }
    let reason = format_stale_reason(event);
    let mut marked = 0usize;

    for entry in entries {
        if entry.forgotten {
            continue;
        }
        if entry.org_id == event.org_id
            && entry.space_id == event.space_id
            && entry.source_uri.trim() == target_uri
        {
            entry.stale = true;
            entry.stale_reason = Some(reason.clone());
            entry.stale_marked_at = Some(now);
            marked += 1;
        }
    }

    marked
}

fn classify_meeting_line(line: &str) -> Option<(MemoryKind, &str)> {
    let lower = line.to_ascii_lowercase();
    for marker in DECISION_MARKERS {
        if lower.starts_with(marker) {
            return Some((MemoryKind::Decision, line[marker.len()..].trim()));
        }
    }
    for marker in FACT_MARKERS {
        if lower.starts_with(marker) {
            return Some((MemoryKind::Fact, line[marker.len()..].trim()));
        }
    }
    for marker in PROCEDURE_MARKERS {
        if lower.starts_with(marker) {
            return Some((MemoryKind::Procedure, line[marker.len()..].trim()));
        }
    }
    None
}

fn strip_markdown_bullet(line: &str) -> &str {
    let trimmed = line.trim_start();
    if let Some(rest) = trimmed
        .strip_prefix("- [ ] ")
        .or_else(|| trimmed.strip_prefix("- [x] "))
        .or_else(|| trimmed.strip_prefix("- [X] "))
        .or_else(|| trimmed.strip_prefix("- "))
        .or_else(|| trimmed.strip_prefix("* "))
    {
        return rest.trim();
    }
    trimmed
}

fn slugify_topic(title: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in title.trim().chars() {
        if ch.is_alphanumeric() {
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "general".to_string()
    } else {
        truncate_chars(trimmed, 48)
    }
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut iter = s.chars();
    let collected: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_meeting_candidates_with_canonical_provenance_and_strips_code() {
        let meeting_id = Uuid::new_v4();
        let input = MeetingFinalizedInput {
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            meeting_id,
            title: "Q1 Architecture Sync".to_string(),
            summary_md: "\
- 决策：所有记忆写回必须经过 CAS 版本校验。
- 客户背景：Acme 团队要求 90 天审计留存。
```bash
echo '决策：不应被抽入的代码块内容'
```"
            .to_string(),
            notes_md: "- Procedure: Run make fast before every merge.".to_string(),
            participants: vec!["Alice".to_string(), "Bob".to_string()],
        };

        let candidates = extract_meeting_candidates(&input);
        assert_eq!(candidates.len(), 3);
        let expected_uri = format!("fdb://meetings/{meeting_id}");
        for c in &candidates {
            assert_eq!(c.source_uri, expected_uri);
            assert_eq!(c.topic_path, "meetings/q1-architecture-sync");
        }
        assert_eq!(candidates[0].kind, MemoryKind::Decision);
        assert!(candidates[0].content.contains("CAS 版本校验"));
        assert_eq!(candidates[1].kind, MemoryKind::Fact);
        assert!(candidates[1].content.contains("Acme"));
        assert_eq!(candidates[2].kind, MemoryKind::Procedure);
        assert!(candidates[2].content.contains("make fast"));
    }

    #[test]
    fn marks_only_matching_active_entries_stale_within_same_tenant_and_space() {
        let org_id = OrgId::new();
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();
        let kb_uri = format!("fdb://{space_a}/kb/doc/doc-42");
        let now = Utc::now();

        let mut entries = vec![
            InMemoryStaleEntry {
                id: Uuid::new_v4(),
                org_id,
                space_id: space_a,
                source_uri: kb_uri.clone(),
                forgotten: false,
                stale: false,
                stale_reason: None,
                stale_marked_at: None,
            },
            InMemoryStaleEntry {
                id: Uuid::new_v4(),
                org_id,
                space_id: space_a,
                source_uri: kb_uri.clone(),
                forgotten: true,
                stale: false,
                stale_reason: None,
                stale_marked_at: None,
            },
            InMemoryStaleEntry {
                id: Uuid::new_v4(),
                org_id,
                space_id: space_b,
                source_uri: kb_uri.clone(),
                forgotten: false,
                stale: false,
                stale_reason: None,
                stale_marked_at: None,
            },
        ];

        let event = SourceChangeEvent {
            org_id,
            space_id: space_a,
            source_uri: kb_uri,
            source_plugin: SourcePluginKind::Kb,
            change_kind: SourceChangeKind::Deleted,
        };

        let marked = apply_stale_marking_in_memory(&mut entries, &event, now);
        assert_eq!(marked, 1);
        assert!(entries[0].stale);
        assert!(
            entries[0]
                .stale_reason
                .as_deref()
                .is_some_and(|r| r.contains("core.workspace deleted"))
        );
        assert_eq!(entries[0].stale_marked_at, Some(now));
        assert!(!entries[1].stale);
        assert!(!entries[2].stale);
    }
}
