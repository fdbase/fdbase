//! `MemoryHub` narrow-waist contract for pluggable memory (ADR-0002 Step 3).
//!
//! Enforces three non-negotiable architectural redlines:
//! 1. Strict `(org_id, space_id)` RBAC & tenant isolation on every query.
//! 2. Mandatory provenance (`source_uri`: canonical `fdb://` or explicit external scheme).
//! 3. Transparent user inspection, correction (`update_entry`), and `forget_entry`.

use std::sync::Arc;

use chrono::{DateTime, Utc};
use fdbase_proto::dto::mcp::InvokeMcpToolRequest;
use fdbase_proto::dto::memory::{
    MemoryDriverKind, MemoryEntryView, MemoryForgetResponse, MemoryIngestRequest, MemoryKind,
    MemoryProviderConfigView, MemoryRecallHit, MemoryRecallRequest, MemoryRecallResponse,
    MemoryUpdateRequest, UpdateMemoryProviderConfigRequest,
};
use fdbase_proto::{AppError, OrgId, Principal, SpaceId, UserId};
use serde_json::{Value, json};
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::mcp::McpService;
pub use crate::memory_helpers::{
    MAX_MEMORY_TAG_CHARS, MAX_MEMORY_TAGS, normalize_memory_tags, score_memory_match,
    validate_memory_source_uri, validate_provider_config,
};
use crate::memory_helpers::{escape_ilike, parse_external_mcp_hits};
use crate::tools::BoxFuture;

/// Default maximum number of memory entries returned by `list_entries`.
pub const DEFAULT_MEMORY_LIST_LIMIT: i64 = 50;
/// Maximum permitted number of memory entries returned in a single list or recall call.
pub const MAX_MEMORY_LIST_LIMIT: i64 = 200;
/// Default maximum number of hits returned by `recall`.
pub const DEFAULT_MEMORY_RECALL_LIMIT: i64 = 12;
/// Maximum permitted character length of a single memory entry's content.
pub const MAX_MEMORY_CONTENT_CHARS: usize = 16_384;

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

/// Narrow-waist pluggable memory service backed by PostgreSQL 17 and optional external MCP server.
#[derive(Debug, Clone)]
pub struct MemoryHub {
    pool: PgPool,
    mcp: Option<Arc<McpService>>,
}

impl MemoryHub {
    /// Creates a new [`MemoryHub`] backed by PG17 `pool` and an optional outbound [`McpService`].
    #[must_use]
    pub const fn new(pool: PgPool, mcp: Option<Arc<McpService>>) -> Self {
        Self { pool, mcp }
    }

    /// Lists active (non-forgotten) memory entries strictly scoped to `(org_id, space_id)`.
    pub async fn list_entries(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        kind: Option<MemoryKind>,
        limit: i64,
    ) -> Result<Vec<MemoryEntryView>, AppError> {
        let clamped_limit = limit.clamp(1, MAX_MEMORY_LIST_LIMIT);
        let rows = if let Some(kind_filter) = kind {
            sqlx::query(
                r#"
                SELECT id, org_id, space_id, provider_id, strategy_skill_slug, kind,
                       content, source_uri, source_label, tags_json, created_by,
                       created_at, updated_at
                FROM memory_entries
                WHERE org_id = $1 AND space_id = $2 AND forgotten_at IS NULL AND kind = $3
                ORDER BY created_at DESC
                LIMIT $4
                "#,
            )
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(kind_filter.as_str())
            .bind(clamped_limit)
            .fetch_all(&self.pool)
            .await
        } else {
            sqlx::query(
                r#"
                SELECT id, org_id, space_id, provider_id, strategy_skill_slug, kind,
                       content, source_uri, source_label, tags_json, created_by,
                       created_at, updated_at
                FROM memory_entries
                WHERE org_id = $1 AND space_id = $2 AND forgotten_at IS NULL
                ORDER BY created_at DESC
                LIMIT $3
                "#,
            )
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(clamped_limit)
            .fetch_all(&self.pool)
            .await
        }
        .map_err(|err| AppError::Internal(format!("failed listing memory_entries: {err}")))?;

        rows.into_iter().map(row_to_memory_entry).collect()
    }

    /// Ingests a new memory entry after enforcing non-empty content and ADR-0002 `source_uri`
    /// provenance validation.
    pub async fn ingest(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        created_by: Option<UserId>,
        req: MemoryIngestRequest,
    ) -> Result<MemoryEntryView, AppError> {
        let content = req.content.trim();
        if content.is_empty() {
            return Err(AppError::BadRequest(
                "memory content must not be empty".into(),
            ));
        }
        if content.chars().count() > MAX_MEMORY_CONTENT_CHARS {
            return Err(AppError::BadRequest(format!(
                "memory content exceeds maximum length of {MAX_MEMORY_CONTENT_CHARS} characters"
            )));
        }

        let source_uri = validate_memory_source_uri(&req.source_uri)?;
        let source_label = req
            .source_label
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let tags = normalize_memory_tags(req.tags);
        let tags_json = serde_json::to_value(&tags)
            .map_err(|err| AppError::Internal(format!("failed serializing memory tags: {err}")))?;

        let cfg = self.get_provider_config(org_id, space_id).await?;
        let strategy_skill_slug = req
            .strategy_skill_slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| cfg.strategy_skill_slug.clone());

        let row = sqlx::query(
            r#"
            INSERT INTO memory_entries (
                org_id, space_id, provider_id, strategy_skill_slug, kind,
                content, source_uri, source_label, tags_json, created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING id, org_id, space_id, provider_id, strategy_skill_slug, kind,
                      content, source_uri, source_label, tags_json, created_by,
                      created_at, updated_at
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(MemoryDriverKind::BuiltinSpace.as_str())
        .bind(&strategy_skill_slug)
        .bind(req.kind.as_str())
        .bind(content)
        .bind(&source_uri)
        .bind(&source_label)
        .bind(tags_json)
        .bind(created_by.map(|u| u.as_uuid()))
        .fetch_one(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed inserting memory_entries: {err}")))?;

        row_to_memory_entry(row)
    }

    /// Recalls ranked memories strictly scoped to `(org_id, space_id)` using PG17 FTS,
    /// ILIKE substring matching, and tag matching, plus best-effort external MCP fan-out
    /// when configured.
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
        let query_tokens: Vec<String> = query
            .to_ascii_lowercase()
            .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-')
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .collect();

        let rows = if let Some(kind_filter) = req.kind {
            sqlx::query(
                r#"
                SELECT id, org_id, space_id, provider_id, strategy_skill_slug, kind,
                       content, source_uri, source_label, tags_json, created_by,
                       created_at, updated_at,
                       ts_rank(to_tsvector('simple', content), plainto_tsquery('simple', $3))::float8 AS fts_rank
                FROM memory_entries
                WHERE org_id = $1
                  AND space_id = $2
                  AND forgotten_at IS NULL
                  AND kind = $4
                  AND (
                      to_tsvector('simple', content) @@ plainto_tsquery('simple', $3)
                      OR content ILIKE $5 ESCAPE '\'
                      OR tags_json ?| $6
                  )
                ORDER BY fts_rank DESC, updated_at DESC
                LIMIT $7
                "#,
            )
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(query)
            .bind(kind_filter.as_str())
            .bind(&like_pattern)
            .bind(&query_tokens)
            .bind(limit)
            .fetch_all(&self.pool)
            .await
        } else {
            sqlx::query(
                r#"
                SELECT id, org_id, space_id, provider_id, strategy_skill_slug, kind,
                       content, source_uri, source_label, tags_json, created_by,
                       created_at, updated_at,
                       ts_rank(to_tsvector('simple', content), plainto_tsquery('simple', $3))::float8 AS fts_rank
                FROM memory_entries
                WHERE org_id = $1
                  AND space_id = $2
                  AND forgotten_at IS NULL
                  AND (
                      to_tsvector('simple', content) @@ plainto_tsquery('simple', $3)
                      OR content ILIKE $4 ESCAPE '\'
                      OR tags_json ?| $5
                  )
                ORDER BY fts_rank DESC, updated_at DESC
                LIMIT $6
                "#,
            )
            .bind(org_id.as_uuid())
            .bind(space_id.as_uuid())
            .bind(query)
            .bind(&like_pattern)
            .bind(&query_tokens)
            .bind(limit)
            .fetch_all(&self.pool)
            .await
        }
        .map_err(|err| AppError::Internal(format!("failed recalling memory_entries: {err}")))?;

        let mut hits: Vec<MemoryRecallHit> = Vec::with_capacity(rows.len());
        for row in rows {
            let fts_rank: f64 = row.try_get("fts_rank").unwrap_or(0.0);
            let entry = row_to_memory_entry(row)?;
            let (score, matched_via) =
                score_memory_match(query, &entry.content, &entry.tags, fts_rank);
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

        hits.sort_by(|a, b| {
            b.score
                .total_cmp(&a.score)
                .then_with(|| b.entry.updated_at.cmp(&a.entry.updated_at))
        });
        hits.truncate(usize::try_from(limit).unwrap_or(DEFAULT_MEMORY_RECALL_LIMIT as usize));

        Ok(MemoryRecallResponse {
            hits,
            active_driver: cfg.active_driver,
            external_fallback_notice,
        })
    }

    /// Updates/corrects an active memory entry within `(org_id, space_id)` (ADR-0002 Redline #3).
    pub async fn update_entry(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_id: Uuid,
        req: MemoryUpdateRequest,
    ) -> Result<MemoryEntryView, AppError> {
        let existing_row = sqlx::query(
            r#"
            SELECT id, org_id, space_id, provider_id, strategy_skill_slug, kind,
                   content, source_uri, source_label, tags_json, created_by,
                   created_at, updated_at
            FROM memory_entries
            WHERE id = $1 AND org_id = $2 AND space_id = $3 AND forgotten_at IS NULL
            "#,
        )
        .bind(entry_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed loading memory_entry: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("memory entry '{entry_id}' not found")))?;

        let existing = row_to_memory_entry(existing_row)?;

        let new_content = match req.content {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(AppError::BadRequest(
                        "memory content must not be empty".into(),
                    ));
                }
                if trimmed.chars().count() > MAX_MEMORY_CONTENT_CHARS {
                    return Err(AppError::BadRequest(format!(
                        "memory content exceeds maximum length of {MAX_MEMORY_CONTENT_CHARS} characters"
                    )));
                }
                trimmed.to_string()
            }
            None => existing.content,
        };

        let new_kind = req.kind.unwrap_or(existing.kind);
        let new_tags = match req.tags {
            Some(list) => normalize_memory_tags(list),
            None => existing.tags,
        };
        let tags_json = serde_json::to_value(&new_tags)
            .map_err(|err| AppError::Internal(format!("failed serializing memory tags: {err}")))?;
        let new_source_label = req
            .source_label
            .map(|s| s.trim().to_string())
            .unwrap_or(existing.source_label);

        let updated_row = sqlx::query(
            r#"
            UPDATE memory_entries
            SET content = $1,
                kind = $2,
                tags_json = $3,
                source_label = $4,
                updated_at = now()
            WHERE id = $5 AND org_id = $6 AND space_id = $7 AND forgotten_at IS NULL
            RETURNING id, org_id, space_id, provider_id, strategy_skill_slug, kind,
                      content, source_uri, source_label, tags_json, created_by,
                      created_at, updated_at
            "#,
        )
        .bind(&new_content)
        .bind(new_kind.as_str())
        .bind(tags_json)
        .bind(&new_source_label)
        .bind(entry_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_one(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed updating memory_entry: {err}")))?;

        row_to_memory_entry(updated_row)
    }

    /// Soft-forgets a memory entry in PG17 (`forgotten_at = now()`) and dispatches a best-effort
    /// `memory_forget` RPC to the Space's bound MCP server when `active_driver == Mcp`.
    pub async fn forget_entry(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_id: Uuid,
    ) -> Result<MemoryForgetResponse, AppError> {
        let provider_id: Option<String> = sqlx::query_scalar(
            r#"
            UPDATE memory_entries
            SET forgotten_at = now(),
                updated_at = now()
            WHERE id = $1 AND org_id = $2 AND space_id = $3 AND forgotten_at IS NULL
            RETURNING provider_id
            "#,
        )
        .bind(entry_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed forgetting memory_entry: {err}")))?;

        let provider_id = provider_id
            .ok_or_else(|| AppError::NotFound(format!("memory entry '{entry_id}' not found")))?;

        let cfg = self.get_provider_config(org_id, space_id).await?;
        if cfg.active_driver == MemoryDriverKind::Mcp
            && let (Some(server_id), Some(mcp_svc)) = (cfg.mcp_server_id, self.mcp.as_ref())
        {
            let invoke_req = InvokeMcpToolRequest {
                tool_name: "memory_forget".to_string(),
                arguments: json!({
                    "space_id": space_id,
                    "entry_id": entry_id,
                }),
                space_id: Some(space_id),
            };
            if let Err(err) = mcp_svc.invoke_tool(org_id, server_id, invoke_req).await {
                tracing::warn!(
                    %space_id,
                    %server_id,
                    %entry_id,
                    error = %err,
                    "best-effort external MCP memory_forget failed"
                );
            }
        }

        Ok(MemoryForgetResponse {
            forgotten: true,
            entry_id,
            provider_id,
        })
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
            SELECT space_id, active_driver, mcp_server_id, strategy_skill_slug, updated_at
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
                let updated_at: DateTime<Utc> = r
                    .try_get("updated_at")
                    .map_err(map_col_err("memory_provider_bindings.updated_at"))?;
                Ok(MemoryProviderConfigView {
                    space_id,
                    active_driver,
                    mcp_server_id,
                    strategy_skill_slug,
                    updated_at: Some(updated_at),
                })
            }
            None => Ok(MemoryProviderConfigView {
                space_id,
                active_driver: MemoryDriverKind::BuiltinSpace,
                mcp_server_id: None,
                strategy_skill_slug: String::new(),
                updated_at: None,
            }),
        }
    }

    /// Upserts the Space's active memory driver and optional `SKILL.md` strategy slug.
    pub async fn update_provider_config(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        updated_by: Option<UserId>,
        req: UpdateMemoryProviderConfigRequest,
    ) -> Result<MemoryProviderConfigView, AppError> {
        let (active_driver, mcp_server_id, strategy_skill_slug) = validate_provider_config(&req)?;

        let row = sqlx::query(
            r#"
            INSERT INTO memory_provider_bindings (
                space_id, org_id, active_driver, mcp_server_id, strategy_skill_slug, updated_by, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, now())
            ON CONFLICT (space_id) DO UPDATE SET
                active_driver = EXCLUDED.active_driver,
                mcp_server_id = EXCLUDED.mcp_server_id,
                strategy_skill_slug = EXCLUDED.strategy_skill_slug,
                updated_by = EXCLUDED.updated_by,
                updated_at = now()
            RETURNING space_id, active_driver, mcp_server_id, strategy_skill_slug, updated_at
            "#,
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(active_driver.as_str())
        .bind(mcp_server_id)
        .bind(&strategy_skill_slug)
        .bind(updated_by.map(|u| u.as_uuid()))
        .fetch_one(&self.pool)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed upserting memory_provider_bindings: {err}"))
        })?;

        let updated_at: DateTime<Utc> = row
            .try_get("updated_at")
            .map_err(map_col_err("memory_provider_bindings.updated_at"))?;

        Ok(MemoryProviderConfigView {
            space_id,
            active_driver,
            mcp_server_id,
            strategy_skill_slug,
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
        Box::pin(
            async move { Self::forget_entry(self, principal.org_id, space_id, entry_id).await },
        )
    }

    fn list<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: SpaceId,
        kind: Option<MemoryKind>,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<MemoryEntryView>, AppError>> {
        Box::pin(
            async move { Self::list_entries(self, principal.org_id, space_id, kind, limit).await },
        )
    }
}

fn row_to_memory_entry(row: sqlx::postgres::PgRow) -> Result<MemoryEntryView, AppError> {
    let id: Uuid = row.try_get("id").map_err(map_col_err("id"))?;
    let org_id = OrgId::from_uuid(
        row.try_get::<Uuid, _>("org_id")
            .map_err(map_col_err("org_id"))?,
    );
    let space_id = SpaceId::from_uuid(
        row.try_get::<Uuid, _>("space_id")
            .map_err(map_col_err("space_id"))?,
    );
    let provider_id: String = row
        .try_get("provider_id")
        .map_err(map_col_err("provider_id"))?;
    let strategy_skill_slug: String = row
        .try_get("strategy_skill_slug")
        .map_err(map_col_err("strategy_skill_slug"))?;
    let kind_raw: String = row.try_get("kind").map_err(map_col_err("kind"))?;
    let kind = MemoryKind::parse(&kind_raw)?;
    let content: String = row.try_get("content").map_err(map_col_err("content"))?;
    let source_uri: String = row
        .try_get("source_uri")
        .map_err(map_col_err("source_uri"))?;
    let source_label: String = row
        .try_get("source_label")
        .map_err(map_col_err("source_label"))?;
    let tags_val: Value = row.try_get("tags_json").map_err(map_col_err("tags_json"))?;
    let tags: Vec<String> = serde_json::from_value(tags_val).unwrap_or_default();
    let created_by: Option<UserId> = row
        .try_get::<Option<Uuid>, _>("created_by")
        .map_err(map_col_err("created_by"))?
        .map(UserId::from_uuid);
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(map_col_err("updated_at"))?;

    Ok(MemoryEntryView {
        id,
        org_id,
        space_id,
        provider_id,
        strategy_skill_slug,
        kind,
        content,
        source_uri,
        source_label,
        tags,
        created_by,
        created_at,
        updated_at,
    })
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading memory_entries.{col}: {err}"))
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

        // Rejected cases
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
    fn provider_config_rejects_mcp_without_server_id() -> Result<(), Box<dyn std::error::Error>> {
        let invalid = UpdateMemoryProviderConfigRequest {
            active_driver: MemoryDriverKind::Mcp,
            mcp_server_id: None,
            strategy_skill_slug: Some("distill".to_string()),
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
        };
        let (driver, sid, slug) = validate_provider_config(&valid_mcp)?;
        assert_eq!(driver, MemoryDriverKind::Mcp);
        assert_eq!(sid, Some(server_id));
        assert_eq!(slug, "distill");

        let valid_builtin = UpdateMemoryProviderConfigRequest {
            active_driver: MemoryDriverKind::BuiltinSpace,
            mcp_server_id: None,
            strategy_skill_slug: None,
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
}
