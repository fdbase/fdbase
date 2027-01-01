//! Lossless Obsidian Markdown projection and round-trip parser for Space memories (M4 / ADR-0006).
//!
//! Enforces ADR-0006 Redline 1 (PostgreSQL 17 single SSOT):
//! - Hot tier (`hot_index`) projects to `memory/MEMORY.md` with Obsidian wikilinks
//!   (`[[memory/topics/...]]`) pointing to cold-tier topic notes.
//! - Cold tier (`cold_note`) projects to `memory/topics/<topic_path>.md`.
//! - Every projected file carries standardized YAML Frontmatter (`id`, `tier`, `topic_path`,
//!   `version_rev`, `updated_at`, `author_kind`, `source_uri`) and a trailing `fdb://` source
//!   footnote so round-trip parsing loses zero core metadata.
//! - Any external writeback MUST flow through [`ProjectionWritebackRequest`] into `MemoryHub`
//!   optimistic CAS (`expected_rev`, returning 409 on conflict) and audit logging.

use std::collections::{BTreeSet, HashMap};

use chrono::{DateTime, Utc};
use fdbase_proto::AppError;
use fdbase_proto::dto::memory::{
    MemoryAuthorKind, MemoryConflictBody, MemoryEntryView, MemoryTier, MemoryUpdateRequest,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Virtual root directory for projected Space memories.
pub const MEMORY_ROOT_DIR: &str = "memory";
/// Canonical projected relative path for hot-tier index memory.
pub const MEMORY_HOT_INDEX_PATH: &str = "memory/MEMORY.md";
/// Canonical projected relative directory for cold-tier topic notes.
pub const MEMORY_TOPICS_DIR: &str = "memory/topics";

const MAX_TOPIC_PATH_BYTES: usize = 256;
const TOPICS_SECTION_HEADER: &str = "## Topics";
const FOOTNOTE_PREFIX: &str = "[^source]: ";

/// A single projected Obsidian-compatible Markdown file derived from PG17 `memory_entries`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectedMemoryFile {
    pub rel_path: String,
    pub entry_id: Uuid,
    pub tier: MemoryTier,
    pub topic_path: String,
    pub version_rev: i64,
    pub content_md: String,
}

/// Losslessly parsed representation of a projected memory Markdown document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedProjectedMemory {
    pub id: Uuid,
    pub tier: MemoryTier,
    pub topic_path: String,
    pub version_rev: i64,
    pub updated_at: DateTime<Utc>,
    pub author_kind: MemoryAuthorKind,
    pub source_uri: String,
    pub content: String,
    pub wikilinks: Vec<String>,
    pub footnote_source_uri: Option<String>,
}

/// Controlled external writeback payload that MUST be applied through `MemoryHub` CAS
/// (`expected_rev`, returning HTTP 409 on revision mismatch) and audit logging.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectionWritebackRequest {
    pub entry_id: Uuid,
    pub expected_rev: i64,
    pub content: String,
    pub topic_path: String,
}

/// Outcome of applying a [`ProjectionWritebackRequest`] against `MemoryHub` CAS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectionWritebackOutcome {
    /// CAS succeeded and PG17 persisted the updated memory entry.
    Applied(MemoryEntryView),
    /// CAS failed (`expected_rev != current_rev`); callers MUST surface HTTP 409 with `latest`.
    Conflict(MemoryConflictBody),
}

/// Returns `true` if `ch` is a Unicode bidirectional override/isolate control character.
#[must_use]
const fn is_bidi_control(ch: char) -> bool {
    matches!(
        ch,
        '\u{061C}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
    )
}

/// Strictly validates a memory `topic_path` before projecting it under `memory/topics/<topic_path>.md`.
///
/// Rejects:
/// - empty or whitespace-only paths,
/// - path traversal (`../`, `..\`, `.`, `..`, `.git`),
/// - absolute paths (`/foo`, `\foo`, Windows drive prefixes like `C:...`),
/// - empty segments (`a//b`, leading/trailing `/`),
/// - ASCII control characters (`\0`, `\n`, `\r`, `\t`, etc.) and Unicode bidi controls,
/// - Obsidian wikilink/delimiter metacharacters (`[`, `]`, `|`, `#`, `^`, `:`).
pub fn validate_topic_path(path: &str) -> Result<String, AppError> {
    if path.is_empty() {
        return Err(AppError::BadRequest(
            "memory topic_path must not be empty".into(),
        ));
    }
    if path.len() > MAX_TOPIC_PATH_BYTES {
        return Err(AppError::BadRequest(format!(
            "memory topic_path exceeds maximum length of {MAX_TOPIC_PATH_BYTES} bytes"
        )));
    }
    if path
        .chars()
        .any(|c| c.is_control() || c == '\0' || is_bidi_control(c))
    {
        return Err(AppError::BadRequest(
            "memory topic_path contains forbidden control characters".into(),
        ));
    }
    if path.contains('\\') {
        return Err(AppError::BadRequest(
            "memory topic_path must not contain backslashes".into(),
        ));
    }
    if path.starts_with('/') || path.ends_with('/') {
        return Err(AppError::BadRequest(
            "memory topic_path must be a relative path without leading or trailing '/'".into(),
        ));
    }
    if has_windows_drive_prefix(path) {
        return Err(AppError::BadRequest(
            "memory topic_path must not contain a drive prefix".into(),
        ));
    }

    let mut segments = Vec::new();
    for seg in path.split('/') {
        if seg.is_empty() {
            return Err(AppError::BadRequest(
                "memory topic_path must not contain empty segments".into(),
            ));
        }
        if seg != seg.trim() {
            return Err(AppError::BadRequest(format!(
                "memory topic_path segment '{seg}' must not have leading or trailing whitespace"
            )));
        }
        if seg == "." || seg == ".." || seg.eq_ignore_ascii_case(".git") {
            return Err(AppError::BadRequest(format!(
                "memory topic_path contains forbidden segment '{seg}'"
            )));
        }
        if seg
            .chars()
            .any(|c| matches!(c, '[' | ']' | '|' | '#' | '^' | ':' | '?' | '*' | '<' | '>'))
        {
            return Err(AppError::BadRequest(format!(
                "memory topic_path segment '{seg}' contains forbidden path or wikilink characters"
            )));
        }
        segments.push(seg);
    }

    Ok(segments.join("/"))
}

fn has_windows_drive_prefix(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// Formats an Obsidian wikilink targeting `memory/topics/<topic_path>`.
pub fn format_topic_wikilink(topic_path: &str) -> Result<String, AppError> {
    let clean = validate_topic_path(topic_path)?;
    Ok(format!("[[{MEMORY_TOPICS_DIR}/{clean}]]"))
}

/// Computes the canonical projected relative path for a memory entry.
pub fn projected_rel_path(
    tier: MemoryTier,
    topic_path: &str,
    entry_id: Uuid,
) -> Result<String, AppError> {
    match tier {
        MemoryTier::HotIndex => {
            if !topic_path.is_empty() {
                let _ = validate_topic_path(topic_path)?;
            }
            Ok(MEMORY_HOT_INDEX_PATH.to_string())
        }
        MemoryTier::ColdNote => {
            let resolved = resolve_cold_topic_path(topic_path, entry_id)?;
            Ok(format!("{MEMORY_TOPICS_DIR}/{resolved}.md"))
        }
    }
}

fn resolve_cold_topic_path(topic_path: &str, entry_id: Uuid) -> Result<String, AppError> {
    if topic_path.is_empty() {
        let short = &entry_id.simple().to_string()[..8];
        Ok(format!("general-{short}"))
    } else {
        validate_topic_path(topic_path)
    }
}

/// Projects a single [`MemoryEntryView`] into an Obsidian-compatible Markdown file with
/// standardized YAML Frontmatter, optional hot-layer wikilinks (`[[memory/topics/...]]`),
/// and a trailing `fdb://` provenance footnote.
pub fn project_memory_entry(
    entry: &MemoryEntryView,
    linked_topic_paths: &[String],
) -> Result<ProjectedMemoryFile, AppError> {
    if entry.version_rev < 1 {
        return Err(AppError::BadRequest(format!(
            "memory entry '{}' has invalid version_rev {}",
            entry.id, entry.version_rev
        )));
    }
    if entry.source_uri.trim().is_empty() {
        return Err(AppError::BadRequest(format!(
            "memory entry '{}' is missing required source_uri",
            entry.id
        )));
    }

    let rel_path = projected_rel_path(entry.tier, &entry.topic_path, entry.id)?;
    let validated_topic = if entry.topic_path.is_empty() {
        String::new()
    } else {
        validate_topic_path(&entry.topic_path)?
    };

    let mut wikilinks = Vec::new();
    if entry.tier == MemoryTier::HotIndex {
        let mut unique_topics = BTreeSet::new();
        for topic in linked_topic_paths {
            let clean = validate_topic_path(topic)?;
            unique_topics.insert(clean);
        }
        for topic in unique_topics {
            wikilinks.push(format!("[[{MEMORY_TOPICS_DIR}/{topic}]]"));
        }
    }

    let content_md = render_projected_markdown(
        entry.id,
        entry.tier,
        &validated_topic,
        entry.version_rev,
        entry.updated_at,
        entry.author_kind,
        &entry.source_uri,
        &entry.content,
        &wikilinks,
    )?;

    Ok(ProjectedMemoryFile {
        rel_path,
        entry_id: entry.id,
        tier: entry.tier,
        topic_path: validated_topic,
        version_rev: entry.version_rev,
        content_md,
    })
}

/// Projects a full Space's active memories into a deterministic sorted set of Markdown files:
/// - Hot entries (`hot_index`) project to `memory/MEMORY.md` with wikilinks to all cold topics.
/// - Cold entries (`cold_note`) project to `memory/topics/<topic_path>.md` (disambiguating
///   duplicate `topic_path` values deterministically with `-<short_id>`).
pub fn project_space_memories(
    entries: &[MemoryEntryView],
) -> Result<Vec<ProjectedMemoryFile>, AppError> {
    let mut hot_entries: Vec<&MemoryEntryView> = entries
        .iter()
        .filter(|e| e.tier == MemoryTier::HotIndex)
        .collect();
    let mut cold_entries: Vec<&MemoryEntryView> = entries
        .iter()
        .filter(|e| e.tier == MemoryTier::ColdNote)
        .collect();

    hot_entries.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.id.cmp(&b.id))
    });
    cold_entries.sort_by(|a, b| {
        a.topic_path
            .cmp(&b.topic_path)
            .then_with(|| a.id.cmp(&b.id))
    });

    // Count occurrences of resolved topic paths to disambiguate collisions deterministically.
    let mut resolved_cold: Vec<(&MemoryEntryView, String)> = Vec::with_capacity(cold_entries.len());
    let mut topic_counts: HashMap<String, usize> = HashMap::new();
    for entry in cold_entries {
        let base_topic = resolve_cold_topic_path(&entry.topic_path, entry.id)?;
        *topic_counts.entry(base_topic.clone()).or_insert(0) += 1;
        resolved_cold.push((entry, base_topic));
    }

    let mut files = Vec::with_capacity(resolved_cold.len() + usize::from(!hot_entries.is_empty()));
    let mut linked_topics = Vec::with_capacity(resolved_cold.len());

    for (entry, base_topic) in resolved_cold {
        let is_duplicate = topic_counts.get(&base_topic).copied().unwrap_or(0) > 1;
        let file_topic = if is_duplicate {
            let short = &entry.id.simple().to_string()[..8];
            format!("{base_topic}-{short}")
        } else {
            base_topic
        };
        let mut projected = project_memory_entry(entry, &[])?;
        projected.rel_path = format!("{MEMORY_TOPICS_DIR}/{file_topic}.md");
        linked_topics.push(file_topic);
        files.push(projected);
    }

    if let Some(primary_hot) = hot_entries.first() {
        let projected_hot = if hot_entries.len() == 1 {
            project_memory_entry(primary_hot, &linked_topics)?
        } else {
            let mut combined = (*primary_hot).clone();
            let merged_body: Vec<String> = hot_entries.iter().map(|e| e.content.clone()).collect();
            combined.content = merged_body.join("\n\n");
            project_memory_entry(&combined, &linked_topics)?
        };
        files.push(projected_hot);
    }

    files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(files)
}

// reason: explicit field list guarantees lossless serialization of all 7 frontmatter metadata keys
#[allow(clippy::too_many_arguments)]
fn render_projected_markdown(
    id: Uuid,
    tier: MemoryTier,
    topic_path: &str,
    version_rev: i64,
    updated_at: DateTime<Utc>,
    author_kind: MemoryAuthorKind,
    source_uri: &str,
    content: &str,
    wikilinks: &[String],
) -> Result<String, AppError> {
    let quoted_topic = serde_json::to_string(topic_path).map_err(|err| {
        AppError::Internal(format!("failed serializing frontmatter topic_path: {err}"))
    })?;
    let quoted_updated_at = serde_json::to_string(&updated_at.to_rfc3339()).map_err(|err| {
        AppError::Internal(format!("failed serializing frontmatter updated_at: {err}"))
    })?;
    let quoted_source_uri = serde_json::to_string(source_uri).map_err(|err| {
        AppError::Internal(format!("failed serializing frontmatter source_uri: {err}"))
    })?;

    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&format!("id: {id}\n"));
    out.push_str(&format!("tier: {}\n", tier.as_str()));
    out.push_str(&format!("topic_path: {quoted_topic}\n"));
    out.push_str(&format!("version_rev: {version_rev}\n"));
    out.push_str(&format!("updated_at: {quoted_updated_at}\n"));
    out.push_str(&format!("author_kind: {}\n", author_kind.as_str()));
    out.push_str(&format!("source_uri: {quoted_source_uri}\n"));
    out.push_str("---\n\n");

    out.push_str(content);

    if !wikilinks.is_empty() {
        out.push_str("\n\n");
        out.push_str(TOPICS_SECTION_HEADER);
        out.push('\n');
        for link in wikilinks {
            out.push_str("- ");
            out.push_str(link);
            out.push('\n');
        }
        out.push('\n');
    } else {
        out.push_str("\n\n");
    }

    out.push_str(FOOTNOTE_PREFIX);
    out.push_str(source_uri);
    out.push('\n');

    Ok(out)
}

/// Parses a projected Obsidian Markdown document back into its structured metadata, wikilinks,
/// source footnote, and lossless body content.
pub fn parse_projected_memory_markdown(raw: &str) -> Result<ParsedProjectedMemory, AppError> {
    let normalized = raw.replace("\r\n", "\n");
    let after_open = normalized.strip_prefix("---\n").ok_or_else(|| {
        AppError::BadRequest(
            "projected memory markdown must start with YAML frontmatter '---'".into(),
        )
    })?;

    let (frontmatter_block, body_block) = split_frontmatter_closing(after_open)?;
    let mut fields: HashMap<String, String> = HashMap::new();
    for line in frontmatter_block.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((key, val)) = trimmed.split_once(':') else {
            return Err(AppError::BadRequest(format!(
                "invalid YAML frontmatter line: '{trimmed}'"
            )));
        };
        let key_clean = key.trim().to_string();
        let val_clean = parse_yaml_scalar(val.trim())?;
        fields.insert(key_clean, val_clean);
    }

    let id_raw = require_field(&fields, "id")?;
    let id = Uuid::parse_str(&id_raw)
        .map_err(|err| AppError::BadRequest(format!("invalid frontmatter id '{id_raw}': {err}")))?;

    let tier_raw = require_field(&fields, "tier")?;
    let tier = MemoryTier::parse(&tier_raw)?;

    let topic_path = require_field(&fields, "topic_path")?;
    if !topic_path.is_empty() {
        let _ = validate_topic_path(&topic_path)?;
    }

    let rev_raw = require_field(&fields, "version_rev")?;
    let version_rev = rev_raw.parse::<i64>().map_err(|err| {
        AppError::BadRequest(format!(
            "invalid frontmatter version_rev '{rev_raw}': {err}"
        ))
    })?;
    if version_rev < 1 {
        return Err(AppError::BadRequest(format!(
            "frontmatter version_rev must be >= 1, got {version_rev}"
        )));
    }

    let updated_raw = require_field(&fields, "updated_at")?;
    let updated_at = DateTime::parse_from_rfc3339(&updated_raw)
        .map_err(|err| {
            AppError::BadRequest(format!(
                "invalid frontmatter updated_at '{updated_raw}': {err}"
            ))
        })?
        .with_timezone(&Utc);

    let author_raw = require_field(&fields, "author_kind")?;
    let author_kind = MemoryAuthorKind::parse(&author_raw)?;

    let source_uri = require_field(&fields, "source_uri")?;
    if source_uri.trim().is_empty() {
        return Err(AppError::BadRequest(
            "frontmatter source_uri must not be empty".into(),
        ));
    }

    let body = body_block.strip_prefix('\n').unwrap_or(body_block);
    let (body_without_footnote, footnote_source_uri) = strip_source_footnote(body);
    let (content, section_wikilinks) = strip_topics_section(body_without_footnote)?;

    let mut wikilinks = section_wikilinks;
    for inline_link in extract_wikilinks(&content) {
        if !wikilinks.contains(&inline_link) {
            wikilinks.push(inline_link);
        }
    }

    Ok(ParsedProjectedMemory {
        id,
        tier,
        topic_path,
        version_rev,
        updated_at,
        author_kind,
        source_uri,
        content,
        wikilinks,
        footnote_source_uri,
    })
}

fn split_frontmatter_closing(after_open: &str) -> Result<(&str, &str), AppError> {
    if let Some(pos) = after_open.find("\n---\n") {
        let fm = &after_open[..pos];
        let rest = &after_open[pos + 5..];
        return Ok((fm, rest));
    }
    if let Some(fm) = after_open.strip_suffix("\n---") {
        return Ok((fm, ""));
    }
    Err(AppError::BadRequest(
        "projected memory markdown is missing closing YAML frontmatter delimiter '---'".into(),
    ))
}

fn require_field(fields: &HashMap<String, String>, key: &str) -> Result<String, AppError> {
    fields
        .get(key)
        .cloned()
        .ok_or_else(|| AppError::BadRequest(format!("missing required frontmatter field '{key}'")))
}

fn parse_yaml_scalar(raw: &str) -> Result<String, AppError> {
    if raw.starts_with('"') && raw.ends_with('"') && raw.len() >= 2 {
        serde_json::from_str::<String>(raw).map_err(|err| {
            AppError::BadRequest(format!("invalid quoted YAML value '{raw}': {err}"))
        })
    } else if raw.starts_with('\'') && raw.ends_with('\'') && raw.len() >= 2 {
        Ok(raw[1..raw.len() - 1].replace("''", "'"))
    } else {
        Ok(raw.to_string())
    }
}

fn strip_source_footnote(body: &str) -> (&str, Option<String>) {
    let trimmed_end = body.trim_end_matches('\n');
    let Some(last_nl) = trimmed_end.rfind('\n') else {
        if let Some(uri) = trimmed_end.strip_prefix(FOOTNOTE_PREFIX) {
            return ("", Some(uri.trim().to_string()));
        }
        return (body, None);
    };
    let last_line = &trimmed_end[last_nl + 1..];
    if let Some(uri) = last_line.strip_prefix(FOOTNOTE_PREFIX) {
        let prefix = trimmed_end[..last_nl]
            .strip_suffix('\n')
            .unwrap_or(&trimmed_end[..last_nl]);
        (prefix, Some(uri.trim().to_string()))
    } else {
        (trimmed_end, None)
    }
}

fn strip_topics_section(body: &str) -> Result<(String, Vec<String>), AppError> {
    let marker = format!("\n\n{TOPICS_SECTION_HEADER}\n");
    let Some(idx) = body.rfind(&marker) else {
        return Ok((body.to_string(), Vec::new()));
    };

    let tail = &body[idx + marker.len()..];
    let mut links = Vec::new();
    for line in tail.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some(rest) = trimmed.strip_prefix("- ") else {
            // Not a pure generated topics section; preserve body untouched.
            return Ok((body.to_string(), Vec::new()));
        };
        let Some(inner) = rest.strip_prefix("[[").and_then(|s| s.strip_suffix("]]")) else {
            return Ok((body.to_string(), Vec::new()));
        };
        validate_wikilink_target(inner)?;
        links.push(inner.to_string());
    }

    Ok((body[..idx].to_string(), links))
}

fn validate_wikilink_target(target: &str) -> Result<(), AppError> {
    if let Some(topic) = target.strip_prefix(&format!("{MEMORY_TOPICS_DIR}/")) {
        let _ = validate_topic_path(topic)?;
    } else if target.contains("..") || target.contains('\\') || target.starts_with('/') {
        return Err(AppError::BadRequest(format!(
            "invalid wikilink target '{target}'"
        )));
    }
    Ok(())
}

fn extract_wikilinks(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("[[") {
        let after_start = &rest[start + 2..];
        let Some(end) = after_start.find("]]") else {
            break;
        };
        let candidate = after_start[..end].trim();
        if !candidate.is_empty() {
            out.push(candidate.to_string());
        }
        rest = &after_start[end + 2..];
    }
    out
}

impl ParsedProjectedMemory {
    /// Converts a parsed projected Markdown document into a controlled [`ProjectionWritebackRequest`]
    /// bound to the document's `version_rev` for optimistic CAS verification.
    pub fn into_writeback_request(self) -> Result<ProjectionWritebackRequest, AppError> {
        let req = ProjectionWritebackRequest {
            entry_id: self.id,
            expected_rev: self.version_rev,
            content: self.content,
            topic_path: self.topic_path,
        };
        req.validate()?;
        Ok(req)
    }
}

impl ProjectionWritebackRequest {
    /// Parses a modified Obsidian Markdown projection directly into a validated
    /// [`ProjectionWritebackRequest`] ready for `MemoryHub` CAS execution.
    pub fn from_projected_markdown(raw: &str) -> Result<Self, AppError> {
        let parsed = parse_projected_memory_markdown(raw)?;
        parsed.into_writeback_request()
    }

    /// Validates writeback invariants (`expected_rev >= 1`, non-empty `content`, and safe `topic_path`).
    pub fn validate(&self) -> Result<(), AppError> {
        if self.expected_rev < 1 {
            return Err(AppError::BadRequest(format!(
                "writeback expected_rev must be >= 1, got {}",
                self.expected_rev
            )));
        }
        if self.content.trim().is_empty() {
            return Err(AppError::BadRequest(
                "writeback content must not be empty".into(),
            ));
        }
        if !self.topic_path.is_empty() {
            let _ = validate_topic_path(&self.topic_path)?;
        }
        Ok(())
    }

    /// Converts this writeback request into a [`MemoryUpdateRequest`] with `expected_rev`
    /// populated so `MemoryHub::update_entry_cas` enforces optimistic locking (HTTP 409 on conflict).
    pub fn to_memory_update_request(&self) -> Result<MemoryUpdateRequest, AppError> {
        self.validate()?;
        let topic_path = if self.topic_path.is_empty() {
            None
        } else {
            Some(validate_topic_path(&self.topic_path)?)
        };
        Ok(MemoryUpdateRequest {
            content: Some(self.content.clone()),
            topic_path,
            expected_rev: Some(self.expected_rev),
            ..MemoryUpdateRequest::default()
        })
    }
}

/// Evaluates optimistic CAS pre-conditions for a [`ProjectionWritebackRequest`] against the
/// current PG17 [`MemoryEntryView`], returning a 409 [`MemoryConflictBody`] payload on mismatch.
pub fn check_writeback_cas(
    req: &ProjectionWritebackRequest,
    current: &MemoryEntryView,
) -> Result<(), Box<MemoryConflictBody>> {
    if current.id != req.entry_id || current.version_rev != req.expected_rev {
        return Err(Box::new(MemoryConflictBody {
            error: format!(
                "memory projection writeback conflict (409): expected_rev {} does not match current_rev {}",
                req.expected_rev, current.version_rev
            ),
            expected_rev: req.expected_rev,
            current_rev: current.version_rev,
            latest: current.clone(),
        }));
    }
    Ok(())
}

/// Executes a validated [`ProjectionWritebackRequest`] through a caller-supplied `MemoryHub` CAS
/// closure, returning [`ProjectionWritebackOutcome::Conflict`] (HTTP 409) when revisions diverge.
pub fn apply_projection_writeback<F>(
    req: &ProjectionWritebackRequest,
    cas_apply: F,
) -> Result<ProjectionWritebackOutcome, AppError>
where
    F: FnOnce(
        Uuid,
        MemoryUpdateRequest,
    ) -> Result<Result<MemoryEntryView, MemoryConflictBody>, AppError>,
{
    let update_req = req.to_memory_update_request()?;
    match cas_apply(req.entry_id, update_req)? {
        Ok(updated) => Ok(ProjectionWritebackOutcome::Applied(updated)),
        Err(conflict) => Ok(ProjectionWritebackOutcome::Conflict(conflict)),
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use fdbase_proto::dto::memory::MemoryKind;
    use fdbase_proto::{OrgId, SpaceId, UserId};

    use super::*;

    fn sample_entry(
        tier: MemoryTier,
        topic_path: &str,
        content: &str,
        version_rev: i64,
        source_uri: &str,
    ) -> MemoryEntryView {
        let ts = Utc.with_ymd_and_hms(2026, 12, 31, 18, 0, 0).single();
        let updated_at = ts.unwrap_or_else(Utc::now);
        MemoryEntryView {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            provider_id: "builtin.space".to_string(),
            strategy_skill_slug: "memory-default-personal".to_string(),
            kind: MemoryKind::Decision,
            tier,
            topic_path: topic_path.to_string(),
            summary_line: "PG17 SSOT".to_string(),
            content_fingerprint: "fp-test".to_string(),
            author_kind: MemoryAuthorKind::User,
            token_estimate: 24,
            redaction_count: 0,
            version_rev,
            content: content.to_string(),
            source_uri: source_uri.to_string(),
            source_label: "ADR-0006".to_string(),
            tags: vec!["pg17".to_string()],
            created_by: Some(UserId::new()),
            created_at: updated_at,
            updated_at,
        }
    }

    #[test]
    fn hot_and_cold_projection_roundtrips_frontmatter_wikilinks_and_fdb_footnote_losslessly()
    -> Result<(), Box<dyn std::error::Error>> {
        let space_id = SpaceId::new();
        let hot_uri = format!("fdb://{space_id}/kb/doc/adr-0006");
        let cold_uri = format!("fdb://{space_id}/kb/doc/storage-guide");

        let hot = sample_entry(
            MemoryTier::HotIndex,
            "index/core",
            "PostgreSQL 17 is the single SSOT.\nNever bypass MemoryHub CAS.",
            3,
            &hot_uri,
        );
        let cold = sample_entry(
            MemoryTier::ColdNote,
            "decisions/storage",
            "Use PG17 with pg_trgm fallback.\nNo SQLite dual engine.",
            2,
            &cold_uri,
        );

        let files = project_space_memories(&[hot.clone(), cold.clone()])?;
        assert_eq!(files.len(), 2);

        let hot_file = files
            .iter()
            .find(|f| f.rel_path == MEMORY_HOT_INDEX_PATH)
            .ok_or("missing memory/MEMORY.md")?;
        let cold_file = files
            .iter()
            .find(|f| f.rel_path == "memory/topics/decisions/storage.md")
            .ok_or("missing memory/topics/decisions/storage.md")?;

        assert!(
            hot_file
                .content_md
                .contains("[[memory/topics/decisions/storage]]")
        );
        assert!(
            hot_file
                .content_md
                .contains(&format!("[^source]: {hot_uri}"))
        );
        assert!(
            cold_file
                .content_md
                .contains(&format!("[^source]: {cold_uri}"))
        );

        let parsed_hot = parse_projected_memory_markdown(&hot_file.content_md)?;
        assert_eq!(parsed_hot.id, hot.id);
        assert_eq!(parsed_hot.tier, MemoryTier::HotIndex);
        assert_eq!(parsed_hot.topic_path, "index/core");
        assert_eq!(parsed_hot.version_rev, 3);
        assert_eq!(parsed_hot.updated_at, hot.updated_at);
        assert_eq!(parsed_hot.author_kind, MemoryAuthorKind::User);
        assert_eq!(parsed_hot.source_uri, hot_uri);
        assert_eq!(
            parsed_hot.footnote_source_uri.as_deref(),
            Some(hot_uri.as_str())
        );
        assert_eq!(parsed_hot.content, hot.content);
        assert_eq!(
            parsed_hot.wikilinks,
            vec!["memory/topics/decisions/storage".to_string()]
        );

        let parsed_cold = parse_projected_memory_markdown(&cold_file.content_md)?;
        assert_eq!(parsed_cold.id, cold.id);
        assert_eq!(parsed_cold.tier, MemoryTier::ColdNote);
        assert_eq!(parsed_cold.topic_path, "decisions/storage");
        assert_eq!(parsed_cold.version_rev, 2);
        assert_eq!(parsed_cold.updated_at, cold.updated_at);
        assert_eq!(parsed_cold.author_kind, MemoryAuthorKind::User);
        assert_eq!(parsed_cold.source_uri, cold_uri);
        assert_eq!(
            parsed_cold.footnote_source_uri.as_deref(),
            Some(cold_uri.as_str())
        );
        assert_eq!(parsed_cold.content, cold.content);
        assert!(parsed_cold.wikilinks.is_empty());

        Ok(())
    }

    #[test]
    fn validate_topic_path_blocks_traversal_absolute_empty_and_control_chars()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            validate_topic_path("decisions/storage")?,
            "decisions/storage"
        );
        assert_eq!(validate_topic_path("ops/runbook_v2")?, "ops/runbook_v2");
        assert_eq!(
            format_topic_wikilink("decisions/storage")?,
            "[[memory/topics/decisions/storage]]"
        );

        let malicious = [
            "",
            "   ",
            "../secret",
            "decisions/../../etc/passwd",
            "..\\windows\\system32",
            "a\\b",
            "/etc/passwd",
            "C:/Windows/System32",
            "a//b",
            "decisions/",
            "/decisions",
            "decisions/./storage",
            "decisions/.git/config",
            "decisions/foo\0bar",
            "decisions/foo\nbar",
            "decisions/foo\rbar",
            "decisions/foo\tbar",
            "decisions/\u{202E}evil",
            "decisions/bad[[link]]",
            "decisions/ leading",
        ];

        for bad in malicious {
            assert!(
                validate_topic_path(bad).is_err(),
                "expected validate_topic_path to reject '{bad:?}'"
            );
        }

        // Frontmatter with traversal topic_path must also be rejected on parse.
        let bad_md = "---\n\
id: 550e8400-e29b-41d4-a716-446655440000\n\
tier: cold_note\n\
topic_path: \"../escape\"\n\
version_rev: 1\n\
updated_at: \"2026-12-31T18:00:00Z\"\n\
author_kind: user\n\
source_uri: \"fdb://space/kb/doc/1\"\n\
---\n\nBody\n\n[^source]: fdb://space/kb/doc/1\n";
        assert!(parse_projected_memory_markdown(bad_md).is_err());

        Ok(())
    }

    #[test]
    fn concurrent_writeback_detects_revision_mismatch_and_returns_409_conflict()
    -> Result<(), Box<dyn std::error::Error>> {
        let space_id = SpaceId::new();
        let uri = format!("fdb://{space_id}/kb/doc/adr-0006");
        let entry_v2 = sample_entry(
            MemoryTier::ColdNote,
            "decisions/storage",
            "Initial PG17 note",
            2,
            &uri,
        );

        let projected = project_memory_entry(&entry_v2, &[])?;
        let edited_md = projected
            .content_md
            .replace("Initial PG17 note", "Edited from Obsidian");

        let wb_req = ProjectionWritebackRequest::from_projected_markdown(&edited_md)?;
        assert_eq!(wb_req.entry_id, entry_v2.id);
        assert_eq!(wb_req.expected_rev, 2);
        assert_eq!(wb_req.content, "Edited from Obsidian");
        assert_eq!(wb_req.topic_path, "decisions/storage");

        // Simulate another writer advancing PG17 to version_rev = 3 before writeback arrives.
        let mut latest_v3 = entry_v2.clone();
        latest_v3.version_rev = 3;
        latest_v3.content = "Concurrent update from web UI".to_string();

        let outcome = apply_projection_writeback(&wb_req, |entry_id, update_req| {
            assert_eq!(entry_id, entry_v2.id);
            assert_eq!(update_req.expected_rev, Some(2));
            match check_writeback_cas(&wb_req, &latest_v3) {
                Ok(()) => Ok(Ok(latest_v3.clone())),
                Err(conflict) => Ok(Err(*conflict)),
            }
        })?;

        match outcome {
            ProjectionWritebackOutcome::Conflict(conflict) => {
                assert_eq!(conflict.expected_rev, 2);
                assert_eq!(conflict.current_rev, 3);
                assert_eq!(conflict.latest.version_rev, 3);
                assert_eq!(conflict.latest.content, "Concurrent update from web UI");
                assert!(conflict.error.contains("409"));
            }
            ProjectionWritebackOutcome::Applied(_) => {
                return Err("expected 409 conflict when expected_rev is stale".into());
            }
        }

        // Retrying with the latest version_rev = 3 succeeds via CAS.
        let retry_req = ProjectionWritebackRequest {
            entry_id: entry_v2.id,
            expected_rev: 3,
            content: "Merged edit from Obsidian".to_string(),
            topic_path: "decisions/storage".to_string(),
        };
        let applied_outcome = apply_projection_writeback(&retry_req, |_id, update_req| {
            assert_eq!(update_req.expected_rev, Some(3));
            check_writeback_cas(&retry_req, &latest_v3)
                .map(|()| {
                    let mut next = latest_v3.clone();
                    next.version_rev = 4;
                    next.content = retry_req.content.clone();
                    next
                })
                .map_or_else(|c| Ok(Err(*c)), |v| Ok(Ok(v)))
        })?;

        match applied_outcome {
            ProjectionWritebackOutcome::Applied(updated) => {
                assert_eq!(updated.version_rev, 4);
                assert_eq!(updated.content, "Merged edit from Obsidian");
            }
            ProjectionWritebackOutcome::Conflict(_) => {
                return Err("expected CAS writeback to succeed when expected_rev matches".into());
            }
        }

        Ok(())
    }
}
