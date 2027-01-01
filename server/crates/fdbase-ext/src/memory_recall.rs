//! E4 pluggable vector/hybrid recall slot (`MemoryVectorRecallPlugin` + RRF fusion) and
//! `search_history(from, where)` raw conversation snippet lookup (zero vector DB, zero hardcoded
//! embeddings — Red Line 2).

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use fdbase_platform::memory::eval_bench::{DEFAULT_RRF_K, rrf_fuse};
use fdbase_proto::dto::memory::MemoryRecallHit;
use fdbase_proto::{AppError, OrgId, SpaceId};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use uuid::Uuid;

use crate::memory::MemoryHub;
use crate::memory_helpers::{escape_ilike, extract_recall_ilike_patterns};
use crate::memory_versions::{MEMORY_ENTRY_SELECT_COLS, map_col_err, row_to_memory_entry};
use crate::tools::BoxFuture;

/// Default limit for `search_history`.
pub const DEFAULT_HISTORY_SEARCH_LIMIT: i64 = 20;
/// Maximum limit for `search_history`.
pub const MAX_HISTORY_SEARCH_LIMIT: i64 = 100;
/// Maximum characters returned in a single history message snippet.
pub const MAX_HISTORY_SNIPPET_CHARS: usize = 320;

/// Ranked semantic candidate returned by a [`MemoryVectorRecallPlugin`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VectorRecallCandidate {
    pub entry_id: Uuid,
    pub score: f64,
}

/// Pluggable semantic/vector recall slot mounted optionally on [`MemoryHub`].
///
/// Enforces Red Line 2: the FDBase kernel contains ZERO vector database clients and ZERO
/// hardcoded embedding models; external `pgvector` sidecars or MCP semantic recall adapters
/// implement this trait and plug into `MemoryHub::with_vector_plugin`.
pub trait MemoryVectorRecallPlugin: Send + Sync {
    /// Stable plugin identifier (e.g. `"pgvector-sidecar"` or `"mcp-semantic"`).
    fn plugin_id(&self) -> &'static str;

    /// Returns semantically ranked candidate memory entry IDs scoped to `(org_id, space_id)`.
    fn recall_semantic<'a>(
        &'a self,
        org_id: OrgId,
        space_id: SpaceId,
        query: &'a str,
        limit: usize,
    ) -> BoxFuture<'a, Result<Vec<VectorRecallCandidate>, AppError>>;
}

/// Query parameters for E4 `search_history(from, where)`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchHistoryQuery {
    /// Keyword or phrase to search across raw conversation messages (`where`).
    pub keyword: String,
    /// Optional inclusive start timestamp (`from`).
    pub from: Option<DateTime<Utc>>,
    /// Optional inclusive end timestamp (`to`).
    pub to: Option<DateTime<Utc>>,
    /// Optional conversation filter inside the Space.
    pub conversation_id: Option<Uuid>,
    /// Maximum number of message snippets to return (default 20, max 100).
    pub limit: Option<i64>,
}

/// Raw conversation message snippet returned by [`MemoryHub::search_history`] with canonical
/// `fdb://` provenance URI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryMessageSnippet {
    pub message_id: Uuid,
    pub conversation_id: Uuid,
    pub role: String,
    pub author_name: String,
    pub snippet: String,
    pub source_uri: String,
    pub created_at: DateTime<Utc>,
}

/// Formats a canonical `fdb://` provenance URI for a raw chat message in `space_id`.
#[must_use]
pub fn format_chat_history_source_uri(space_id: SpaceId, message_id: Uuid) -> String {
    format!("fdb://{space_id}/chat/message/{message_id}")
}

/// Extracts a concise window around `keyword` from `content`, bounded to `max_chars` Unicode
/// scalar values without splitting multi-byte CJK characters.
#[must_use]
pub fn extract_history_snippet(content: &str, keyword: &str, max_chars: usize) -> String {
    let trimmed = content.trim();
    if trimmed.is_empty() || max_chars == 0 {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= max_chars {
        return trimmed.to_string();
    }

    let needle = keyword.trim().to_lowercase();
    let match_char_idx = if needle.is_empty() {
        None
    } else {
        trimmed
            .to_lowercase()
            .find(&needle)
            .map(|byte_idx| trimmed[..byte_idx].chars().count())
    };

    let start = match match_char_idx {
        Some(idx) => idx.saturating_sub(max_chars / 3),
        None => 0,
    };
    let end = (start + max_chars).min(chars.len());
    let mut out: String = chars[start..end].iter().collect();
    if start > 0 {
        out.insert_str(0, "...");
    }
    if end < chars.len() {
        out.push_str("...");
    }
    out
}

/// Fuses lexical recall hits and semantic plugin candidates using
/// [`fdbase_platform::memory::eval_bench::rrf_fuse`], preserving full [`MemoryRecallHit`] entries
/// from `lexical_hits` and `semantic_only_entries`.
#[must_use]
pub fn fuse_lexical_and_semantic_hits(
    lexical_hits: Vec<MemoryRecallHit>,
    semantic_candidates: &[VectorRecallCandidate],
    semantic_only_entries: HashMap<Uuid, MemoryRecallHit>,
    limit: usize,
) -> Vec<MemoryRecallHit> {
    if semantic_candidates.is_empty() || limit == 0 {
        let mut out = lexical_hits;
        out.truncate(limit);
        return out;
    }

    let mut hit_by_id: HashMap<String, MemoryRecallHit> =
        HashMap::with_capacity(lexical_hits.len() + semantic_only_entries.len());
    let mut lexical_ids: Vec<String> = Vec::with_capacity(lexical_hits.len());

    for hit in lexical_hits {
        let id_str = hit.entry.id.to_string();
        lexical_ids.push(id_str.clone());
        hit_by_id.insert(id_str, hit);
    }

    for (id, hit) in semantic_only_entries {
        hit_by_id.entry(id.to_string()).or_insert(hit);
    }

    let mut sorted_semantic = semantic_candidates.to_vec();
    sorted_semantic.sort_by(|a, b| {
        let sa = if a.score.is_finite() { a.score } else { 0.0 };
        let sb = if b.score.is_finite() { b.score } else { 0.0 };
        sb.total_cmp(&sa).then_with(|| a.entry_id.cmp(&b.entry_id))
    });
    let semantic_ids: Vec<String> = sorted_semantic
        .iter()
        .map(|c| c.entry_id.to_string())
        .collect();

    let fused = rrf_fuse(&lexical_ids, &semantic_ids, DEFAULT_RRF_K);
    let mut out = Vec::with_capacity(limit.min(fused.len()));

    for candidate in fused {
        if let Some(mut hit) = hit_by_id.remove(&candidate.id) {
            hit.score = (candidate.rrf_score * 10_000.0).round() / 10_000.0;
            hit.matched_via = match (candidate.lexical_rank, candidate.semantic_rank) {
                (Some(_), Some(_)) => "hybrid_rrf".to_string(),
                (None, Some(_)) => "semantic_plugin".to_string(),
                (Some(_), None) | (None, None) => hit.matched_via,
            };
            out.push(hit);
            if out.len() >= limit {
                break;
            }
        }
    }

    out
}

impl MemoryHub {
    /// Fetches active memory entries by IDs strictly scoped to `(org_id, space_id)`.
    pub(crate) async fn fetch_active_entries_by_ids(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_ids: &[Uuid],
    ) -> Result<Vec<fdbase_proto::dto::memory::MemoryEntryView>, AppError> {
        if entry_ids.is_empty() {
            return Ok(Vec::new());
        }
        let sql = format!(
            "SELECT {MEMORY_ENTRY_SELECT_COLS} \
             FROM memory_entries \
             WHERE org_id = $1 AND space_id = $2 AND forgotten_at IS NULL \
               AND id = ANY($3::uuid[])"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(entry_ids)
            .fetch_all(self.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed loading semantic candidate entries: {err}"))
            })?;

        rows.into_iter().map(row_to_memory_entry).collect()
    }

    /// Searches raw conversation message history within `(org_id, space_id)` by time window and
    /// keyword, returning concise snippets with canonical `fdb://.../chat/message/...` provenance.
    ///
    /// Uses pure standard PostgreSQL 17 (`to_tsvector('simple', ...)` + `ILIKE ALL`) so it works
    /// without any optional extension installed.
    pub async fn search_history(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        query: SearchHistoryQuery,
    ) -> Result<Vec<HistoryMessageSnippet>, AppError> {
        let keyword = query.keyword.trim();
        let limit = query
            .limit
            .unwrap_or(DEFAULT_HISTORY_SEARCH_LIMIT)
            .clamp(1, MAX_HISTORY_SEARCH_LIMIT);

        let like_pattern = format!("%{}%", escape_ilike(keyword));
        let ilike_terms = extract_recall_ilike_patterns(keyword);

        let rows = sqlx::query(
            r#"
            SELECT id, conversation_id, role, author_name, content, created_at
            FROM messages
            WHERE org_id = $1
              AND space_id = $2
              AND status = 'completed'
              AND ($3::timestamptz IS NULL OR created_at >= $3)
              AND ($4::timestamptz IS NULL OR created_at <= $4)
              AND ($5::uuid IS NULL OR conversation_id = $5)
              AND (
                  $6 = ''
                  OR to_tsvector('simple', content) @@ plainto_tsquery('simple', $6)
                  OR content ILIKE $7 ESCAPE '\'
                  OR (cardinality($8::text[]) > 0 AND content ILIKE ALL($8::text[]))
              )
            ORDER BY created_at DESC
            LIMIT $9
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(query.from)
        .bind(query.to)
        .bind(query.conversation_id)
        .bind(keyword)
        .bind(&like_pattern)
        .bind(&ilike_terms)
        .bind(limit)
        .fetch_all(self.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed searching chat history: {err}")))?;

        let mut snippets = Vec::with_capacity(rows.len());
        for row in rows {
            let message_id: Uuid = row.try_get("id").map_err(map_col_err("messages.id"))?;
            let conversation_id: Uuid = row
                .try_get("conversation_id")
                .map_err(map_col_err("messages.conversation_id"))?;
            let role: String = row.try_get("role").map_err(map_col_err("messages.role"))?;
            let author_name: String = row
                .try_get("author_name")
                .map_err(map_col_err("messages.author_name"))?;
            let content: String = row
                .try_get("content")
                .map_err(map_col_err("messages.content"))?;
            let created_at: DateTime<Utc> = row
                .try_get("created_at")
                .map_err(map_col_err("messages.created_at"))?;

            snippets.push(HistoryMessageSnippet {
                message_id,
                conversation_id,
                role,
                author_name,
                snippet: extract_history_snippet(&content, keyword, MAX_HISTORY_SNIPPET_CHARS),
                source_uri: format_chat_history_source_uri(space_id, message_id),
                created_at,
            });
        }

        Ok(snippets)
    }
}

#[cfg(test)]
mod tests {
    use fdbase_proto::dto::memory::{MemoryAuthorKind, MemoryEntryView, MemoryKind, MemoryTier};

    use super::*;

    fn sample_hit(id: Uuid, content: &str, score: f64, matched_via: &str) -> MemoryRecallHit {
        let now = Utc::now();
        MemoryRecallHit {
            entry: MemoryEntryView {
                id,
                org_id: OrgId::new(),
                space_id: SpaceId::new(),
                provider_id: "builtin.space".to_string(),
                strategy_skill_slug: String::new(),
                kind: MemoryKind::Fact,
                tier: MemoryTier::ColdNote,
                topic_path: "test".to_string(),
                summary_line: content.to_string(),
                content_fingerprint: "fp".to_string(),
                author_kind: MemoryAuthorKind::User,
                token_estimate: 10,
                redaction_count: 0,
                version_rev: 1,
                content: content.to_string(),
                source_uri: "external://test/1".to_string(),
                source_label: "Test".to_string(),
                tags: Vec::new(),
                created_by: None,
                created_at: now,
                updated_at: now,
            },
            score,
            matched_via: matched_via.to_string(),
        }
    }

    #[test]
    fn rrf_fusion_boosts_consensus_and_hydrates_semantic_only_hits() {
        let id_lex_top = Uuid::new_v4();
        let id_consensus = Uuid::new_v4();
        let id_semantic_only = Uuid::new_v4();

        let lexical_hits = vec![
            sample_hit(id_lex_top, "Lexical only #1", 0.9, "fts"),
            sample_hit(id_consensus, "Consensus entry", 0.7, "substring"),
        ];
        let semantic_candidates = vec![
            VectorRecallCandidate {
                entry_id: id_consensus,
                score: 0.96,
            },
            VectorRecallCandidate {
                entry_id: id_semantic_only,
                score: 0.88,
            },
        ];
        let mut semantic_only_entries = HashMap::new();
        semantic_only_entries.insert(
            id_semantic_only,
            sample_hit(
                id_semantic_only,
                "Semantic only hit",
                0.88,
                "semantic_plugin",
            ),
        );

        let fused = fuse_lexical_and_semantic_hits(
            lexical_hits,
            &semantic_candidates,
            semantic_only_entries,
            5,
        );
        assert_eq!(fused.len(), 3);
        assert_eq!(fused[0].entry.id, id_consensus);
        assert_eq!(fused[0].matched_via, "hybrid_rrf");

        let sem_hit = fused.iter().find(|h| h.entry.id == id_semantic_only);
        assert!(sem_hit.is_some());
        if let Some(h) = sem_hit {
            assert_eq!(h.matched_via, "semantic_plugin");
        }
    }

    #[test]
    fn chat_history_uri_and_cjk_snippet_extraction_work_cleanly() {
        let space_id = SpaceId::new();
        let msg_id = Uuid::new_v4();
        let uri = format_chat_history_source_uri(space_id, msg_id);
        assert_eq!(uri, format!("fdb://{space_id}/chat/message/{msg_id}"));

        let long_cjk = "前文背景说明很长很长。我们决定采用 PG17 作为唯一单库真源，并且严禁引入 SQLite。后续还有更多讨论细节。";
        let snippet = extract_history_snippet(long_cjk, "PG17", 24);
        assert!(snippet.contains("PG17"));
        assert!(snippet.chars().count() <= 30);
    }
}
