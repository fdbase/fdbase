//! Read-only virtual Workspace tree node builder for Space memory projection (M4 / ADR-0006).
//!
//! When `core.workspace` is enabled for a Space, renders read-only virtual tree nodes for
//! `memory/MEMORY.md` (hot tier) and `memory/topics/<topic_path>.md` (cold tier).
//! When disabled, silently returns zero nodes (zero ghost `memory/` directories).

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use fdbase_proto::dto::memory::{
    MemoryAuthorKind, MemoryEntryView, MemoryTier, MemoryUpdateRequest,
};
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKSPACE;
use fdbase_proto::dto::workspace::WorkspaceNode;
use fdbase_proto::{AppError, OrgId, SpaceId, WorkspaceNodeId};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

/// Provider plugin identifier stamped on virtual memory projection nodes.
pub const MEMORY_PROJECTION_PROVIDER_PLUGIN: &str = CORE_PLUGIN_WORKSPACE;
/// Virtual read-only folder node kind for `memory/` and `memory/topics/`.
pub const MEMORY_PROJECTION_FOLDER_KIND: &str = "memory_projection_folder";
/// Virtual read-only file node kind for `memory/MEMORY.md` and `memory/topics/<topic_path>.md`.
pub const MEMORY_PROJECTION_FILE_KIND: &str = "memory_projection_file";
/// Canonical root directory name for virtual memory projection.
pub const MEMORY_PROJECTION_ROOT_PATH: &str = "memory";
/// Canonical hot-index file path for virtual memory projection.
pub const MEMORY_PROJECTION_HOT_PATH: &str = "memory/MEMORY.md";
/// Canonical cold-topics directory path for virtual memory projection.
pub const MEMORY_PROJECTION_TOPICS_PATH: &str = "memory/topics";

const MAX_TOPIC_PATH_BYTES: usize = 256;
const POSITION_STEP: f64 = 1000.0;
const TOPICS_SECTION_HEADER: &str = "## Topics";
const FOOTNOTE_PREFIX: &str = "[^source]: ";

/// Controlled external writeback payload applied through `MemoryHub` CAS (`expected_rev`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectionWritebackRequest {
    pub entry_id: Uuid,
    pub expected_rev: i64,
    pub content: String,
    pub topic_path: String,
}

impl ProjectionWritebackRequest {
    /// Parses a modified Markdown projection with YAML frontmatter directly into a validated
    /// [`ProjectionWritebackRequest`] ready for `MemoryHub` CAS execution.
    pub fn from_projected_markdown(raw: &str) -> Result<Self, AppError> {
        let normalized = raw.replace("\r\n", "\n");
        let after_open = normalized.strip_prefix("---\n").ok_or_else(|| {
            AppError::BadRequest(
                "projected memory markdown must start with YAML frontmatter '---'".into(),
            )
        })?;
        let (frontmatter_block, body_block) = if let Some(pos) = after_open.find("\n---\n") {
            (&after_open[..pos], &after_open[pos + 5..])
        } else if let Some(fm) = after_open.strip_suffix("\n---") {
            (fm, "")
        } else {
            return Err(AppError::BadRequest(
                "projected memory markdown is missing closing YAML frontmatter delimiter '---'"
                    .into(),
            ));
        };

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
            let val_clean = parse_yaml_scalar(val.trim())?;
            fields.insert(key.trim().to_string(), val_clean);
        }

        let id_raw = fields
            .get("id")
            .or_else(|| fields.get("fdbase_id"))
            .cloned()
            .ok_or_else(|| {
                AppError::BadRequest("missing required frontmatter field 'id'".into())
            })?;
        let entry_id = Uuid::parse_str(&id_raw).map_err(|err| {
            AppError::BadRequest(format!("invalid frontmatter id '{id_raw}': {err}"))
        })?;

        if let Some(tier_raw) = fields.get("tier") {
            let _ = MemoryTier::parse(tier_raw)?;
        }
        if let Some(author_raw) = fields.get("author_kind") {
            let _ = MemoryAuthorKind::parse(author_raw)?;
        }

        let topic_path = fields.get("topic_path").cloned().unwrap_or_default();
        if !topic_path.is_empty() && !is_valid_projection_topic_path(&topic_path) {
            return Err(AppError::BadRequest(format!(
                "invalid memory topic_path '{topic_path}'"
            )));
        }

        let rev_raw = fields.get("version_rev").cloned().ok_or_else(|| {
            AppError::BadRequest("missing required frontmatter field 'version_rev'".into())
        })?;
        let expected_rev = rev_raw.parse::<i64>().map_err(|err| {
            AppError::BadRequest(format!(
                "invalid frontmatter version_rev '{rev_raw}': {err}"
            ))
        })?;

        let body = body_block.strip_prefix('\n').unwrap_or(body_block);
        let body_without_footnote = strip_source_footnote(body);
        let content = strip_topics_section(body_without_footnote)?;

        let req = Self {
            entry_id,
            expected_rev,
            content,
            topic_path,
        };
        req.validate()?;
        Ok(req)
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
        if !self.topic_path.is_empty() && !is_valid_projection_topic_path(&self.topic_path) {
            return Err(AppError::BadRequest(format!(
                "invalid memory topic_path '{}'",
                self.topic_path
            )));
        }
        Ok(())
    }

    /// Converts this writeback request into a [`MemoryUpdateRequest`] enforcing optimistic CAS.
    pub fn to_memory_update_request(&self) -> Result<MemoryUpdateRequest, AppError> {
        self.validate()?;
        let topic_path = if self.topic_path.is_empty() {
            None
        } else {
            Some(self.topic_path.clone())
        };
        Ok(MemoryUpdateRequest {
            content: Some(self.content.clone()),
            topic_path,
            expected_rev: Some(self.expected_rev),
            ..Default::default()
        })
    }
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

fn strip_source_footnote(body: &str) -> &str {
    let trimmed_end = body.trim_end_matches('\n');
    let Some(last_nl) = trimmed_end.rfind('\n') else {
        if trimmed_end.starts_with(FOOTNOTE_PREFIX) {
            return "";
        }
        return body;
    };
    let last_line = &trimmed_end[last_nl + 1..];
    if last_line.starts_with(FOOTNOTE_PREFIX) {
        trimmed_end[..last_nl]
            .strip_suffix('\n')
            .unwrap_or(&trimmed_end[..last_nl])
    } else {
        trimmed_end
    }
}

fn strip_topics_section(body: &str) -> Result<String, AppError> {
    let marker = format!("\n\n{TOPICS_SECTION_HEADER}\n");
    let Some(idx) = body.rfind(&marker) else {
        return Ok(body.to_string());
    };
    let tail = &body[idx + marker.len()..];
    for line in tail.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some(rest) = trimmed.strip_prefix("- ") else {
            return Ok(body.to_string());
        };
        let Some(inner) = rest.strip_prefix("[[").and_then(|s| s.strip_suffix("]]")) else {
            return Ok(body.to_string());
        };
        if let Some(topic) = inner.strip_prefix(&format!("{MEMORY_PROJECTION_TOPICS_PATH}/")) {
            if !is_valid_projection_topic_path(topic) {
                return Err(AppError::BadRequest(format!(
                    "invalid wikilink target '{inner}'"
                )));
            }
        } else if inner.contains("..") || inner.contains('\\') || inner.starts_with('/') {
            return Err(AppError::BadRequest(format!(
                "invalid wikilink target '{inner}'"
            )));
        }
    }
    Ok(body[..idx].to_string())
}

/// Effective plugin switch state governing whether virtual memory projection nodes are visible.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemoryProjectionPluginsState {
    pub workspace_enabled: bool,
}

impl MemoryProjectionPluginsState {
    /// Returns `true` when `core.workspace` is enabled.
    #[must_use]
    pub const fn is_enabled(self) -> bool {
        self.workspace_enabled
    }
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

/// Validates that `topic_path` is a safe relative path without traversal, empty segments, or
/// control characters.
#[must_use]
pub fn is_valid_projection_topic_path(path: &str) -> bool {
    if path.is_empty() || path.len() > MAX_TOPIC_PATH_BYTES {
        return false;
    }
    if path
        .chars()
        .any(|c| c.is_control() || c == '\0' || is_bidi_control(c))
    {
        return false;
    }
    if path.contains('\\') || path.starts_with('/') || path.ends_with('/') {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    for seg in path.split('/') {
        if seg.is_empty()
            || seg != seg.trim()
            || seg == "."
            || seg == ".."
            || seg.eq_ignore_ascii_case(".git")
            || seg
                .chars()
                .any(|c| matches!(c, '[' | ']' | '|' | '#' | '^' | ':' | '?' | '*' | '<' | '>'))
        {
            return false;
        }
    }
    true
}

/// Computes the canonical read-only virtual `target_uri` for a projected memory path.
#[must_use]
pub fn virtual_projection_target_uri(space_id: SpaceId, rel_path: &str) -> String {
    format!("fdb://{space_id}/memory-projection/{rel_path}")
}

/// Computes a deterministic RFC4122 [`WorkspaceNodeId`] for a virtual memory projection node.
#[must_use]
pub fn virtual_projection_node_id(space_id: SpaceId, rel_path: &str) -> WorkspaceNodeId {
    let uri = virtual_projection_target_uri(space_id, rel_path);
    let digest = Sha256::digest(uri.as_bytes());
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    WorkspaceNodeId::from_uuid(Uuid::from_bytes(bytes))
}

/// Returns `true` when `node` is a read-only virtual memory projection node.
#[must_use]
pub fn is_virtual_memory_projection_node(node: &WorkspaceNode) -> bool {
    node.provider_plugin == MEMORY_PROJECTION_PROVIDER_PLUGIN
        && matches!(
            node.node_kind.as_str(),
            MEMORY_PROJECTION_FOLDER_KIND | MEMORY_PROJECTION_FILE_KIND
        )
}

/// Builds deterministic read-only virtual [`WorkspaceNode`] entries for a Space's active memories.
///
/// - Returns an empty `Vec` immediately when `core.workspace` is disabled
///   (zero ghost `memory/` directories).
/// - Returns an empty `Vec` when there are no projectable active memory entries.
/// - Otherwise emits `memory/` root folder, `memory/MEMORY.md` (when hot entries exist), and
///   `memory/topics/` + `memory/topics/<topic_path>.md` (when cold entries exist).
#[must_use]
pub fn build_virtual_memory_nodes(
    org_id: OrgId,
    space_id: SpaceId,
    plugins: MemoryProjectionPluginsState,
    entries: &[MemoryEntryView],
    base_position: f64,
) -> Vec<WorkspaceNode> {
    if !plugins.is_enabled() || entries.is_empty() {
        return Vec::new();
    }

    let hot_entries: Vec<&MemoryEntryView> = entries
        .iter()
        .filter(|e| e.tier == MemoryTier::HotIndex)
        .collect();

    let mut cold_candidates: Vec<(&MemoryEntryView, String)> = Vec::new();
    for entry in entries.iter().filter(|e| e.tier == MemoryTier::ColdNote) {
        let base_topic = if entry.topic_path.is_empty() {
            let short = &entry.id.simple().to_string()[..8];
            format!("general-{short}")
        } else if is_valid_projection_topic_path(&entry.topic_path) {
            entry.topic_path.clone()
        } else {
            continue;
        };
        cold_candidates.push((entry, base_topic));
    }

    if hot_entries.is_empty() && cold_candidates.is_empty() {
        return Vec::new();
    }

    cold_candidates.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.id.cmp(&b.0.id)));
    let mut topic_counts: HashMap<String, usize> = HashMap::new();
    for (_, topic) in &cold_candidates {
        *topic_counts.entry(topic.clone()).or_insert(0) += 1;
    }

    let (root_created_at, root_updated_at) = aggregate_timestamps(entries);
    let root_id = virtual_projection_node_id(space_id, MEMORY_PROJECTION_ROOT_PATH);

    let mut nodes = Vec::with_capacity(cold_candidates.len() + 3);
    nodes.push(make_virtual_node(
        root_id,
        org_id,
        space_id,
        None,
        base_position,
        MEMORY_PROJECTION_FOLDER_KIND,
        MEMORY_PROJECTION_ROOT_PATH,
        "memory",
        "brain",
        root_created_at,
        root_updated_at,
    ));

    if !hot_entries.is_empty() {
        let (hot_created_at, hot_updated_at) = aggregate_timestamps_refs(&hot_entries);
        let hot_id = virtual_projection_node_id(space_id, MEMORY_PROJECTION_HOT_PATH);
        nodes.push(make_virtual_node(
            hot_id,
            org_id,
            space_id,
            Some(root_id),
            POSITION_STEP,
            MEMORY_PROJECTION_FILE_KIND,
            MEMORY_PROJECTION_HOT_PATH,
            "MEMORY.md",
            "file-text",
            hot_created_at,
            hot_updated_at,
        ));
    }

    if !cold_candidates.is_empty() {
        let cold_refs: Vec<&MemoryEntryView> = cold_candidates.iter().map(|(e, _)| *e).collect();
        let (topics_created_at, topics_updated_at) = aggregate_timestamps_refs(&cold_refs);
        let topics_id = virtual_projection_node_id(space_id, MEMORY_PROJECTION_TOPICS_PATH);
        nodes.push(make_virtual_node(
            topics_id,
            org_id,
            space_id,
            Some(root_id),
            POSITION_STEP * 2.0,
            MEMORY_PROJECTION_FOLDER_KIND,
            MEMORY_PROJECTION_TOPICS_PATH,
            "topics",
            "folder",
            topics_created_at,
            topics_updated_at,
        ));

        for (idx, (entry, base_topic)) in cold_candidates.into_iter().enumerate() {
            let is_dup = topic_counts.get(&base_topic).copied().unwrap_or(0) > 1;
            let unique_topic = if is_dup {
                let short = &entry.id.simple().to_string()[..8];
                format!("{base_topic}-{short}")
            } else {
                base_topic
            };
            let rel_path = format!("{MEMORY_PROJECTION_TOPICS_PATH}/{unique_topic}.md");
            let title = format!("{unique_topic}.md");
            let node_id = virtual_projection_node_id(space_id, &rel_path);
            let pos = ((idx + 1) as f64) * POSITION_STEP;
            nodes.push(make_virtual_node(
                node_id,
                org_id,
                space_id,
                Some(topics_id),
                pos,
                MEMORY_PROJECTION_FILE_KIND,
                &rel_path,
                &title,
                "file-text",
                entry.created_at,
                entry.updated_at,
            ));
        }
    }

    nodes
}

// reason: helper constructs all immutable WorkspaceNode fields for deterministic virtual nodes
#[allow(clippy::too_many_arguments)]
fn make_virtual_node(
    id: WorkspaceNodeId,
    org_id: OrgId,
    space_id: SpaceId,
    parent_id: Option<WorkspaceNodeId>,
    position: f64,
    node_kind: &str,
    rel_path: &str,
    title_cache: &str,
    icon: &str,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
) -> WorkspaceNode {
    WorkspaceNode {
        id,
        org_id,
        space_id,
        parent_id,
        position,
        provider_plugin: MEMORY_PROJECTION_PROVIDER_PLUGIN.to_string(),
        node_kind: node_kind.to_string(),
        target_uri: virtual_projection_target_uri(space_id, rel_path),
        title_cache: title_cache.to_string(),
        icon: Some(icon.to_string()),
        cover_url: None,
        cover_position: 0.5,
        is_pinned: false,
        archived_at: None,
        created_by: None,
        created_at,
        updated_at,
    }
}

fn aggregate_timestamps(entries: &[MemoryEntryView]) -> (DateTime<Utc>, DateTime<Utc>) {
    let refs: Vec<&MemoryEntryView> = entries.iter().collect();
    aggregate_timestamps_refs(&refs)
}

fn aggregate_timestamps_refs(entries: &[&MemoryEntryView]) -> (DateTime<Utc>, DateTime<Utc>) {
    let mut earliest = DateTime::<Utc>::MAX_UTC;
    let mut latest = DateTime::<Utc>::MIN_UTC;
    for entry in entries {
        if entry.created_at < earliest {
            earliest = entry.created_at;
        }
        if entry.updated_at > latest {
            latest = entry.updated_at;
        }
    }
    if earliest == DateTime::<Utc>::MAX_UTC {
        let now = Utc::now();
        (now, now)
    } else {
        (earliest, latest)
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;
    use fdbase_proto::dto::memory::{MemoryAuthorKind, MemoryKind};

    use super::*;

    fn sample_memory(
        org_id: OrgId,
        space_id: SpaceId,
        tier: MemoryTier,
        topic_path: &str,
    ) -> MemoryEntryView {
        let ts = Utc
            .with_ymd_and_hms(2026, 12, 31, 18, 0, 0)
            .single()
            .unwrap_or_else(Utc::now);
        MemoryEntryView {
            id: Uuid::new_v4(),
            org_id,
            space_id,
            provider_id: "builtin.space".to_string(),
            strategy_skill_slug: "memory-default-personal".to_string(),
            kind: MemoryKind::Fact,
            tier,
            topic_path: topic_path.to_string(),
            summary_line: "Summary".to_string(),
            content_fingerprint: "fp".to_string(),
            author_kind: MemoryAuthorKind::User,
            token_estimate: 10,
            redaction_count: 0,
            version_rev: 1,
            content: "Memory content".to_string(),
            source_uri: format!("fdb://{space_id}/kb/doc/1"),
            source_label: "Doc".to_string(),
            tags: vec![],
            created_by: None,
            created_at: ts,
            updated_at: ts,
        }
    }

    #[test]
    fn renders_readonly_memory_tree_when_both_plugins_enabled()
    -> Result<(), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let hot = sample_memory(org_id, space_id, MemoryTier::HotIndex, "core");
        let cold = sample_memory(org_id, space_id, MemoryTier::ColdNote, "decisions/storage");
        let bad_cold = sample_memory(org_id, space_id, MemoryTier::ColdNote, "../escape");

        let nodes = build_virtual_memory_nodes(
            org_id,
            space_id,
            MemoryProjectionPluginsState {
                workspace_enabled: true,
            },
            &[hot, cold, bad_cold],
            5000.0,
        );

        // Expect: memory/ + memory/MEMORY.md + memory/topics/ + memory/topics/decisions/storage.md
        // (traversal cold note '../escape' is silently skipped).
        assert_eq!(nodes.len(), 4);
        assert!(nodes.iter().all(is_virtual_memory_projection_node));

        let root = nodes
            .iter()
            .find(|n| n.title_cache == "memory")
            .ok_or("missing memory root folder")?;
        assert_eq!(root.parent_id, None);
        assert_eq!(root.node_kind, MEMORY_PROJECTION_FOLDER_KIND);
        assert_eq!(
            root.target_uri,
            format!("fdb://{space_id}/memory-projection/memory")
        );

        let hot_node = nodes
            .iter()
            .find(|n| n.title_cache == "MEMORY.md")
            .ok_or("missing MEMORY.md node")?;
        assert_eq!(hot_node.parent_id, Some(root.id));
        assert_eq!(hot_node.node_kind, MEMORY_PROJECTION_FILE_KIND);
        assert_eq!(
            hot_node.target_uri,
            format!("fdb://{space_id}/memory-projection/memory/MEMORY.md")
        );

        let topics_folder = nodes
            .iter()
            .find(|n| n.title_cache == "topics")
            .ok_or("missing topics folder")?;
        assert_eq!(topics_folder.parent_id, Some(root.id));

        let cold_node = nodes
            .iter()
            .find(|n| n.title_cache == "decisions/storage.md")
            .ok_or("missing decisions/storage.md node")?;
        assert_eq!(cold_node.parent_id, Some(topics_folder.id));
        assert_eq!(
            cold_node.target_uri,
            format!("fdb://{space_id}/memory-projection/memory/topics/decisions/storage.md")
        );

        // Calling again produces identical deterministic node IDs.
        let again = build_virtual_memory_nodes(
            org_id,
            space_id,
            MemoryProjectionPluginsState {
                workspace_enabled: true,
            },
            &[
                sample_memory(org_id, space_id, MemoryTier::HotIndex, "core"),
                sample_memory(org_id, space_id, MemoryTier::ColdNote, "decisions/storage"),
            ],
            5000.0,
        );
        assert_eq!(again[0].id, root.id);
        assert_eq!(again[1].id, hot_node.id);

        Ok(())
    }

    #[test]
    fn hides_memory_projection_silently_with_zero_ghost_nodes_when_plugin_disabled() {
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let entries = vec![
            sample_memory(org_id, space_id, MemoryTier::HotIndex, "core"),
            sample_memory(org_id, space_id, MemoryTier::ColdNote, "decisions/storage"),
        ];

        // core.workspace disabled -> 0 nodes, 0 ghost memory/ folder.
        let workspace_off = build_virtual_memory_nodes(
            org_id,
            space_id,
            MemoryProjectionPluginsState {
                workspace_enabled: false,
            },
            &entries,
            1000.0,
        );
        assert!(workspace_off.is_empty());

        // Enabled but empty memories -> 0 ghost directories.
        let empty_entries = build_virtual_memory_nodes(
            org_id,
            space_id,
            MemoryProjectionPluginsState {
                workspace_enabled: true,
            },
            &[],
            1000.0,
        );
        assert!(empty_entries.is_empty());
    }
}
