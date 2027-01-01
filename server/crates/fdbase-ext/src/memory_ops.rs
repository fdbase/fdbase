//! `MemoryHub` mutation, forgetting (tombstones), and provider configuration operations.

use chrono::{DateTime, Utc};
use fdbase_platform::memory::compute_memory_fingerprint;
use fdbase_proto::dto::mcp::InvokeMcpToolRequest;
use fdbase_proto::dto::memory::{
    DEFAULT_HOT_TOKEN_CAP, DEFAULT_INDEX_TOKEN_CAP, MemoryDriverKind, MemoryEntryView,
    MemoryForgetResponse, MemoryProviderConfigView, MemoryUpdateRequest,
    UpdateMemoryProviderConfigRequest,
};
use fdbase_proto::{AppError, OrgId, SpaceId, UserId};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::memory::MemoryHub;
use crate::memory_helpers::{validate_provider_config, validate_token_caps};
use crate::memory_versions::{bump_space_memory_rev, map_col_err, upsert_tombstone};

impl MemoryHub {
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
                   memory_rev, hot_token_cap, index_token_cap, dreamer_enabled, updated_at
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
                let dreamer_enabled: bool = r
                    .try_get("dreamer_enabled")
                    .map_err(map_col_err("memory_provider_bindings.dreamer_enabled"))?;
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
                    dreamer_enabled,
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
                dreamer_enabled: false,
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
        let insert_dreamer = req.dreamer_enabled.unwrap_or(false);

        let row = sqlx::query(
            r#"
            INSERT INTO memory_provider_bindings (
                space_id, org_id, active_driver, mcp_server_id, strategy_skill_slug,
                hot_token_cap, index_token_cap, dreamer_enabled, updated_by, updated_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
            ON CONFLICT (space_id) DO UPDATE SET
                active_driver = EXCLUDED.active_driver,
                mcp_server_id = EXCLUDED.mcp_server_id,
                strategy_skill_slug = EXCLUDED.strategy_skill_slug,
                hot_token_cap = COALESCE($10, memory_provider_bindings.hot_token_cap),
                index_token_cap = COALESCE($11, memory_provider_bindings.index_token_cap),
                dreamer_enabled = COALESCE($12, memory_provider_bindings.dreamer_enabled),
                updated_by = EXCLUDED.updated_by,
                updated_at = now()
            RETURNING space_id, active_driver, mcp_server_id, strategy_skill_slug,
                      memory_rev, hot_token_cap, index_token_cap, dreamer_enabled, updated_at
            "#,
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(active_driver.as_str())
        .bind(mcp_server_id)
        .bind(&strategy_skill_slug)
        .bind(insert_hot)
        .bind(insert_index)
        .bind(insert_dreamer)
        .bind(updated_by.map(|u| u.as_uuid()))
        .bind(hot_cap_opt)
        .bind(index_cap_opt)
        .bind(req.dreamer_enabled)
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
        let dreamer_enabled: bool = row
            .try_get("dreamer_enabled")
            .map_err(map_col_err("memory_provider_bindings.dreamer_enabled"))?;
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
            dreamer_enabled,
            updated_at: Some(updated_at),
        })
    }
}
