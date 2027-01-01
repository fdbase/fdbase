//! Deterministic frozen-opening and warm-patch rendering for Prompt Cache stability (zero I/O).

use std::cmp::Reverse;
use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::tokens::estimate_tokens;

/// Maximum number of memory pointers included in a single `<warm_patch>` notification line.
pub const MAX_WARM_PATCH_ITEMS: usize = 5;

const MAX_WARM_SUMMARY_CHARS: usize = 80;
const MAX_TRUNCATION_PREVIEW_ITEMS: usize = 3;

/// A hot-tier memory entry candidate for session-opening injection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpeningHotEntry {
    pub id: String,
    pub title: String,
    pub topic_path: Option<String>,
    pub content: String,
}

/// A cold-tier memory entry candidate for the compact session-opening directory index.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpeningColdEntry {
    pub id: String,
    pub topic_path: String,
    pub summary_line: String,
    pub updated_at: DateTime<Utc>,
}

/// Category of hot-cache out-of-band change announced via `<warm_patch>` without mutating `<system>`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WarmPatchKind {
    Memory,
    Skills,
    Profile,
    Instructions,
    Connectors,
    ComputeNodes,
    Settings,
}

impl WarmPatchKind {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Memory => "memory",
            Self::Skills => "skills",
            Self::Profile => "profile",
            Self::Instructions => "instructions",
            Self::Connectors => "connectors",
            Self::ComputeNodes => "compute_nodes",
            Self::Settings => "settings",
        }
    }

    #[must_use]
    const fn lead_label(self) -> &'static str {
        match self {
            Self::Memory => "Updated space memories",
            Self::Skills => "Updated skills",
            Self::Profile => "Updated profile",
            Self::Instructions => "Updated instructions",
            Self::Connectors => "Updated connectors",
            Self::ComputeNodes => "Updated compute nodes",
            Self::Settings => "Updated settings",
        }
    }

    #[must_use]
    const fn tail_hint(self) -> &'static str {
        match self {
            Self::Memory => "Call memory_recall if relevant.",
            Self::Skills => "Inspect updated skill definitions if relevant.",
            Self::Profile => "Apply updated profile preferences on this turn.",
            Self::Instructions => "Follow updated instructions without rebuilding system prefix.",
            Self::Connectors => {
                "Updated MCP/connector availability applies to subsequent tool calls."
            }
            Self::ComputeNodes => "Updated compute node status applies to remote dispatch calls.",
            Self::Settings => "Updated workspace settings apply to subsequent actions.",
        }
    }
}

/// A compact pointer describing an out-of-band update for incremental warm-patch notices.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WarmPatchItem {
    pub id: String,
    pub topic_path: Option<String>,
    pub summary: String,
}

/// Output of [`render_frozen_opening`], ready to inject once into the session `<memory>` block.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FrozenOpening {
    pub rendered_text: String,
    pub hot_loaded: usize,
    pub hot_omitted: usize,
    pub cold_listed: usize,
    pub cold_omitted: usize,
    pub estimated_tokens: usize,
}

/// Renders the frozen session-opening `<memory>` body from hot entries and cold index entries.
///
/// - Hot entries are loaded in order up to the hard cap `hot_token_cap.saturating_mul(2)`.
///   When exceeded, loading stops cleanly and an explicit non-silent truncation notice is appended.
/// - Cold entries are rendered within `index_token_cap`. When over budget, top-level `topic_path`
///   folder counts are emitted first, followed by entries prioritized by
///   `(!topic_matches_focus, Reverse(updated_at))` up to budget, with an explicit remaining count.
#[must_use]
pub fn render_frozen_opening(
    hot_entries: &[OpeningHotEntry],
    cold_entries: &[OpeningColdEntry],
    focus_topic: Option<&str>,
    hot_token_cap: usize,
    index_token_cap: usize,
) -> FrozenOpening {
    let mut sections: Vec<String> = Vec::new();

    let (hot_loaded, hot_omitted) = render_hot_section(hot_entries, hot_token_cap, &mut sections);
    let (cold_listed, cold_omitted) =
        render_cold_section(cold_entries, focus_topic, index_token_cap, &mut sections);

    let rendered_text = sections.join("\n\n");
    let estimated_tokens = estimate_tokens(&rendered_text);

    FrozenOpening {
        rendered_text,
        hot_loaded,
        hot_omitted,
        cold_listed,
        cold_omitted,
        estimated_tokens,
    }
}

/// Renders a single compact `<warm_patch kind="memory">` line announcing up to 5 updated memory
/// pointers without embedding full memory bodies. Returns `None` when `items` is empty.
#[must_use]
pub fn render_warm_patch(items: &[WarmPatchItem]) -> Option<String> {
    render_warm_patch_for_kind(WarmPatchKind::Memory, items)
}

/// Renders a single compact `<warm_patch kind="...">` line for any of the 7 hot-cache change
/// categories (`memory`, `skills`, `profile`, `instructions`, `connectors`, `compute_nodes`,
/// `settings`), allowing hot-period configuration changes without mutating `<system>` or `tools`.
#[must_use]
pub fn render_warm_patch_for_kind(kind: WarmPatchKind, items: &[WarmPatchItem]) -> Option<String> {
    if items.is_empty() {
        return None;
    }

    let shown_count = items.len().min(MAX_WARM_PATCH_ITEMS);
    let mut pointers = Vec::with_capacity(shown_count);
    for item in items.iter().take(shown_count) {
        let short_summary = compact_single_line(&item.summary, MAX_WARM_SUMMARY_CHARS);
        let pointer = match item.topic_path.as_deref().map(str::trim) {
            Some(topic) if !topic.is_empty() && !short_summary.is_empty() => {
                format!("{topic} ({}) — {short_summary}", item.id)
            }
            Some(topic) if !topic.is_empty() => format!("{topic} ({})", item.id),
            _ if !short_summary.is_empty() => format!("{} — {short_summary}", item.id),
            _ => item.id.clone(),
        };
        pointers.push(pointer);
    }

    let overflow = items.len().saturating_sub(shown_count);
    let list_text = if overflow > 0 {
        format!("{}, and {overflow} more", pointers.join("; "))
    } else {
        pointers.join("; ")
    };

    Some(format!(
        "<warm_patch kind=\"{}\">{}: {list_text}. {}</warm_patch>",
        kind.as_str(),
        kind.lead_label(),
        kind.tail_hint()
    ))
}

fn render_hot_section(
    hot_entries: &[OpeningHotEntry],
    hot_token_cap: usize,
    sections: &mut Vec<String>,
) -> (usize, usize) {
    if hot_entries.is_empty() {
        return (0, 0);
    }

    let hard_cap = hot_token_cap.saturating_mul(2);
    let mut lines = Vec::new();
    let mut used_tokens = 0usize;
    let mut loaded = 0usize;

    for entry in hot_entries {
        let line = format_hot_line(entry);
        let line_tokens = estimate_tokens(&line);
        if used_tokens.saturating_add(line_tokens) > hard_cap {
            break;
        }
        used_tokens = used_tokens.saturating_add(line_tokens);
        lines.push(line);
        loaded += 1;
    }

    let omitted = hot_entries.len().saturating_sub(loaded);
    if omitted > 0 {
        let preview = hot_entries
            .iter()
            .skip(loaded)
            .take(MAX_TRUNCATION_PREVIEW_ITEMS)
            .map(hot_preview_label)
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!(
            "({omitted} more hot memory entries not loaded: {preview}. Call memory_recall to inspect.)"
        ));
    }

    if !lines.is_empty() {
        sections.push(format!("## Hot Memory\n{}", lines.join("\n")));
    }

    (loaded, omitted)
}

fn render_cold_section(
    cold_entries: &[OpeningColdEntry],
    focus_topic: Option<&str>,
    index_token_cap: usize,
    sections: &mut Vec<String>,
) -> (usize, usize) {
    if cold_entries.is_empty() {
        return (0, 0);
    }

    let normalized_focus = focus_topic
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);

    let mut ordered: Vec<&OpeningColdEntry> = cold_entries.iter().collect();
    ordered.sort_by(|a, b| {
        let a_miss = !topic_matches_focus(&a.topic_path, normalized_focus.as_deref());
        let b_miss = !topic_matches_focus(&b.topic_path, normalized_focus.as_deref());
        a_miss
            .cmp(&b_miss)
            .then_with(|| Reverse(a.updated_at).cmp(&Reverse(b.updated_at)))
            .then_with(|| a.id.cmp(&b.id))
    });

    let formatted: Vec<(String, usize)> = ordered
        .iter()
        .map(|entry| {
            let line = format_cold_line(entry);
            let tokens = estimate_tokens(&line);
            (line, tokens)
        })
        .collect();

    let total_tokens: usize = formatted
        .iter()
        .map(|(_, t)| *t)
        .fold(0usize, usize::saturating_add);

    if total_tokens <= index_token_cap {
        let lines = formatted
            .into_iter()
            .map(|(line, _)| line)
            .collect::<Vec<_>>();
        let listed = lines.len();
        sections.push(format!("## Cold Memory Index\n{}", lines.join("\n")));
        return (listed, 0);
    }

    let mut lines = Vec::new();
    let folder_line = format_top_level_folder_counts(cold_entries);
    let mut used_tokens = estimate_tokens(&folder_line);
    lines.push(folder_line);

    let mut listed = 0usize;
    for (line, tokens) in formatted {
        if used_tokens.saturating_add(tokens) > index_token_cap {
            break;
        }
        used_tokens = used_tokens.saturating_add(tokens);
        lines.push(line);
        listed += 1;
    }

    let omitted = cold_entries.len().saturating_sub(listed);
    if omitted > 0 {
        lines.push(format!(
            "({omitted} more cold memory entries not listed. Call memory_recall to inspect.)"
        ));
    }

    sections.push(format!("## Cold Memory Index\n{}", lines.join("\n")));
    (listed, omitted)
}

fn format_hot_line(entry: &OpeningHotEntry) -> String {
    let title = entry.title.trim();
    let content = entry.content.trim();
    match entry.topic_path.as_deref().map(str::trim) {
        Some(topic) if !topic.is_empty() && !title.is_empty() => {
            format!("- [{}] ({topic}) {title}: {content}", entry.id)
        }
        Some(topic) if !topic.is_empty() => format!("- [{}] ({topic}) {content}", entry.id),
        _ if !title.is_empty() => format!("- [{}] {title}: {content}", entry.id),
        _ => format!("- [{}] {content}", entry.id),
    }
}

fn hot_preview_label(entry: &OpeningHotEntry) -> String {
    let title = entry.title.trim();
    if !title.is_empty() {
        title.to_string()
    } else if let Some(topic) = entry
        .topic_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        topic.to_string()
    } else {
        entry.id.clone()
    }
}

fn format_cold_line(entry: &OpeningColdEntry) -> String {
    let summary = compact_single_line(&entry.summary_line, 160);
    format!("- [{}] {}: {summary}", entry.id, entry.topic_path.trim())
}

fn format_top_level_folder_counts(cold_entries: &[OpeningColdEntry]) -> String {
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for entry in cold_entries {
        let trimmed = entry.topic_path.trim().trim_start_matches('/');
        let top = trimmed
            .split('/')
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("general");
        *counts.entry(top).or_insert(0) += 1;
    }

    let summary = counts
        .into_iter()
        .map(|(folder, count)| format!("{folder} ({count})"))
        .collect::<Vec<_>>()
        .join(", ");
    format!("Topics: {summary}")
}

fn topic_matches_focus(topic_path: &str, normalized_focus: Option<&str>) -> bool {
    let Some(focus) = normalized_focus else {
        return false;
    };
    let topic = topic_path.trim().trim_matches('/').to_lowercase();
    let focus_clean = focus.trim_matches('/');
    if topic == focus_clean {
        return true;
    }
    topic
        .strip_prefix(focus_clean)
        .is_some_and(|rest| rest.starts_with('/'))
}

fn compact_single_line(text: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut prev_ws = true;
    let mut count = 0usize;
    let mut truncated = false;

    for ch in text.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                if count >= max_chars {
                    truncated = true;
                    break;
                }
                out.push(' ');
                count += 1;
                prev_ws = true;
            }
        } else {
            if count >= max_chars {
                truncated = true;
                break;
            }
            out.push(ch);
            count += 1;
            prev_ws = false;
        }
    }

    let trimmed = out.trim_end();
    if truncated {
        format!("{trimmed}…")
    } else {
        trimmed.to_string()
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    fn ts(hour: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2027, 1, 1, hour, 0, 0)
            .single()
            .unwrap_or_else(Utc::now)
    }

    #[test]
    fn enforces_2x_hot_token_cap_with_explicit_truncation_notice() {
        let hot: Vec<OpeningHotEntry> = (0..6)
            .map(|i| OpeningHotEntry {
                id: format!("hot-{i}"),
                title: format!("Rule {i}"),
                topic_path: Some("decisions/core".to_string()),
                content: "Keep PostgreSQL 17 as single source of truth for space memory. "
                    .repeat(4),
            })
            .collect();

        // Hard cap = 80 * 2 = 160 tokens; each entry is ~65 tokens so only ~2 fit.
        let opening = render_frozen_opening(&hot, &[], None, 80, 200);
        assert!(opening.hot_loaded >= 1 && opening.hot_loaded < hot.len());
        assert_eq!(opening.hot_loaded + opening.hot_omitted, hot.len());
        assert!(
            opening
                .rendered_text
                .contains("more hot memory entries not loaded:")
        );
        assert!(
            opening
                .rendered_text
                .contains("Call memory_recall to inspect.")
        );
    }

    #[test]
    fn prioritizes_focus_topic_and_emits_folder_counts_when_cold_over_budget() {
        let cold = vec![
            OpeningColdEntry {
                id: "c1".to_string(),
                topic_path: "reference/infra".to_string(),
                summary_line: "Infrastructure deployment runbook and PG17 backup schedule."
                    .to_string(),
                updated_at: ts(12),
            },
            OpeningColdEntry {
                id: "c2".to_string(),
                topic_path: "decisions/auth".to_string(),
                summary_line: "Authentication uses Argon2id and session-bound PromptNonce."
                    .to_string(),
                updated_at: ts(8),
            },
            OpeningColdEntry {
                id: "c3".to_string(),
                topic_path: "decisions/auth/oauth".to_string(),
                summary_line: "OAuth PKCE flow requirements for desktop and mobile clients."
                    .to_string(),
                updated_at: ts(10),
            },
            OpeningColdEntry {
                id: "c4".to_string(),
                topic_path: "reference/ui".to_string(),
                summary_line: "Tone UI notification dot rules and drawer layout guidelines."
                    .to_string(),
                updated_at: ts(11),
            },
        ];

        let opening = render_frozen_opening(&[], &cold, Some("decisions/auth"), 100, 55);
        assert!(
            opening
                .rendered_text
                .contains("Topics: decisions (2), reference (2)")
        );
        assert!(opening.cold_listed >= 1);
        assert!(opening.cold_omitted >= 1);
        assert_eq!(opening.cold_listed + opening.cold_omitted, cold.len());

        // Focused topic entries (c3 newer than c2) must appear before non-focused newer entries (c1).
        let pos_c3 = opening.rendered_text.find("[c3]");
        assert!(pos_c3.is_some(), "expected focused c3 to be listed first");
        assert!(opening.rendered_text.find("[c1]").is_none());
    }

    #[test]
    fn warm_patch_caps_at_five_pointers_and_returns_none_when_empty() {
        assert_eq!(render_warm_patch(&[]), None);

        let items: Vec<WarmPatchItem> = (1..=7)
            .map(|i| WarmPatchItem {
                id: format!("m-{i}"),
                topic_path: Some(format!("decisions/item-{i}")),
                summary: format!("Updated summary {i}\nwith newline"),
            })
            .collect();

        let rendered = render_warm_patch(&items);
        let text = rendered.as_deref().unwrap_or("");
        assert!(text.starts_with("<warm_patch kind=\"memory\">Updated space memories: "));
        assert!(text.ends_with("Call memory_recall if relevant.</warm_patch>"));
        assert!(text.contains("m-1"));
        assert!(text.contains("m-5"));
        assert!(!text.contains("m-6"));
        assert!(text.contains("and 2 more"));
        assert!(!text.contains('\n'));
    }

    #[test]
    fn warm_patch_supports_all_seven_categories_without_touching_system_prefix() {
        let kinds = [
            (WarmPatchKind::Memory, "memory"),
            (WarmPatchKind::Skills, "skills"),
            (WarmPatchKind::Profile, "profile"),
            (WarmPatchKind::Instructions, "instructions"),
            (WarmPatchKind::Connectors, "connectors"),
            (WarmPatchKind::ComputeNodes, "compute_nodes"),
            (WarmPatchKind::Settings, "settings"),
        ];
        let item = WarmPatchItem {
            id: "mcp-github".to_string(),
            topic_path: Some("connectors/mcp".to_string()),
            summary: "Connected GitHub MCP server".to_string(),
        };
        for (kind, tag) in kinds {
            let rendered =
                render_warm_patch_for_kind(kind, std::slice::from_ref(&item)).unwrap_or_default();
            assert!(
                rendered.starts_with(&format!("<warm_patch kind=\"{tag}\">")),
                "unexpected warm_patch prefix for {tag}: {rendered}"
            );
            assert!(rendered.ends_with("</warm_patch>"));
            assert!(!rendered.contains('\n'));
        }
    }
}
