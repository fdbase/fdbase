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
    MAX_MEMORY_CONTENT_CHARS, MAX_MEMORY_TAG_CHARS, MAX_MEMORY_TAGS, PreparedMemoryContent,
    deterministic_mcp_memory_id, merge_memory_metadata, normalize_memory_tags,
    prepare_redacted_memory_content, score_memory_match, validate_memory_source_uri,
    validate_provider_config,
};
use crate::memory_helpers::{escape_ilike, parse_external_mcp_hits};
use crate::tools::BoxFuture;

/// Default maximum number of memory entries returned by `list_entries`.
pub const DEFAULT_MEMORY_LIST_LIMIT: i64 = 50;
/// Maximum permitted number of memory entries returned in a single list or recall call.
pub const MAX_MEMORY_LIST_LIMIT: i64 = 200;
/// Default maximum number of hits returned by `recall`.
pub const DEFAULT_MEMORY_RECALL_LIMIT: i64 = 12;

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

    /// Ingests a new memory entry after enforcing non-empty content, pre-write secret redaction,
    /// token estimation, and ADR-0002 `source_uri` provenance validation.
    ///
    /// When `active_driver == Mcp`, also dispatches a best-effort `memory_ingest` RPC with the
    /// redacted content to the Space's bound MCP server after local PG17 provenance persistence.
    pub async fn ingest(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        created_by: Option<UserId>,
        req: MemoryIngestRequest,
    ) -> Result<MemoryEntryView, AppError> {
        let prepared = prepare_redacted_memory_content(&req.content)?;
        if prepared.redaction_count > 0 {
            tracing::info!(
                %org_id,
                %space_id,
                redaction_count = prepared.redaction_count,
                rules = ?prepared.redacted_rules,
                "redacted secrets before persisting memory entry"
            );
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
        let metadata_json =
            merge_memory_metadata(None, prepared.token_estimate, prepared.redaction_count);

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
                content, source_uri, source_label, tags_json, metadata_json, created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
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

        if cfg.active_driver == MemoryDriverKind::Mcp
            && let (Some(server_id), Some(mcp_svc)) = (cfg.mcp_server_id, self.mcp.as_ref())
        {
            let invoke_req = InvokeMcpToolRequest {
                tool_name: "memory_ingest".to_string(),
                arguments: json!({
                    "space_id": space_id,
                    "entry_id": entry.id,
                    "kind": entry.kind.as_str(),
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

        Ok(entry)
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

    /// Updates/corrects an active memory entry within `(org_id, space_id)` (ADR-0002 Redline #3),
    /// always applying pre-write secret redaction and updating `token_estimate` / `redaction_count`
    /// inside `metadata_json`.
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
                   content, source_uri, source_label, tags_json, metadata_json, created_by,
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

        let existing_metadata: Value = existing_row
            .try_get("metadata_json")
            .map_err(map_col_err("metadata_json"))?;
        let existing = row_to_memory_entry(existing_row)?;

        let (content_updated, raw_content) = match req.content {
            Some(raw) => (true, raw),
            None => (false, existing.content),
        };
        let prepared = prepare_redacted_memory_content(&raw_content)?;
        if prepared.redaction_count > 0 {
            tracing::info!(
                %org_id,
                %space_id,
                %entry_id,
                redaction_count = prepared.redaction_count,
                rules = ?prepared.redacted_rules,
                "redacted secrets before updating memory entry"
            );
        }

        let effective_redaction_count = if content_updated || prepared.redaction_count > 0 {
            prepared.redaction_count
        } else {
            existing_metadata
                .get("redaction_count")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0)
        };
        let metadata_json = merge_memory_metadata(
            Some(existing_metadata),
            prepared.token_estimate,
            effective_redaction_count,
        );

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
                metadata_json = $5,
                updated_at = now()
            WHERE id = $6 AND org_id = $7 AND space_id = $8 AND forgotten_at IS NULL
            RETURNING id, org_id, space_id, provider_id, strategy_skill_slug, kind,
                      content, source_uri, source_label, tags_json, created_by,
                      created_at, updated_at
            "#,
        )
        .bind(&prepared.content)
        .bind(new_kind.as_str())
        .bind(tags_json)
        .bind(&new_source_label)
        .bind(metadata_json)
        .bind(entry_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_one(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed updating memory_entry: {err}")))?;

        row_to_memory_entry(updated_row)
    }

    /// Soft-forgets a memory entry in PG17 (`forgotten_at = now()`) and dispatches a `memory_forget`
    /// RPC to the Space's bound MCP server when `active_driver == Mcp`.
    ///
    /// When no active local PG17 row matches but an external MCP driver is bound, delegates
    /// `memory_forget` to the bound MCP server before returning `NotFound`.
    pub async fn forget_entry(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        entry_id: Uuid,
    ) -> Result<MemoryForgetResponse, AppError> {
        let local_provider_id: Option<String> = sqlx::query_scalar(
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

        let cfg = self.get_provider_config(org_id, space_id).await?;
        let mcp_binding = if cfg.active_driver == MemoryDriverKind::Mcp {
            cfg.mcp_server_id.zip(self.mcp.as_ref())
        } else {
            None
        };

        if let Some(provider_id) = local_provider_id {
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

        // Distinct server/source_uri/content produces distinct deterministic IDs.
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
        assert!(prepared.content.contains("[REDACTED:openai_api_key]"));
        assert!(prepared.content.contains("[REDACTED:anthropic_api_key]"));
        assert!(prepared.content.contains("[REDACTED:aws_access_key]"));
        assert!(prepared.content.contains("[REDACTED:github_token]"));
        assert!(prepared.content.contains("[REDACTED:jwt_token]"));
        assert!(prepared.content.contains("[REDACTED:pem_private_key]"));
        assert!(
            prepared
                .content
                .contains("postgres://fdbase:[REDACTED:db_password]@127.0.0.1:5436/fdbase")
        );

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
}
