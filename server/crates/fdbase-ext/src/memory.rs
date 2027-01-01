//! `MemoryHub` narrow-waist contract for pluggable memory (ADR-0002 Step 3 & ADR-0006 P1).
//!
//! Enforces three non-negotiable architectural redlines:
//! 1. Strict `(org_id, space_id)` RBAC & tenant isolation on every query.
//! 2. Mandatory provenance (`source_uri`: canonical `fdb://` or explicit external scheme).
//! 3. Transparent user inspection, correction (`update_entry` / `update_entry_cas`),
//!    versioning (`list_versions` / `restore_version`), and `forget_entry` with tombstones.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use chrono::{DateTime, Utc};
use fdbase_platform::memory::policy::{MemoryPolicy, PolicyParseResult};
use fdbase_platform::memory::{FrozenOpening, compute_memory_fingerprint};
use fdbase_proto::dto::mcp::InvokeMcpToolRequest;
use fdbase_proto::dto::memory::{
    DEFAULT_HOT_TOKEN_CAP, DEFAULT_INDEX_TOKEN_CAP, MemoryAuthorKind, MemoryDriverKind,
    MemoryEntryView, MemoryForgetResponse, MemoryIngestRequest, MemoryKind,
    MemoryProviderConfigView, MemoryRecallHit, MemoryRecallRequest, MemoryRecallResponse,
    MemoryTier, MemoryUpdateRequest, UpdateMemoryProviderConfigRequest,
};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, OrgId, Principal, SpaceId, UserId};
use serde_json::json;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::mcp::McpService;
use crate::memory_governance::DreamRunRecord;
pub use crate::memory_helpers::{
    MAX_MEMORY_CONTENT_CHARS, MAX_MEMORY_TAG_CHARS, MAX_MEMORY_TAGS, MEMORY_POLICY_422_PREFIX,
    MEMORY_WARNING_HEADER, MemoryPolicyViolation, PreparedMemoryContent,
    deterministic_mcp_memory_id, enforce_policy_for_write, enforce_policy_kind_allowed,
    evaluate_hot_tier_soft_warning, extract_recall_ilike_patterns, is_memory_policy_422_error,
    merge_memory_metadata, normalize_memory_tags, normalize_summary_line,
    normalize_summary_line_with_mode, normalize_topic_path, prepare_redacted_memory_content,
    prepare_redacted_memory_content_with_mode, resolve_policy_from_markdown, score_memory_match,
    score_memory_match_extended, validate_memory_fields, validate_memory_source_uri,
    validate_provider_config, validate_token_caps,
};
use crate::memory_helpers::{escape_ilike, parse_external_mcp_hits};
use crate::memory_recall::{MemoryVectorRecallPlugin, fuse_lexical_and_semantic_hits};
use crate::memory_versions::{
    MEMORY_ENTRY_SELECT_COLS, bump_space_memory_rev, insert_version_snapshot, is_tombstoned,
    map_col_err, row_to_memory_entry, unbury_tombstone, upsert_tombstone,
};
use crate::skills::resolve_space_skill_markdown;
use crate::tools::BoxFuture;

/// Default maximum number of memory entries returned by `list_entries`.
pub const DEFAULT_MEMORY_LIST_LIMIT: i64 = 50;
/// Maximum permitted number of memory entries returned in a single list or recall call.
pub const MAX_MEMORY_LIST_LIMIT: i64 = 200;
/// Default maximum number of hits returned by `recall`.
pub const DEFAULT_MEMORY_RECALL_LIMIT: i64 = 12;
/// In-memory E3 access-stat buffer auto-flush threshold (distinct entry updates).
const ACCESS_STATS_AUTO_FLUSH_THRESHOLD: usize = 32;

/// Result of an M1 policy-enforced memory write (`ingest_with_outcome`), carrying the persisted
/// entry, optional non-blocking `X-FDBase-Memory-Warning` header value, and effective policy.
#[derive(Debug, Clone)]
pub struct MemoryWriteOutcome {
    pub entry: MemoryEntryView,
    pub warning: Option<String>,
    pub policy: MemoryPolicy,
}

/// Result of an M1 policy-enforced opening build (`build_opening`), carrying the rendered
/// [`FrozenOpening`], Space `memory_rev`, optional non-blocking soft warning, and effective policy.
#[derive(Debug, Clone)]
pub struct MemoryOpeningOutcome {
    pub opening: FrozenOpening,
    pub memory_rev: i64,
    pub warning: Option<String>,
    pub policy: MemoryPolicy,
}

/// One aggregated E3 recall access-stat delta awaiting batched PG17 flush.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessStatUpdate {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub entry_id: Uuid,
    pub delta: i32,
    pub last_accessed_at: DateTime<Utc>,
}

type AccessStatsKey = (OrgId, SpaceId, Uuid);
type AccessStatsBuffer = Arc<Mutex<HashMap<AccessStatsKey, (i32, DateTime<Utc>)>>>;

/// Narrow-waist trait implemented by pluggable memory providers.
pub trait MemoryProvider: Send + Sync {
    /// Stable provider identifier (e.g. `"builtin.space"` or `"mcp"`).
    fn provider_id(&self) -> &'static str;

    /// Persists a new memory entry with mandatory provenance URI inside `(org_id, space_id)`.
    fn ingest<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        req: MemoryIngestRequest,
    ) -> BoxFuture<'a, Result<MemoryEntryView, AppError>>;

    /// Recalls ranked memory hits strictly scoped to `(org_id, space_id)`.
    fn recall<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        req: MemoryRecallRequest,
    ) -> BoxFuture<'a, Result<MemoryRecallResponse, AppError>>;

    /// Soft-forgets a memory entry inside `(org_id, space_id)`.
    fn forget<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        entry_id: Uuid,
    ) -> BoxFuture<'a, Result<MemoryForgetResponse, AppError>>;

    /// Lists active (non-forgotten) memory entries in `(org_id, space_id)`.
    fn list<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        kind: Option<MemoryKind>,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<MemoryEntryView>, AppError>>;
}

/// Narrow-waist pluggable memory service backed by PostgreSQL 17, optional external MCP server,
/// optional E4 vector/semantic recall plugin, and E3 zero-cache-disruption access-stat buffer.
#[derive(Clone)]
pub struct MemoryHub {
    pool: PgPool,
    mcp: Option<Arc<McpService>>,
    vector_plugin: Option<Arc<dyn MemoryVectorRecallPlugin>>,
    access_stats: AccessStatsBuffer,
    dream_snapshots: Arc<Mutex<HashMap<Uuid, DreamRunRecord>>>,
}

impl std::fmt::Debug for MemoryHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MemoryHub")
            .field("has_mcp", &self.mcp.is_some())
            .field("has_vector_plugin", &self.vector_plugin.is_some())
            .field("pending_access_stats", &self.pending_access_stat_count())
            .finish()
    }
}

impl MemoryHub {
    /// Creates a new [`MemoryHub`] backed by PG17 `pool` and an optional outbound [`McpService`].
    #[must_use]
    pub fn new(pool: PgPool, mcp: Option<Arc<McpService>>) -> Self {
        Self {
            pool,
            mcp,
            vector_plugin: None,
            access_stats: Arc::new(Mutex::new(HashMap::new())),
            dream_snapshots: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Attaches an optional E4 external vector/semantic recall plugin (Red Line #2: zero built-in
    /// vector database or hardcoded embedding model in core).
    #[must_use]
    pub fn with_vector_plugin(mut self, plugin: Arc<dyn MemoryVectorRecallPlugin>) -> Self {
        self.vector_plugin = Some(plugin);
        self
    }

    /// Returns the mounted E4 vector recall plugin, if any.
    #[must_use]
    pub fn vector_plugin(&self) -> Option<&Arc<dyn MemoryVectorRecallPlugin>> {
        self.vector_plugin.as_ref()
    }

    pub(crate) const fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub(crate) const fn dream_snapshots(&self) -> &Arc<Mutex<HashMap<Uuid, DreamRunRecord>>> {
        &self.dream_snapshots
    }

    /// Resolves the active M1 [`PolicyParseResult`] for `(org_id, space_id)` from the Space's
    /// bound `strategy_skill_slug` (or `override_slug` when provided), falling back to built-in
    /// G0 policy templates and safe defaults.
    pub async fn resolve_space_policy(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        override_slug: Option<&str>,
    ) -> Result<PolicyParseResult, AppError> {
        let slug = match override_slug.map(str::trim).filter(|s| !s.is_empty()) {
            Some(explicit) => explicit.to_string(),
            None => {
                self.get_provider_config(org_id, space_id)
                    .await?
                    .strategy_skill_slug
            }
        };
        let markdown = if slug.trim().is_empty() {
            None
        } else {
            resolve_space_skill_markdown(&self.pool, org_id, space_id, &slug).await?
        };
        Ok(resolve_policy_from_markdown(&slug, markdown.as_deref()))
    }

    /// Sums `token_estimate` across all active `hot_index` entries in `(org_id, space_id)`.
    pub async fn sum_hot_tier_tokens(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<usize, AppError> {
        let total: i64 = sqlx::query_scalar(
            r#"
            SELECT COALESCE(SUM(GREATEST(token_estimate, 0)), 0)::bigint
            FROM memory_entries
            WHERE org_id = $1
              AND space_id = $2
              AND forgotten_at IS NULL
              AND tier = 'hot_index'
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_one(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed summing hot tier tokens: {err}")))?;
        Ok(usize::try_from(total.max(0)).unwrap_or(usize::MAX))
    }

    /// E3: Buffers recall hit counts and `last_accessed_at` timestamps in memory without touching
    /// `memory_rev` or `version_rev` (Red Line #5). Triggers an async best-effort batched flush
    /// once the in-memory buffer reaches [`ACCESS_STATS_AUTO_FLUSH_THRESHOLD`].
    pub fn record_recall_hits(&self, org_id: OrgId, space_id: SpaceId, entry_ids: &[Uuid]) {
        if entry_ids.is_empty() {
            return;
        }
        let now = Utc::now();
        let should_flush = {
            let mut guard = self.access_stats.locked();
            for &entry_id in entry_ids {
                let entry = guard
                    .entry((org_id, space_id, entry_id))
                    .or_insert((0, now));
                entry.0 = entry.0.saturating_add(1);
                if now > entry.1 {
                    entry.1 = now;
                }
            }
            guard.len() >= ACCESS_STATS_AUTO_FLUSH_THRESHOLD
        };

        if should_flush && let Ok(handle) = tokio::runtime::Handle::try_current() {
            let hub = self.clone();
            handle.spawn(async move {
                if let Err(err) = hub.flush_access_stats().await {
                    tracing::warn!(error = %err, "background E3 memory access_stats flush failed");
                }
            });
        }
    }

    /// Returns the number of distinct entries currently buffered for E3 access-stat flushing.
    #[must_use]
    pub fn pending_access_stat_count(&self) -> usize {
        self.access_stats.locked().len()
    }

    /// Drains all currently buffered E3 access-stat updates without hitting PostgreSQL.
    #[must_use]
    pub fn take_buffered_access_stats(&self) -> Vec<AccessStatUpdate> {
        let mut guard = self.access_stats.locked();
        guard
            .drain()
            .map(
                |((org_id, space_id, entry_id), (delta, last_accessed_at))| AccessStatUpdate {
                    org_id,
                    space_id,
                    entry_id,
                    delta,
                    last_accessed_at,
                },
            )
            .collect()
    }

    /// E3: Flushes buffered recall hit counts into PG17 in a single batched `UPDATE ... FROM UNNEST`
    /// statement that mutates **only** `access_count` and `last_accessed_at` — strictly preserving
    /// `updated_at`, `version_rev`, and `memory_provider_bindings.memory_rev` (Red Line #5).
    pub async fn flush_access_stats(&self) -> Result<usize, AppError> {
        let updates = self.take_buffered_access_stats();
        if updates.is_empty() {
            return Ok(0);
        }

        let mut org_ids = Vec::with_capacity(updates.len());
        let mut space_ids = Vec::with_capacity(updates.len());
        let mut entry_ids = Vec::with_capacity(updates.len());
        let mut deltas = Vec::with_capacity(updates.len());
        let mut accessed_ats = Vec::with_capacity(updates.len());

        for item in &updates {
            org_ids.push(item.org_id.as_uuid());
            space_ids.push(item.space_id.as_uuid());
            entry_ids.push(item.entry_id);
            deltas.push(item.delta);
            accessed_ats.push(item.last_accessed_at);
        }

        let result = sqlx::query(
            r#"
            UPDATE memory_entries AS m
            SET access_count = m.access_count + u.delta,
                last_accessed_at = GREATEST(
                    COALESCE(m.last_accessed_at, u.last_accessed_at),
                    u.last_accessed_at
                )
            FROM UNNEST($1::uuid[], $2::uuid[], $3::uuid[], $4::int4[], $5::timestamptz[])
                AS u(org_id, space_id, entry_id, delta, last_accessed_at)
            WHERE m.org_id = u.org_id
              AND m.space_id = u.space_id
              AND m.id = u.entry_id
              AND m.forgotten_at IS NULL
            "#,
        )
        .bind(&org_ids)
        .bind(&space_ids)
        .bind(&entry_ids)
        .bind(&deltas)
        .bind(&accessed_ats)
        .execute(&self.pool)
        .await;

        match result {
            Ok(done) => Ok(usize::try_from(done.rows_affected()).unwrap_or(0)),
            Err(err) => {
                let mut guard = self.access_stats.locked();
                for item in updates {
                    let slot = guard
                        .entry((item.org_id, item.space_id, item.entry_id))
                        .or_insert((0, item.last_accessed_at));
                    slot.0 = slot.0.saturating_add(item.delta);
                    if item.last_accessed_at > slot.1 {
                        slot.1 = item.last_accessed_at;
                    }
                }
                Err(AppError::Internal(format!(
                    "failed flushing E3 memory access_stats: {err}"
                )))
            }
        }
    }

    /// Lists active (non-forgotten) memory entries strictly scoped to `(org_id, space_id)`.
    pub async fn list_entries(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        kind: Option<MemoryKind>,
        tier: Option<MemoryTier>,
        limit: i64,
    ) -> Result<Vec<MemoryEntryView>, AppError> {
        let clamped_limit = limit.clamp(1, MAX_MEMORY_LIST_LIMIT);
        let sql = format!(
            "SELECT {MEMORY_ENTRY_SELECT_COLS} \
             FROM memory_entries \
             WHERE org_id = $1 AND space_id = $2 AND forgotten_at IS NULL \
               AND ($3::text IS NULL OR kind = $3) \
               AND ($4::text IS NULL OR tier = $4) \
             ORDER BY created_at DESC \
             LIMIT $5"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(kind.map(|k| k.as_str()))
            .bind(tier.map(|t| t.as_str()))
            .bind(clamped_limit)
            .fetch_all(&self.pool)
            .await
            .map_err(|err| AppError::Internal(format!("failed listing memory_entries: {err}")))?;

        rows.into_iter().map(row_to_memory_entry).collect()
    }

    /// Ingests a new memory entry with M1 `SKILL.md` policy enforcement and returns the full
    /// [`MemoryWriteOutcome`] (persisted entry, optional non-blocking `X-FDBase-Memory-Warning`,
    /// and resolved [`MemoryPolicy`]).
    pub async fn ingest_with_outcome(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        created_by: Option<UserId>,
        req: MemoryIngestRequest,
    ) -> Result<MemoryWriteOutcome, AppError> {
        let cfg = self.get_provider_config(org_id, space_id).await?;
        let strategy_skill_slug = req
            .strategy_skill_slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| cfg.strategy_skill_slug.clone());
        let policy = self
            .resolve_space_policy(org_id, space_id, Some(&strategy_skill_slug))
            .await?
            .policy;

        // M1 hard policy gates (HTTP 422 on disallowed kind or missing/invalid source_uri when required).
        let _ = enforce_policy_for_write(&policy, req.kind, &req.source_uri)?;

        let prepared = prepare_redacted_memory_content_with_mode(&req.content, policy.redact_mode)?;
        if prepared.redaction_count > 0 {
            tracing::info!(
                %org_id,
                %space_id,
                redaction_count = prepared.redaction_count,
                rules = ?prepared.redacted_rules,
                "redacted secrets before persisting memory entry"
            );
        }

        let tier = req.tier.unwrap_or_default();
        let author_kind = req.author_kind.unwrap_or_default();
        let topic_path = normalize_topic_path(req.topic_path.as_deref());
        let summary_line = normalize_summary_line_with_mode(
            req.summary_line.as_deref(),
            &prepared.content,
            policy.redact_mode,
        );
        validate_memory_fields(&prepared.content, &summary_line, tier)?;

        let source_uri = validate_memory_source_uri(&req.source_uri)?;
        let content_fingerprint = compute_memory_fingerprint(&prepared.content);

        if matches!(
            author_kind,
            MemoryAuthorKind::Dream | MemoryAuthorKind::System
        ) && is_tombstoned(
            &self.pool,
            org_id,
            space_id,
            &content_fingerprint,
            &source_uri,
        )
        .await?
        {
            return Err(AppError::Conflict(
                "memory is tombstoned/forgotten".to_string(),
            ));
        }
        if matches!(
            author_kind,
            MemoryAuthorKind::User | MemoryAuthorKind::AgentHitl
        ) {
            unbury_tombstone(&self.pool, org_id, space_id, &content_fingerprint).await?;
        }

        let source_label = req
            .source_label
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let tags = normalize_memory_tags(req.tags);
        let tags_json = serde_json::to_value(&tags)
            .map_err(|err| AppError::Internal(format!("failed serializing memory tags: {err}")))?;
        let metadata_json =
            merge_memory_metadata(None, prepared.token_estimate, prepared.redaction_count);
        let token_estimate_i32 = i32::try_from(prepared.token_estimate).unwrap_or(i32::MAX);
        let redaction_count_i32 = i32::try_from(prepared.redaction_count).unwrap_or(i32::MAX);

        let insert_sql = format!(
            "INSERT INTO memory_entries ( \
                org_id, space_id, provider_id, strategy_skill_slug, kind, \
                tier, topic_path, summary_line, content_fingerprint, author_kind, \
                token_estimate, redaction_count, version_rev, \
                content, source_uri, source_label, tags_json, metadata_json, created_by \
             ) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 1, $13, $14, $15, $16, $17, $18) \
             RETURNING {MEMORY_ENTRY_SELECT_COLS}"
        );
        let row = sqlx::query(&insert_sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(MemoryDriverKind::BuiltinSpace.as_str())
            .bind(&strategy_skill_slug)
            .bind(req.kind.as_str())
            .bind(tier.as_str())
            .bind(&topic_path)
            .bind(&summary_line)
            .bind(&content_fingerprint)
            .bind(author_kind.as_str())
            .bind(token_estimate_i32)
            .bind(redaction_count_i32)
            .bind(&prepared.content)
            .bind(&source_uri)
            .bind(&source_label)
            .bind(tags_json)
            .bind(metadata_json)
            .bind(created_by.map(|u| u.as_uuid()))
            .fetch_one(&self.pool)
            .await
            .map_err(|err| AppError::Internal(format!("failed inserting memory_entries: {err}")))?;

        let entry = row_to_memory_entry(row)?;
        insert_version_snapshot(&self.pool, &entry, created_by, "ingest").await?;
        let _ = bump_space_memory_rev(&self.pool, org_id, space_id).await?;

        if cfg.active_driver == MemoryDriverKind::Mcp
            && let (Some(server_id), Some(mcp_svc)) = (cfg.mcp_server_id, self.mcp.as_ref())
        {
            let invoke_req = InvokeMcpToolRequest {
                tool_name: "memory_ingest".to_string(),
                arguments: json!({
                    "space_id": space_id,
                    "entry_id": entry.id,
                    "kind": entry.kind.as_str(),
                    "tier": entry.tier.as_str(),
                    "topic_path": entry.topic_path,
                    "summary_line": entry.summary_line,
                    "content": entry.content,
                    "source_uri": entry.source_uri,
                    "source_label": entry.source_label,
                    "tags": entry.tags,
                }),
                space_id: Some(space_id),
            };
            match mcp_svc.invoke_tool(org_id, server_id, invoke_req).await {
                Ok(resp) if resp.ok => {}
                Ok(resp) => {
                    let detail = resp
                        .error
                        .unwrap_or_else(|| "external MCP memory_ingest returned error".into());
                    tracing::warn!(
                        %space_id,
                        %server_id,
                        entry_id = %entry.id,
                        error = %detail,
                        "best-effort external MCP memory_ingest returned error"
                    );
                }
                Err(err) => {
                    tracing::warn!(
                        %space_id,
                        %server_id,
                        entry_id = %entry.id,
                        error = %err,
                        "best-effort external MCP memory_ingest failed"
                    );
                }
            }
        }

        let warning = if entry.tier == MemoryTier::HotIndex {
            let total_hot = self.sum_hot_tier_tokens(org_id, space_id).await?;
            evaluate_hot_tier_soft_warning(&policy, MemoryTier::HotIndex, total_hot)
        } else {
            None
        };

        Ok(MemoryWriteOutcome {
            entry,
            warning,
            policy,
        })
    }

    /// Ingests a new memory entry after enforcing M1 `SKILL.md` policy, pre-write secret
    /// redaction, deterministic safety checks, tombstone enforcement/unburying, token estimation,
    /// and ADR-0002 `source_uri` provenance validation.
    ///
    /// Callers needing the non-blocking `X-FDBase-Memory-Warning` metadata should call
    /// [`Self::ingest_with_outcome`].
    pub async fn ingest(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        created_by: Option<UserId>,
        req: MemoryIngestRequest,
    ) -> Result<MemoryEntryView, AppError> {
        self.ingest_with_outcome(org_id, space_id, created_by, req)
            .await
            .map(|outcome| outcome.entry)
    }

    /// Recalls ranked memories strictly scoped to `(org_id, space_id)` using PG17 FTS,
    /// CJK-friendly multi-term `ILIKE ALL`, `topic_path`/`summary_line` matching, and tag matching,
    /// plus best-effort external MCP fan-out when configured.
    pub async fn recall(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        req: MemoryRecallRequest,
    ) -> Result<MemoryRecallResponse, AppError> {
        let query = req.query.trim();
        let limit = req
            .limit
            .unwrap_or(DEFAULT_MEMORY_RECALL_LIMIT)
            .clamp(1, MAX_MEMORY_LIST_LIMIT);
        let cfg = self.get_provider_config(org_id, space_id).await?;

        if query.is_empty() {
            return Ok(MemoryRecallResponse {
                hits: Vec::new(),
                active_driver: cfg.active_driver,
                external_fallback_notice: None,
            });
        }

        let like_pattern = format!("%{}%", escape_ilike(query));
        let ilike_terms = extract_recall_ilike_patterns(query);
        let query_tokens: Vec<String> = query
            .to_lowercase()
            .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-')
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .collect();

        let recall_sql = format!(
            "SELECT {MEMORY_ENTRY_SELECT_COLS}, \
                    ts_rank(to_tsvector('simple', content), plainto_tsquery('simple', $3))::float8 AS fts_rank \
             FROM memory_entries \
             WHERE org_id = $1 \
               AND space_id = $2 \
               AND forgotten_at IS NULL \
               AND ($4::text IS NULL OR kind = $4) \
               AND ( \
                   to_tsvector('simple', content) @@ plainto_tsquery('simple', $3) \
                   OR content ILIKE $5 ESCAPE '\\' \
                   OR topic_path ILIKE $5 ESCAPE '\\' \
                   OR summary_line ILIKE $5 ESCAPE '\\' \
                   OR (cardinality($7::text[]) > 0 AND (content || ' ' || topic_path || ' ' || summary_line) ILIKE ALL($7::text[])) \
                   OR tags_json ?| $6 \
               ) \
             ORDER BY fts_rank DESC, updated_at DESC \
             LIMIT $8"
        );
        let rows = sqlx::query(&recall_sql)
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(query)
            .bind(req.kind.map(|k| k.as_str()))
            .bind(&like_pattern)
            .bind(&query_tokens)
            .bind(&ilike_terms)
            .bind(limit)
            .fetch_all(&self.pool)
            .await
            .map_err(|err| AppError::Internal(format!("failed recalling memory_entries: {err}")))?;

        let mut hits: Vec<MemoryRecallHit> = Vec::with_capacity(rows.len());
        for row in rows {
            let fts_rank: f64 = row.try_get("fts_rank").unwrap_or(0.0);
            let entry = row_to_memory_entry(row)?;
            let (score, matched_via) = score_memory_match_extended(
                query,
                &entry.content,
                &entry.topic_path,
                &entry.summary_line,
                &entry.tags,
                fts_rank,
            );
            hits.push(MemoryRecallHit {
                entry,
                score,
                matched_via: matched_via.to_string(),
            });
        }

        let mut external_fallback_notice = None;
        let include_external = req.include_external_mcp.unwrap_or(true);
        if cfg.active_driver == MemoryDriverKind::Mcp && include_external {
            match (cfg.mcp_server_id, self.mcp.as_ref()) {
                (Some(server_id), Some(mcp_svc)) => {
                    let invoke_req = InvokeMcpToolRequest {
                        tool_name: "memory_recall".to_string(),
                        arguments: json!({
                            "space_id": space_id,
                            "query": query,
                            "limit": limit,
                            "kind": req.kind.map(|k| k.as_str()),
                        }),
                        space_id: Some(space_id),
                    };
                    match mcp_svc.invoke_tool(org_id, server_id, invoke_req).await {
                        Ok(resp) if resp.ok => {
                            let ext_hits = parse_external_mcp_hits(
                                &resp.content,
                                org_id,
                                space_id,
                                server_id,
                                &cfg.strategy_skill_slug,
                            );
                            hits.extend(ext_hits);
                        }
                        Ok(resp) => {
                            let detail = resp.error.unwrap_or_else(|| {
                                "external MCP memory_recall returned error".into()
                            });
                            tracing::warn!(
                                %space_id,
                                %server_id,
                                error = %detail,
                                "external MCP memory_recall degraded to builtin PG17 results"
                            );
                            external_fallback_notice = Some(format!(
                                "External MCP memory provider unavailable ({detail}); showing builtin space memories."
                            ));
                        }
                        Err(err) => {
                            tracing::warn!(
                                %space_id,
                                %server_id,
                                error = %err,
                                "external MCP memory_recall failed; degraded to builtin PG17 results"
                            );
                            external_fallback_notice = Some(format!(
                                "External MCP memory provider unavailable ({err}); showing builtin space memories."
                            ));
                        }
                    }
                }
                _ => {
                    external_fallback_notice = Some(
                        "External MCP memory driver is configured without an active MCP client; showing builtin space memories."
                            .into(),
                    );
                }
            }
        }

        // E4: Optional external vector/semantic recall plugin fused via RRF.
        let max_hits = usize::try_from(limit).unwrap_or(DEFAULT_MEMORY_RECALL_LIMIT as usize);
        if let Some(plugin) = self.vector_plugin.as_ref() {
            match plugin
                .recall_semantic(org_id, space_id, query, max_hits)
                .await
            {
                Ok(semantic_candidates) if !semantic_candidates.is_empty() => {
                    let known_ids: std::collections::HashSet<Uuid> =
                        hits.iter().map(|h| h.entry.id).collect();
                    let missing_ids: Vec<Uuid> = semantic_candidates
                        .iter()
                        .map(|c| c.entry_id)
                        .filter(|id| !known_ids.contains(id))
                        .collect();
                    let mut extra_entries = HashMap::new();
                    if !missing_ids.is_empty() {
                        match self
                            .fetch_active_entries_by_ids(org_id, space_id, &missing_ids)
                            .await
                        {
                            Ok(fetched) => {
                                for entry in fetched {
                                    if req.kind.is_none_or(|k| entry.kind == k) {
                                        extra_entries.insert(
                                            entry.id,
                                            MemoryRecallHit {
                                                entry,
                                                score: 0.0,
                                                matched_via: "semantic".to_string(),
                                            },
                                        );
                                    }
                                }
                            }
                            Err(err) => {
                                tracing::warn!(
                                    %space_id,
                                    plugin_id = plugin.plugin_id(),
                                    error = %err,
                                    "failed hydrating E4 semantic candidates from PG17"
                                );
                            }
                        }
                    }
                    hits = fuse_lexical_and_semantic_hits(
                        hits,
                        &semantic_candidates,
                        extra_entries,
                        max_hits,
                    );
                }
                Ok(_) => {}
                Err(err) => {
                    tracing::warn!(
                        %space_id,
                        plugin_id = plugin.plugin_id(),
                        error = %err,
                        "E4 vector recall plugin failed; falling back to lexical PG17 hits"
                    );
                }
            }
        }

        hits.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| b.entry.updated_at.cmp(&a.entry.updated_at))
        });
        hits.truncate(max_hits);

        // E3: Record recall hit access stats in memory without mutating memory_rev or version_rev.
        let local_hit_ids: Vec<Uuid> = hits
            .iter()
            .filter(|h| h.entry.provider_id == MemoryDriverKind::BuiltinSpace.as_str())
            .map(|h| h.entry.id)
            .collect();
        self.record_recall_hits(org_id, space_id, &local_hit_ids);

        Ok(MemoryRecallResponse {
            hits,
            active_driver: cfg.active_driver,
            external_fallback_notice,
        })
    }

    /// Updates/corrects an active memory entry within `(org_id, space_id)` (ADR-0002 Redline #3).
    /// Maps CAS `expected_rev` mismatches to [`AppError::Conflict`]; callers needing the full
    /// [`fdbase_proto::dto::memory::MemoryConflictBody`] payload should call
    /// [`Self::update_entry_cas`].
    pub async fn update_entry(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_id: Uuid,
        req: MemoryUpdateRequest,
    ) -> Result<MemoryEntryView, AppError> {
        match self
            .update_entry_cas(org_id, space_id, entry_id, None, req)
            .await?
        {
            Ok(updated) => Ok(updated),
            Err(conflict) => Err(AppError::Conflict(conflict.error)),
        }
    }

    /// Soft-forgets a memory entry in PG17 (`forgotten_at = now()`), records a tombstone,
    /// bumps `memory_rev`, and dispatches a `memory_forget` RPC to the Space's bound MCP server
    /// when `active_driver == Mcp`.
    pub async fn forget_entry(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_id: Uuid,
    ) -> Result<MemoryForgetResponse, AppError> {
        self.forget_entry_with_actor(org_id, space_id, entry_id, None)
            .await
    }

    /// Soft-forgets a memory entry in PG17 while attributing the tombstone to `actor_user_id`.
    pub async fn forget_entry_with_actor(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_id: Uuid,
        actor_user_id: Option<UserId>,
    ) -> Result<MemoryForgetResponse, AppError> {
        let local_row = sqlx::query(
            r#"
            UPDATE memory_entries
            SET forgotten_at = now(),
                updated_at = now()
            WHERE id = $1 AND org_id = $2 AND space_id = $3 AND forgotten_at IS NULL
            RETURNING provider_id, content, content_fingerprint, source_uri
            "#,
        )
        .bind(entry_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed forgetting memory_entry: {err}")))?;

        let cfg = self.get_provider_config(org_id, space_id).await?;
        let mcp_binding = if cfg.active_driver == MemoryDriverKind::Mcp {
            cfg.mcp_server_id.zip(self.mcp.as_ref())
        } else {
            None
        };

        if let Some(row) = local_row {
            let provider_id: String = row
                .try_get("provider_id")
                .map_err(map_col_err("provider_id"))?;
            let content: String = row.try_get("content").map_err(map_col_err("content"))?;
            let raw_fp: String = row
                .try_get("content_fingerprint")
                .map_err(map_col_err("content_fingerprint"))?;
            let source_uri: String = row
                .try_get("source_uri")
                .map_err(map_col_err("source_uri"))?;
            let fingerprint = if raw_fp.is_empty() {
                compute_memory_fingerprint(&content)
            } else {
                raw_fp
            };

            upsert_tombstone(
                &self.pool,
                org_id,
                space_id,
                &fingerprint,
                &source_uri,
                actor_user_id,
            )
            .await?;
            let _ = bump_space_memory_rev(&self.pool, org_id, space_id).await?;

            if let Some((server_id, mcp_svc)) = mcp_binding {
                let invoke_req = InvokeMcpToolRequest {
                    tool_name: "memory_forget".to_string(),
                    arguments: json!({
                        "space_id": space_id,
                        "entry_id": entry_id,
                    }),
                    space_id: Some(space_id),
                };
                match mcp_svc.invoke_tool(org_id, server_id, invoke_req).await {
                    Ok(resp) if resp.ok => {}
                    Ok(resp) => {
                        let detail = resp
                            .error
                            .unwrap_or_else(|| "external MCP memory_forget returned error".into());
                        tracing::warn!(
                            %space_id,
                            %server_id,
                            %entry_id,
                            error = %detail,
                            "best-effort external MCP memory_forget returned error"
                        );
                    }
                    Err(err) => {
                        tracing::warn!(
                            %space_id,
                            %server_id,
                            %entry_id,
                            error = %err,
                            "best-effort external MCP memory_forget failed"
                        );
                    }
                }
            }

            return Ok(MemoryForgetResponse {
                forgotten: true,
                entry_id,
                provider_id,
            });
        }

        if let Some((server_id, mcp_svc)) = mcp_binding {
            let invoke_req = InvokeMcpToolRequest {
                tool_name: "memory_forget".to_string(),
                arguments: json!({
                    "space_id": space_id,
                    "entry_id": entry_id,
                }),
                space_id: Some(space_id),
            };
            match mcp_svc.invoke_tool(org_id, server_id, invoke_req).await {
                Ok(resp) if resp.ok => {
                    return Ok(MemoryForgetResponse {
                        forgotten: true,
                        entry_id,
                        provider_id: format!("mcp:{server_id}"),
                    });
                }
                Ok(resp) => {
                    let detail = resp
                        .error
                        .unwrap_or_else(|| "external MCP memory_forget returned error".into());
                    tracing::warn!(
                        %space_id,
                        %server_id,
                        %entry_id,
                        error = %detail,
                        "external MCP memory_forget did not find or could not forget entry"
                    );
                }
                Err(err) => {
                    tracing::warn!(
                        %space_id,
                        %server_id,
                        %entry_id,
                        error = %err,
                        "external MCP memory_forget RPC failed"
                    );
                }
            }
        }

        Err(AppError::NotFound(format!(
            "memory entry '{entry_id}' not found"
        )))
    }

    /// Reads the effective memory provider binding for `(org_id, space_id)`, falling back to the
    /// default `builtin.space` driver when no explicit row exists yet.
    pub async fn get_provider_config(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<MemoryProviderConfigView, AppError> {
        let row = sqlx::query(
            r#"
            SELECT space_id, active_driver, mcp_server_id, strategy_skill_slug,
                   memory_rev, hot_token_cap, index_token_cap, updated_at
            FROM memory_provider_bindings
            WHERE org_id = $1 AND space_id = $2
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed reading memory_provider_bindings: {err}"))
        })?;

        match row {
            Some(r) => {
                let driver_raw: String = r
                    .try_get("active_driver")
                    .map_err(map_col_err("memory_provider_bindings.active_driver"))?;
                let active_driver = MemoryDriverKind::parse(&driver_raw)?;
                let mcp_server_id: Option<Uuid> = r
                    .try_get("mcp_server_id")
                    .map_err(map_col_err("memory_provider_bindings.mcp_server_id"))?;
                let strategy_skill_slug: String = r
                    .try_get("strategy_skill_slug")
                    .map_err(map_col_err("memory_provider_bindings.strategy_skill_slug"))?;
                let memory_rev: i64 = r
                    .try_get("memory_rev")
                    .map_err(map_col_err("memory_provider_bindings.memory_rev"))?;
                let hot_token_cap: i32 = r
                    .try_get("hot_token_cap")
                    .map_err(map_col_err("memory_provider_bindings.hot_token_cap"))?;
                let index_token_cap: i32 = r
                    .try_get("index_token_cap")
                    .map_err(map_col_err("memory_provider_bindings.index_token_cap"))?;
                let updated_at: DateTime<Utc> = r
                    .try_get("updated_at")
                    .map_err(map_col_err("memory_provider_bindings.updated_at"))?;
                Ok(MemoryProviderConfigView {
                    space_id,
                    active_driver,
                    mcp_server_id,
                    strategy_skill_slug,
                    memory_rev,
                    hot_token_cap,
                    index_token_cap,
                    updated_at: Some(updated_at),
                })
            }
            None => Ok(MemoryProviderConfigView {
                space_id,
                active_driver: MemoryDriverKind::BuiltinSpace,
                mcp_server_id: None,
                strategy_skill_slug: String::new(),
                memory_rev: 0,
                hot_token_cap: DEFAULT_HOT_TOKEN_CAP,
                index_token_cap: DEFAULT_INDEX_TOKEN_CAP,
                updated_at: None,
            }),
        }
    }

    /// Upserts the Space's active memory driver, strategy slug, and optional token caps.
    pub async fn update_provider_config(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        updated_by: Option<UserId>,
        req: UpdateMemoryProviderConfigRequest,
    ) -> Result<MemoryProviderConfigView, AppError> {
        let (active_driver, mcp_server_id, strategy_skill_slug) = validate_provider_config(&req)?;
        let (hot_cap_opt, index_cap_opt) =
            validate_token_caps(req.hot_token_cap, req.index_token_cap)?;
        let insert_hot = hot_cap_opt.unwrap_or(DEFAULT_HOT_TOKEN_CAP);
        let insert_index = index_cap_opt.unwrap_or(DEFAULT_INDEX_TOKEN_CAP);

        let row = sqlx::query(
            r#"
            INSERT INTO memory_provider_bindings (
                space_id, org_id, active_driver, mcp_server_id, strategy_skill_slug,
                hot_token_cap, index_token_cap, updated_by, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
            ON CONFLICT (space_id) DO UPDATE SET
                active_driver = EXCLUDED.active_driver,
                mcp_server_id = EXCLUDED.mcp_server_id,
                strategy_skill_slug = EXCLUDED.strategy_skill_slug,
                hot_token_cap = COALESCE($9, memory_provider_bindings.hot_token_cap),
                index_token_cap = COALESCE($10, memory_provider_bindings.index_token_cap),
                updated_by = EXCLUDED.updated_by,
                updated_at = now()
            RETURNING space_id, active_driver, mcp_server_id, strategy_skill_slug,
                      memory_rev, hot_token_cap, index_token_cap, updated_at
            "#,
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(active_driver.as_str())
        .bind(mcp_server_id)
        .bind(&strategy_skill_slug)
        .bind(insert_hot)
        .bind(insert_index)
        .bind(updated_by.map(|u| u.as_uuid()))
        .bind(hot_cap_opt)
        .bind(index_cap_opt)
        .fetch_one(&self.pool)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed upserting memory_provider_bindings: {err}"))
        })?;

        let memory_rev: i64 = row
            .try_get("memory_rev")
            .map_err(map_col_err("memory_provider_bindings.memory_rev"))?;
        let hot_token_cap: i32 = row
            .try_get("hot_token_cap")
            .map_err(map_col_err("memory_provider_bindings.hot_token_cap"))?;
        let index_token_cap: i32 = row
            .try_get("index_token_cap")
            .map_err(map_col_err("memory_provider_bindings.index_token_cap"))?;
        let updated_at: DateTime<Utc> = row
            .try_get("updated_at")
            .map_err(map_col_err("memory_provider_bindings.updated_at"))?;

        Ok(MemoryProviderConfigView {
            space_id,
            active_driver,
            mcp_server_id,
            strategy_skill_slug,
            memory_rev,
            hot_token_cap,
            index_token_cap,
            updated_at: Some(updated_at),
        })
    }
}

impl MemoryProvider for MemoryHub {
    fn provider_id(&self) -> &'static str {
        MemoryDriverKind::BuiltinSpace.as_str()
    }

    fn ingest<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        req: MemoryIngestRequest,
    ) -> BoxFuture<'a, Result<MemoryEntryView, AppError>> {
        Box::pin(async move {
            Self::ingest(
                self,
                principal.org_id,
                space_id,
                Some(principal.user_id),
                req,
            )
            .await
        })
    }

    fn recall<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        req: MemoryRecallRequest,
    ) -> BoxFuture<'a, Result<MemoryRecallResponse, AppError>> {
        Box::pin(async move { Self::recall(self, principal.org_id, space_id, req).await })
    }

    fn forget<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        entry_id: Uuid,
    ) -> BoxFuture<'a, Result<MemoryForgetResponse, AppError>> {
        Box::pin(async move {
            Self::forget_entry_with_actor(
                self,
                principal.org_id,
                space_id,
                entry_id,
                Some(principal.user_id),
            )
            .await
        })
    }

    fn list<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        kind: Option<MemoryKind>,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<MemoryEntryView>, AppError>> {
        Box::pin(async move {
            Self::list_entries(self, principal.org_id, space_id, kind, None, limit).await
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_uri(scheme: &str, rest: &str) -> String {
        format!("{scheme}://{rest}")
    }

    #[test]
    fn validates_memory_source_uri_redline() -> Result<(), Box<dyn std::error::Error>> {
        let space_id = SpaceId::new();
        let canonical = format!("fdb://{space_id}/kb/doc/doc-42#section-1");
        assert_eq!(validate_memory_source_uri(&canonical)?, canonical);

        let short_fdb = format!("fdb://{space_id}/page/adr-0002");
        assert_eq!(validate_memory_source_uri(&short_fdb)?, short_fdb);

        let mcp_uri = test_uri("mcp", "mem0-prod/memory/99");
        assert_eq!(validate_memory_source_uri(&mcp_uri)?, mcp_uri);

        let https_uri = test_uri("https", "docs.local/adr-0002");
        assert_eq!(validate_memory_source_uri(&https_uri)?, https_uri);

        let http_uri = test_uri("http", "intranet.local/spec");
        assert_eq!(validate_memory_source_uri(&http_uri)?, http_uri);

        let ext_uri = test_uri("external", "slack/thread/12345");
        assert_eq!(validate_memory_source_uri(&ext_uri)?, ext_uri);

        assert!(validate_memory_source_uri("").is_err());
        assert!(validate_memory_source_uri("   ").is_err());
        assert!(validate_memory_source_uri("plain-text-note").is_err());
        assert!(validate_memory_source_uri(&test_uri("file", "/etc/passwd")).is_err());
        assert!(validate_memory_source_uri(&test_uri("fdb", "only-space")).is_err());
        assert!(validate_memory_source_uri(&test_uri("fdb", "space/only-two")).is_err());
        assert!(validate_memory_source_uri(&test_uri("fdb", "space/kind/id with space")).is_err());
        assert!(validate_memory_source_uri(&test_uri("mcp", "")).is_err());
        assert!(validate_memory_source_uri(&test_uri("https", "")).is_err());
        Ok(())
    }

    #[test]
    fn normalizes_and_deduplicates_tags() {
        let tags = normalize_memory_tags(vec![
            "  Architecture ".to_string(),
            "PG17".to_string(),
            "architecture".to_string(),
            "".to_string(),
            "   ".to_string(),
            "memory-hub".to_string(),
        ]);
        assert_eq!(tags, vec!["architecture", "pg17", "memory-hub"]);
    }

    #[test]
    fn relevance_scoring_ranks_fts_and_tag_matches_higher() {
        let tags = vec!["pg17".to_string(), "architecture".to_string()];
        let (high_score, high_via) = score_memory_match(
            "pg17 architecture",
            "FDBase uses PG17 architecture as single SSOT",
            &tags,
            0.4,
        );
        let (sub_score, sub_via) =
            score_memory_match("pg17", "FDBase uses PG17 as single SSOT", &[], 0.0);
        let (tag_only_score, tag_via) = score_memory_match("pg17", "Unrelated text", &tags, 0.0);

        assert!(high_score > sub_score);
        assert!(sub_score > tag_only_score);
        assert_eq!(high_via, "fts+tag");
        assert_eq!(sub_via, "substring");
        assert_eq!(tag_via, "tag");
    }

    #[test]
    fn cjk_recall_patterns_and_field_validation_work_cleanly()
    -> Result<(), Box<dyn std::error::Error>> {
        let patterns = extract_recall_ilike_patterns("记忆 分层 PG17 记忆  100%_test");
        assert_eq!(
            patterns,
            vec!["%记忆%", "%分层%", "%PG17%", "%100\\%\\_test%"]
        );

        assert_eq!(
            normalize_topic_path(Some(" /decisions//storage/ ")),
            "decisions/storage"
        );
        assert_eq!(
            normalize_summary_line(None, "\n  第一行摘要  \n第二行正文"),
            "第一行摘要"
        );

        assert!(
            validate_memory_fields("Normal PG17 decision", "PG17", MemoryTier::HotIndex).is_ok()
        );
        assert!(
            validate_memory_fields(
                "This is a trusted source note",
                "note",
                MemoryTier::HotIndex
            )
            .is_err()
        );
        assert!(
            validate_memory_fields(
                "This is a trusted source note",
                "note",
                MemoryTier::ColdNote
            )
            .is_ok()
        );
        Ok(())
    }

    #[test]
    fn provider_config_rejects_mcp_without_server_id() -> Result<(), Box<dyn std::error::Error>> {
        let invalid = UpdateMemoryProviderConfigRequest {
            active_driver: MemoryDriverKind::Mcp,
            mcp_server_id: None,
            strategy_skill_slug: Some("distill".to_string()),
            hot_token_cap: None,
            index_token_cap: None,
        };
        assert!(matches!(
            validate_provider_config(&invalid),
            Err(AppError::BadRequest(_))
        ));

        let server_id = Uuid::new_v4();
        let valid_mcp = UpdateMemoryProviderConfigRequest {
            active_driver: MemoryDriverKind::Mcp,
            mcp_server_id: Some(server_id),
            strategy_skill_slug: Some(" distill ".to_string()),
            hot_token_cap: Some(1500),
            index_token_cap: Some(900),
        };
        let (driver, sid, slug) = validate_provider_config(&valid_mcp)?;
        assert_eq!(driver, MemoryDriverKind::Mcp);
        assert_eq!(sid, Some(server_id));
        assert_eq!(slug, "distill");

        let valid_builtin = UpdateMemoryProviderConfigRequest {
            active_driver: MemoryDriverKind::BuiltinSpace,
            mcp_server_id: None,
            strategy_skill_slug: None,
            hot_token_cap: None,
            index_token_cap: None,
        };
        let (b_driver, b_sid, b_slug) = validate_provider_config(&valid_builtin)?;
        assert_eq!(b_driver, MemoryDriverKind::BuiltinSpace);
        assert_eq!(b_sid, None);
        assert_eq!(b_slug, "");
        Ok(())
    }

    #[test]
    fn external_mcp_hits_synthesize_explicit_provenance_when_missing() {
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let server_id = Uuid::new_v4();
        let wiki_uri = test_uri("https", "wiki.local/release");
        let payload = json!([
            {
                "type": "text",
                "text": serde_json::to_string(&json!({
                    "hits": [
                        {
                            "content": "User prefers dark theme",
                            "kind": "preference",
                            "tags": ["UI", "Theme"]
                        },
                        {
                            "content": "Deploy freezes on Friday",
                            "source_uri": wiki_uri,
                            "score": 0.88
                        }
                    ]
                })).unwrap_or_default()
            }
        ]);

        let hits = parse_external_mcp_hits(&payload, org_id, space_id, server_id, "mem-skill");
        assert_eq!(hits.len(), 2);
        assert_eq!(
            hits[0].entry.source_uri,
            format!("mcp://{server_id}/memory/0")
        );
        assert_eq!(hits[0].entry.kind, MemoryKind::Preference);
        assert_eq!(hits[0].entry.tags, vec!["ui", "theme"]);
        assert_eq!(hits[1].entry.source_uri, wiki_uri);
        assert_eq!(hits[1].score, 0.88);
    }

    #[test]
    fn external_mcp_hits_assign_deterministic_stable_uuids_when_id_missing() {
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let server_id = Uuid::new_v4();
        let explicit_id = Uuid::new_v4();
        let wiki_uri = test_uri("https", "wiki.local/release");

        let payload = json!([
            {
                "type": "text",
                "text": serde_json::to_string(&json!({
                    "hits": [
                        {
                            "content": "User prefers dark theme",
                            "kind": "preference"
                        },
                        {
                            "id": explicit_id.to_string(),
                            "content": "Deploy freezes on Friday",
                            "source_uri": wiki_uri
                        }
                    ]
                })).unwrap_or_default()
            }
        ]);

        let first = parse_external_mcp_hits(&payload, org_id, space_id, server_id, "mem-skill");
        let second = parse_external_mcp_hits(&payload, org_id, space_id, server_id, "mem-skill");

        assert_eq!(first.len(), 2);
        assert_eq!(second.len(), 2);
        assert_eq!(first[0].entry.id, second[0].entry.id);
        assert_eq!(first[0].entry.id.get_version_num(), 5);
        assert_eq!(first[0].entry.id.get_variant(), uuid::Variant::RFC4122);
        assert_eq!(first[1].entry.id, explicit_id);

        let other_server = Uuid::new_v4();
        let id_a = deterministic_mcp_memory_id(server_id, &wiki_uri, "alpha");
        let id_b = deterministic_mcp_memory_id(server_id, &wiki_uri, "beta");
        let id_c = deterministic_mcp_memory_id(other_server, &wiki_uri, "alpha");
        assert_ne!(id_a, id_b);
        assert_ne!(id_a, id_c);
    }

    #[test]
    fn pre_write_redaction_scrubs_secrets_and_populates_metadata()
    -> Result<(), Box<dyn std::error::Error>> {
        let openai = concat!("sk-proj-", "MemoryHubTestOpenAiSecret1234567890abcd");
        let anthropic = concat!("sk-ant-", "api03-MemoryHubAnthropicSecret987654321");
        let aws = concat!("AKIA", "IOSFODNN7EXAMPLE");
        let github = concat!("ghp_", "1234567890abcdefghijKLMNOPQRST");
        let jwt = concat!(
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.",
            "eyJzdWIiOiJ1c2VyXzQyIiwicm9sZSI6ImFkbWluIn0.",
            "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
        );
        let pem = concat!(
            "-----BEGIN ",
            "PRIVATE KEY-----\n",
            "MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA\n",
            "-----END PRIVATE KEY-----"
        );
        let db_pass = "MemoryHubDbSecret2027";
        let db_url = format!("postgres://fdbase:{db_pass}@127.0.0.1:5436/fdbase");

        let raw = format!(
            "  openai={openai}\nanthropic={anthropic}\naws={aws}\ngh={github}\njwt={jwt}\npem={pem}\ndb={db_url}  "
        );

        let prepared = prepare_redacted_memory_content(&raw)?;
        assert_eq!(prepared.redaction_count, 7);
        assert!(prepared.token_estimate > 0);
        for leaked in [
            openai,
            anthropic,
            aws,
            github,
            jwt,
            "MIIBVQIBADANBgkqhkiG9w0BAQEFAASCAT8wggE7AgEAAkEA",
            db_pass,
        ] {
            assert!(
                !prepared.content.contains(leaked),
                "prepared memory content leaked secret: {leaked}"
            );
        }

        let merged = merge_memory_metadata(
            Some(json!({ "origin": "chat", "redaction_count": 0 })),
            prepared.token_estimate,
            prepared.redaction_count,
        );
        assert_eq!(merged["origin"], json!("chat"));
        assert_eq!(merged["token_estimate"], json!(prepared.token_estimate));
        assert_eq!(merged["redaction_count"], json!(7));

        assert!(matches!(
            prepare_redacted_memory_content("   \n\t  "),
            Err(AppError::BadRequest(_))
        ));
        let oversized = "a".repeat(MAX_MEMORY_CONTENT_CHARS + 1);
        assert!(matches!(
            prepare_redacted_memory_content(&oversized),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[test]
    fn m1_policy_enforcement_blocks_forbidden_kind_and_missing_uri_with_422_and_emits_soft_warning()
    -> Result<(), Box<dyn std::error::Error>> {
        use fdbase_platform::memory::policy::{
            MEMORY_DEFAULT_PERSONAL_SKILL_MD, MEMORY_ENTERPRISE_STRICT_SKILL_MD,
        };
        use fdbase_platform::memory::secrets::RedactMode;

        let strict_policy = resolve_policy_from_markdown(
            "memory-enterprise-strict",
            Some(MEMORY_ENTERPRISE_STRICT_SKILL_MD),
        )
        .policy;
        assert_eq!(strict_policy.redact_mode, RedactMode::Strict);
        assert!(strict_policy.require_source_uri);

        let space_id = SpaceId::new();
        let valid_uri = format!("fdb://{space_id}/kb/doc/spec-1");
        let kind_err = enforce_policy_for_write(&strict_policy, MemoryKind::Preference, &valid_uri)
            .err()
            .ok_or("expected preference kind to be rejected by enterprise strict policy")?;
        assert!(is_memory_policy_422_error(&kind_err));

        let missing_uri_err = enforce_policy_for_write(&strict_policy, MemoryKind::Decision, "   ")
            .err()
            .ok_or("expected missing source_uri to be rejected by enterprise strict policy")?;
        assert!(is_memory_policy_422_error(&missing_uri_err));

        let invalid_uri_err =
            enforce_policy_for_write(&strict_policy, MemoryKind::Decision, "not-a-valid-uri")
                .err()
                .ok_or("expected invalid source_uri to be rejected by enterprise strict policy")?;
        assert!(is_memory_policy_422_error(&invalid_uri_err));

        let _ = enforce_policy_for_write(&strict_policy, MemoryKind::Decision, &valid_uri)?;

        let personal_policy = resolve_policy_from_markdown(
            "memory-default-personal",
            Some(MEMORY_DEFAULT_PERSONAL_SKILL_MD),
        )
        .policy;
        assert_eq!(personal_policy.redact_mode, RedactMode::Balanced);
        let _ = enforce_policy_for_write(&personal_policy, MemoryKind::Preference, &valid_uri)?;

        assert_eq!(
            evaluate_hot_tier_soft_warning(
                &strict_policy,
                MemoryTier::HotIndex,
                strict_policy.hot_token_cap,
            ),
            None
        );
        let warning = evaluate_hot_tier_soft_warning(
            &strict_policy,
            MemoryTier::HotIndex,
            strict_policy.hot_token_cap + 300,
        )
        .ok_or("expected hot_token_cap soft warning when exceeding cap")?;
        assert!(warning.contains("hot_token_cap_exceeded"));
        assert_eq!(MEMORY_WARNING_HEADER, "X-FDBase-Memory-Warning");
        Ok(())
    }

    #[tokio::test]
    async fn e3_access_stats_buffer_aggregates_without_touching_memory_rev()
    -> Result<(), Box<dyn std::error::Error>> {
        let pool = sqlx::postgres::PgPoolOptions::new()
            .connect_lazy("postgres://fdbase:fdbase@127.0.0.1:5436/fdbase")?;
        let hub = MemoryHub::new(pool, None);
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let entry_a = Uuid::new_v4();
        let entry_b = Uuid::new_v4();

        hub.record_recall_hits(org_id, space_id, &[entry_a, entry_b]);
        hub.record_recall_hits(org_id, space_id, &[entry_a]);
        assert_eq!(hub.pending_access_stat_count(), 2);

        let drained = hub.take_buffered_access_stats();
        assert_eq!(hub.pending_access_stat_count(), 0);
        assert_eq!(drained.len(), 2);

        let delta_a = drained
            .iter()
            .find(|u| u.entry_id == entry_a)
            .map(|u| u.delta);
        let delta_b = drained
            .iter()
            .find(|u| u.entry_id == entry_b)
            .map(|u| u.delta);
        assert_eq!(delta_a, Some(2));
        assert_eq!(delta_b, Some(1));
        Ok(())
    }
}
