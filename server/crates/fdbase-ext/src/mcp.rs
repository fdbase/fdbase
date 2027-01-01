//! Outbound MCP Client (HTTP JSON-RPC 2.0 + Stdio JSON-RPC 2.0) with 3-failure 1-hour
//! circuit breaker and PG17 persistence.

#[path = "mcp_controls.rs"]
mod mcp_controls;

use std::collections::{BTreeMap, HashMap};
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_platform::netsec;
use fdbase_platform::vault::SecretStore;
use fdbase_proto::dto::mcp::{
    CreateMcpServerRequest, InvokeMcpToolRequest, McpDiscoveredTool, McpServerSummary,
    McpSyncResponse, McpToolCallResponse, McpToolStats, McpTransport, UpdateMcpServerRequest,
};
use fdbase_proto::{AppError, OrgId, SecretId, SecretScopeType, SpaceId, UserId};
use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

pub(crate) use mcp_controls::extract_jsonrpc_result;
pub use mcp_controls::{
    apply_tool_stats_sample, filter_enabled_tools, is_tool_disabled, normalize_disabled_tools,
};
use mcp_controls::{parse_discovered_tools, parse_headers_object, parse_sse_jsonrpc_response};

use crate::mcp_stdio::call_stdio_rpc;
pub use crate::mcp_stdio::{
    FDBASE_ALLOW_STDIO_MCP_ENV, STDIO_ENV_ALLOWLIST, build_sanitized_stdio_env,
    ensure_stdio_mcp_allowed, is_sensitive_env_key, is_stdio_mcp_allowed, parse_stdio_mcp_allowed,
};

/// Number of consecutive failures required to trip the MCP circuit breaker.
pub const MCP_CIRCUIT_FAILURE_THRESHOLD: i32 = 3;
/// Duration in seconds (1 hour) that a tripped MCP circuit breaker remains open.
pub const MCP_CIRCUIT_OPEN_DURATION_SECS: i64 = 3600;
/// Timeout in seconds for outbound MCP JSON-RPC calls.
pub const MCP_RPC_TIMEOUT_SECS: u64 = 15;
/// Supported MCP protocol version advertised during `initialize`.
pub const MCP_PROTOCOL_VERSION: &str = "2025-03-26";
/// Maximum allowed byte length for an outbound MCP HTTP RPC response body (4 MiB).
pub const MAX_MCP_HTTP_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

const MAX_LAST_ERROR_CHARS: usize = 1000;

/// Returns `true` when the circuit breaker is currently open at `now`.
#[must_use]
pub fn is_circuit_open(circuit_open_until: Option<DateTime<Utc>>, now: DateTime<Utc>) -> bool {
    circuit_open_until.is_some_and(|until| until > now)
}

/// Pure circuit-breaker state transition helper for consecutive failures.
#[must_use]
pub fn evaluate_failure_transition(
    current_failures: i32,
    now: DateTime<Utc>,
) -> (i32, Option<DateTime<Utc>>) {
    let next_failures = current_failures.saturating_add(1);
    let open_until = if next_failures >= MCP_CIRCUIT_FAILURE_THRESHOLD {
        Some(now + chrono::Duration::seconds(MCP_CIRCUIT_OPEN_DURATION_SECS))
    } else {
        None
    };
    (next_failures, open_until)
}

#[derive(Debug, Clone)]
struct McpServerRow {
    summary: McpServerSummary,
    headers_secret_id: Option<SecretId>,
}

/// Outbound MCP client & PG17 server configuration service with 3-failure 1-hour circuit breaker.
#[derive(Debug, Clone)]
pub struct McpService {
    db: DbPool,
    secrets: SecretStore,
}

impl McpService {
    #[must_use]
    pub const fn new(db: DbPool, secrets: SecretStore) -> Self {
        Self { db, secrets }
    }

    /// Lists MCP servers configured in `org_id`, optionally scoped to a specific `space_id`
    /// (including org-wide servers where `space_id IS NULL`).
    pub async fn list_servers(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
    ) -> Result<Vec<McpServerSummary>, AppError> {
        let rows = if let Some(sid) = space_id {
            sqlx::query(
                r#"
                SELECT id, org_id, space_id, name, transport, endpoint_url, command, args_json,
                       headers_secret_id, enabled, allow_private, consecutive_failures,
                       circuit_open_until, last_error, last_healthy_at, discovered_tools_json,
                       disabled_tools_json, tool_stats_json, created_at, updated_at
                FROM mcp_servers
                WHERE org_id = $1 AND (space_id = $2 OR space_id IS NULL)
                ORDER BY created_at DESC
                "#,
            )
            .bind(org_id.as_uuid())
            .bind(sid.as_uuid())
            .fetch_all(self.db.pool())
            .await
        } else {
            sqlx::query(
                r#"
                SELECT id, org_id, space_id, name, transport, endpoint_url, command, args_json,
                       headers_secret_id, enabled, allow_private, consecutive_failures,
                       circuit_open_until, last_error, last_healthy_at, discovered_tools_json,
                       disabled_tools_json, tool_stats_json, created_at, updated_at
                FROM mcp_servers
                WHERE org_id = $1
                ORDER BY created_at DESC
                "#,
            )
            .bind(org_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
        }
        .map_err(|err| AppError::Internal(format!("failed listing mcp_servers: {err}")))?;

        rows.into_iter()
            .map(|r| row_to_mcp_server(r).map(|m| m.summary))
            .collect()
    }

    /// Fetches a single MCP server summary in `org_id`.
    pub async fn get_server(&self, org_id: OrgId, id: Uuid) -> Result<McpServerSummary, AppError> {
        self.load_server_row(org_id, id).await.map(|r| r.summary)
    }

    /// Creates a new MCP server configuration, validating transport/SSRF rules and encrypting
    /// optional secret HTTP headers in `SecretStore`.
    pub async fn create_server(
        &self,
        org_id: OrgId,
        created_by: UserId,
        req: CreateMcpServerRequest,
    ) -> Result<McpServerSummary, AppError> {
        let name = req.name.trim();
        if name.is_empty() {
            return Err(AppError::BadRequest(
                "MCP server name must not be empty".into(),
            ));
        }

        let allow_private = req.allow_private.unwrap_or(false);
        let enabled = req.enabled.unwrap_or(true);
        let ValidatedTransportConfig {
            endpoint_url,
            command,
            args,
        } = validate_transport_config(
            req.transport,
            req.endpoint_url.as_deref(),
            req.command.as_deref(),
            &req.args,
            allow_private,
        )?;

        let server_id = Uuid::new_v4();
        let headers_secret_id = if let Some(headers_val) = req.headers_json {
            let parsed = parse_headers_object(&headers_val)?;
            if parsed.is_empty() {
                None
            } else {
                let bytes = serde_json::to_vec(&parsed).map_err(|err| {
                    AppError::Internal(format!("failed serializing MCP headers: {err}"))
                })?;
                let secret_id = self
                    .secrets
                    .upsert_secret(
                        org_id,
                        SecretScopeType::Org,
                        Some(server_id),
                        &format!("mcp_headers:{server_id}"),
                        &bytes,
                        Some(created_by),
                    )
                    .await?;
                Some(secret_id)
            }
        } else {
            None
        };

        let args_json = serde_json::to_value(&args)
            .map_err(|err| AppError::Internal(format!("failed serializing args: {err}")))?;
        let disabled_tools = normalize_disabled_tools(&req.disabled_tools.unwrap_or_default());
        let disabled_tools_json = serde_json::to_value(&disabled_tools).map_err(|err| {
            AppError::Internal(format!("failed serializing disabled_tools: {err}"))
        })?;

        let row = sqlx::query(
            r#"
            INSERT INTO mcp_servers (
                id, org_id, space_id, name, transport, endpoint_url, command, args_json,
                headers_secret_id, enabled, allow_private, disabled_tools_json, created_by
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
            RETURNING id, org_id, space_id, name, transport, endpoint_url, command, args_json,
                      headers_secret_id, enabled, allow_private, consecutive_failures,
                      circuit_open_until, last_error, last_healthy_at, discovered_tools_json,
                      disabled_tools_json, tool_stats_json, created_at, updated_at
            "#,
        )
        .bind(server_id)
        .bind(org_id.as_uuid())
        .bind(req.space_id.map(|s| s.as_uuid()))
        .bind(name)
        .bind(req.transport.as_str())
        .bind(endpoint_url)
        .bind(command)
        .bind(args_json)
        .bind(headers_secret_id.map(|s| s.as_uuid()))
        .bind(enabled)
        .bind(allow_private)
        .bind(disabled_tools_json)
        .bind(created_by.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed creating MCP server: {err}")))?;

        row_to_mcp_server(row).map(|r| r.summary)
    }

    /// Updates an existing MCP server, optionally rotating encrypted headers or resetting the
    /// circuit breaker.
    pub async fn update_server(
        &self,
        org_id: OrgId,
        id: Uuid,
        req: UpdateMcpServerRequest,
    ) -> Result<McpServerSummary, AppError> {
        let existing = self.load_server_row(org_id, id).await?;

        let new_name = match req.name {
            Some(ref n) => {
                let trimmed = n.trim();
                if trimmed.is_empty() {
                    return Err(AppError::BadRequest(
                        "MCP server name must not be empty".into(),
                    ));
                }
                trimmed.to_string()
            }
            None => existing.summary.name.clone(),
        };

        let new_allow_private = req.allow_private.unwrap_or(existing.summary.allow_private);
        let new_enabled = req.enabled.unwrap_or(existing.summary.enabled);
        let candidate_url = req
            .endpoint_url
            .or_else(|| existing.summary.endpoint_url.clone());
        let candidate_cmd = req.command.or_else(|| existing.summary.command.clone());
        let candidate_args = req.args.unwrap_or_else(|| existing.summary.args.clone());

        let ValidatedTransportConfig {
            endpoint_url,
            command,
            args,
        } = validate_transport_config(
            existing.summary.transport,
            candidate_url.as_deref(),
            candidate_cmd.as_deref(),
            &candidate_args,
            new_allow_private,
        )?;

        let mut headers_secret_id = existing.headers_secret_id;
        if let Some(headers_val) = req.headers_json {
            let parsed = parse_headers_object(&headers_val)?;
            if parsed.is_empty() {
                if let Some(old_sec) = headers_secret_id.take() {
                    let _ = self.secrets.delete_secret(org_id, old_sec).await?;
                }
            } else {
                let bytes = serde_json::to_vec(&parsed).map_err(|err| {
                    AppError::Internal(format!("failed serializing MCP headers: {err}"))
                })?;
                let secret_id = self
                    .secrets
                    .upsert_secret(
                        org_id,
                        SecretScopeType::Org,
                        Some(id),
                        &format!("mcp_headers:{id}"),
                        &bytes,
                        None,
                    )
                    .await?;
                headers_secret_id = Some(secret_id);
            }
        }

        let reset = req.reset_circuit.unwrap_or(false);
        let (consecutive_failures, circuit_open_until, last_error) = if reset {
            (0, None, None)
        } else {
            (
                existing.summary.consecutive_failures,
                existing.summary.circuit_open_until,
                existing.summary.last_error.clone(),
            )
        };

        let args_json = serde_json::to_value(&args)
            .map_err(|err| AppError::Internal(format!("failed serializing args: {err}")))?;
        let new_disabled_tools = match req.disabled_tools {
            Some(ref list) => normalize_disabled_tools(list),
            None => existing.summary.disabled_tools.clone(),
        };
        let disabled_tools_json = serde_json::to_value(&new_disabled_tools).map_err(|err| {
            AppError::Internal(format!("failed serializing disabled_tools: {err}"))
        })?;

        let row = sqlx::query(
            r#"
            UPDATE mcp_servers
            SET name = $1,
                endpoint_url = $2,
                command = $3,
                args_json = $4,
                headers_secret_id = $5,
                enabled = $6,
                allow_private = $7,
                consecutive_failures = $8,
                circuit_open_until = $9,
                last_error = $10,
                disabled_tools_json = $11,
                updated_at = now()
            WHERE id = $12 AND org_id = $13
            RETURNING id, org_id, space_id, name, transport, endpoint_url, command, args_json,
                      headers_secret_id, enabled, allow_private, consecutive_failures,
                      circuit_open_until, last_error, last_healthy_at, discovered_tools_json,
                      disabled_tools_json, tool_stats_json, created_at, updated_at
            "#,
        )
        .bind(&new_name)
        .bind(endpoint_url)
        .bind(command)
        .bind(args_json)
        .bind(headers_secret_id.map(|s| s.as_uuid()))
        .bind(new_enabled)
        .bind(new_allow_private)
        .bind(consecutive_failures)
        .bind(circuit_open_until)
        .bind(last_error)
        .bind(disabled_tools_json)
        .bind(id)
        .bind(org_id.as_uuid())
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed updating MCP server: {err}")))?;

        row_to_mcp_server(row).map(|r| r.summary)
    }

    /// Deletes an MCP server and cleans up any linked encrypted secret headers.
    pub async fn delete_server(&self, org_id: OrgId, id: Uuid) -> Result<(), AppError> {
        let existing = self.load_server_row(org_id, id).await?;

        let res = sqlx::query("DELETE FROM mcp_servers WHERE id = $1 AND org_id = $2")
            .bind(id)
            .bind(org_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed deleting MCP server: {err}")))?;

        if res.rows_affected() == 0 {
            return Err(AppError::NotFound(format!("MCP server '{id}' not found")));
        }

        if let Some(secret_id) = existing.headers_secret_id {
            let _ = self.secrets.delete_secret(org_id, secret_id).await?;
        }
        Ok(())
    }

    /// Resets consecutive failures and marks the server healthy after a successful RPC.
    pub async fn record_success(&self, id: Uuid) -> Result<(), AppError> {
        sqlx::query(
            r#"
            UPDATE mcp_servers
            SET consecutive_failures = 0,
                circuit_open_until = NULL,
                last_error = NULL,
                last_healthy_at = now(),
                updated_at = now()
            WHERE id = $1
            "#,
        )
        .bind(id)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed recording MCP success: {err}")))?;
        Ok(())
    }

    /// Atomically increments consecutive failures and opens the 1-hour circuit breaker once the
    /// failure count reaches [`MCP_CIRCUIT_FAILURE_THRESHOLD`] (3).
    pub async fn record_failure(
        &self,
        id: Uuid,
        err_msg: &str,
    ) -> Result<(i32, Option<DateTime<Utc>>), AppError> {
        let truncated: String = err_msg.chars().take(MAX_LAST_ERROR_CHARS).collect();
        let row = sqlx::query(
            r#"
            UPDATE mcp_servers
            SET consecutive_failures = consecutive_failures + 1,
                last_error = $2,
                circuit_open_until = CASE
                    WHEN consecutive_failures + 1 >= $3 THEN now() + make_interval(secs => $4)
                    ELSE circuit_open_until
                END,
                updated_at = now()
            WHERE id = $1
            RETURNING consecutive_failures, circuit_open_until
            "#,
        )
        .bind(id)
        .bind(&truncated)
        .bind(MCP_CIRCUIT_FAILURE_THRESHOLD)
        .bind(MCP_CIRCUIT_OPEN_DURATION_SECS as f64)
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed recording MCP failure: {err}")))?;

        let consecutive_failures: i32 = row
            .try_get("consecutive_failures")
            .map_err(map_col_err("consecutive_failures"))?;
        let circuit_open_until: Option<DateTime<Utc>> = row
            .try_get("circuit_open_until")
            .map_err(map_col_err("circuit_open_until"))?;
        Ok((consecutive_failures, circuit_open_until))
    }

    /// Synchronizes discovered tools from an outbound MCP server (`initialize` + `tools/list`).
    pub async fn sync_server(&self, org_id: OrgId, id: Uuid) -> Result<McpSyncResponse, AppError> {
        let server_row = self.load_server_row(org_id, id).await?;
        if !server_row.summary.enabled {
            return Err(AppError::BadRequest("MCP server is disabled".into()));
        }
        if is_circuit_open(server_row.summary.circuit_open_until, Utc::now()) {
            return Err(AppError::RateLimited(
                "MCP server circuit breaker is open (wait 1h or reset manually)".into(),
            ));
        }

        let rpc_res = match server_row.summary.transport {
            McpTransport::Http => {
                let url = server_row.summary.endpoint_url.as_deref().ok_or_else(|| {
                    AppError::BadRequest("HTTP MCP server missing endpoint_url".into())
                })?;
                let headers = self
                    .load_secret_headers(org_id, server_row.headers_secret_id)
                    .await?;
                let init_params = json!({
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": { "name": "fdbase", "version": env!("CARGO_PKG_VERSION") }
                });
                let _ = call_http_rpc(
                    url,
                    server_row.summary.allow_private,
                    &headers,
                    "initialize",
                    init_params,
                )
                .await;
                call_http_rpc(
                    url,
                    server_row.summary.allow_private,
                    &headers,
                    "tools/list",
                    json!({}),
                )
                .await
            }
            McpTransport::Stdio => {
                ensure_stdio_mcp_allowed()?;
                let cmd = server_row.summary.command.as_deref().ok_or_else(|| {
                    AppError::BadRequest("Stdio MCP server missing command".into())
                })?;
                call_stdio_rpc(cmd, &server_row.summary.args, "tools/list", json!({})).await
            }
        };

        let result_val = match rpc_res {
            Ok(val) => val,
            Err(err) => {
                let err_msg = err.to_string();
                let _ = self.record_failure(id, &err_msg).await;
                let updated = self.get_server(org_id, id).await?;
                return Ok(McpSyncResponse {
                    server: updated,
                    tools_synced: 0,
                    ok: false,
                    error: Some(err_msg),
                });
            }
        };

        let tools = parse_discovered_tools(&result_val);
        let tools_synced = tools.len();
        let tools_json = serde_json::to_value(&tools).map_err(|err| {
            AppError::Internal(format!("failed serializing discovered MCP tools: {err}"))
        })?;

        sqlx::query(
            "UPDATE mcp_servers SET discovered_tools_json = $1, updated_at = now() WHERE id = $2",
        )
        .bind(tools_json)
        .bind(id)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed persisting discovered tools: {err}")))?;

        self.record_success(id).await?;
        let updated = self.get_server(org_id, id).await?;
        Ok(McpSyncResponse {
            server: updated,
            tools_synced,
            ok: true,
            error: None,
        })
    }

    /// Invokes a discovered tool on an outbound MCP server with graceful degradation when disabled
    /// or when the 3-failure 1-hour circuit breaker is open.
    pub async fn invoke_tool(
        &self,
        org_id: OrgId,
        id: Uuid,
        req: InvokeMcpToolRequest,
    ) -> Result<McpToolCallResponse, AppError> {
        let server_row = self.load_server_row(org_id, id).await?;
        if !server_row.summary.enabled {
            return Ok(McpToolCallResponse {
                ok: false,
                is_error: true,
                content: json!([]),
                circuit_open: false,
                error: Some("MCP server is disabled".into()),
            });
        }

        if is_circuit_open(server_row.summary.circuit_open_until, Utc::now()) {
            return Ok(McpToolCallResponse {
                ok: false,
                is_error: true,
                content: json!([]),
                circuit_open: true,
                error: Some(
                    "MCP server circuit breaker is open (tripped after 3 consecutive failures)"
                        .into(),
                ),
            });
        }

        let tool_name = req.tool_name.trim();
        if tool_name.is_empty() {
            return Err(AppError::BadRequest("tool_name must not be empty".into()));
        }
        if is_tool_disabled(&server_row.summary, tool_name) {
            return Err(AppError::Forbidden(format!(
                "MCP tool '{tool_name}' is disabled on server '{}'",
                server_row.summary.name
            )));
        }

        let call_params = json!({
            "name": tool_name,
            "arguments": req.arguments,
        });
        let started = Instant::now();
        let mut tool_stats = server_row.summary.tool_stats.clone();

        let rpc_res = match server_row.summary.transport {
            McpTransport::Http => {
                let url = server_row.summary.endpoint_url.as_deref().ok_or_else(|| {
                    AppError::BadRequest("HTTP MCP server missing endpoint_url".into())
                })?;
                let headers = self
                    .load_secret_headers(org_id, server_row.headers_secret_id)
                    .await?;
                call_http_rpc(
                    url,
                    server_row.summary.allow_private,
                    &headers,
                    "tools/call",
                    call_params,
                )
                .await
            }
            McpTransport::Stdio => {
                ensure_stdio_mcp_allowed()?;
                let cmd = server_row.summary.command.as_deref().ok_or_else(|| {
                    AppError::BadRequest("Stdio MCP server missing command".into())
                })?;
                call_stdio_rpc(cmd, &server_row.summary.args, "tools/call", call_params).await
            }
        };

        let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        match rpc_res {
            Ok(val) => {
                let is_error = val.get("isError").and_then(Value::as_bool).unwrap_or(false);
                let content = val.get("content").cloned().unwrap_or_else(|| json!([]));
                apply_tool_stats_sample(
                    &mut tool_stats,
                    tool_name,
                    elapsed_ms,
                    is_error.then_some("tool returned isError=true"),
                    Utc::now(),
                );
                let _ = self.persist_tool_stats(id, &tool_stats).await;
                self.record_success(id).await?;
                Ok(McpToolCallResponse {
                    ok: !is_error,
                    is_error,
                    content,
                    circuit_open: false,
                    error: None,
                })
            }
            Err(err) => {
                let err_msg = err.to_string();
                apply_tool_stats_sample(
                    &mut tool_stats,
                    tool_name,
                    elapsed_ms,
                    Some(&err_msg),
                    Utc::now(),
                );
                let _ = self.persist_tool_stats(id, &tool_stats).await;
                let open_until = match self.record_failure(id, &err_msg).await {
                    Ok((_, until)) => until,
                    Err(record_err) => {
                        tracing::warn!(
                            server_id = %id,
                            error = %record_err,
                            "failed persisting MCP circuit breaker failure"
                        );
                        None
                    }
                };
                Ok(McpToolCallResponse {
                    ok: false,
                    is_error: true,
                    content: json!([]),
                    circuit_open: is_circuit_open(open_until, Utc::now()),
                    error: Some(err_msg),
                })
            }
        }
    }

    /// Returns all active (enabled, healthy, non-disabled) tools across servers visible to `space_id`.
    pub async fn list_enabled_tools(
        &self,
        org_id: OrgId,
        space_id: Option<SpaceId>,
    ) -> Result<Vec<(Uuid, String, McpDiscoveredTool)>, AppError> {
        let now = Utc::now();
        let servers = self.list_servers(org_id, space_id).await?;
        let mut out = Vec::new();
        for srv in servers {
            if !srv.enabled || is_circuit_open(srv.circuit_open_until, now) {
                continue;
            }
            for tool in filter_enabled_tools(&srv) {
                out.push((srv.id, srv.name.clone(), tool));
            }
        }
        Ok(out)
    }

    async fn persist_tool_stats(
        &self,
        id: Uuid,
        stats: &BTreeMap<String, McpToolStats>,
    ) -> Result<(), AppError> {
        let val = serde_json::to_value(stats)
            .map_err(|err| AppError::Internal(format!("failed serializing tool_stats: {err}")))?;
        sqlx::query(
            "UPDATE mcp_servers SET tool_stats_json = $1, updated_at = now() WHERE id = $2",
        )
        .bind(val)
        .bind(id)
        .execute(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed persisting tool_stats: {err}")))?;
        Ok(())
    }

    async fn load_server_row(&self, org_id: OrgId, id: Uuid) -> Result<McpServerRow, AppError> {
        let row = sqlx::query(
            r#"
            SELECT id, org_id, space_id, name, transport, endpoint_url, command, args_json,
                   headers_secret_id, enabled, allow_private, consecutive_failures,
                   circuit_open_until, last_error, last_healthy_at, discovered_tools_json,
                   disabled_tools_json, tool_stats_json, created_at, updated_at
            FROM mcp_servers
            WHERE id = $1 AND org_id = $2
            "#,
        )
        .bind(id)
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading MCP server: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("MCP server '{id}' not found")))?;

        row_to_mcp_server(row)
    }

    async fn load_secret_headers(
        &self,
        org_id: OrgId,
        secret_id: Option<SecretId>,
    ) -> Result<HashMap<String, String>, AppError> {
        let Some(sec_id) = secret_id else {
            return Ok(HashMap::new());
        };
        let bytes = self.secrets.get_secret_plaintext(org_id, sec_id).await?;
        let parsed: HashMap<String, String> = serde_json::from_slice(&bytes).map_err(|err| {
            AppError::Internal(format!("failed decoding stored MCP headers: {err}"))
        })?;
        Ok(parsed)
    }
}

/// Validated transport fields for an outbound MCP server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedTransportConfig {
    pub endpoint_url: Option<String>,
    pub command: Option<String>,
    pub args: Vec<String>,
}

/// Validates HTTP/Stdio transport parameters and enforces SSRF checks on HTTP endpoints
/// as well as default-deny Stdio MCP gating (`FDBASE_ALLOW_STDIO_MCP`).
pub fn validate_transport_config(
    transport: McpTransport,
    endpoint_url: Option<&str>,
    command: Option<&str>,
    args: &[String],
    allow_private: bool,
) -> Result<ValidatedTransportConfig, AppError> {
    validate_transport_config_with_stdio_policy(
        transport,
        endpoint_url,
        command,
        args,
        allow_private,
        is_stdio_mcp_allowed(),
    )
}

/// Pure transport validator with explicit `allow_stdio` flag for deterministic unit testing.
pub fn validate_transport_config_with_stdio_policy(
    transport: McpTransport,
    endpoint_url: Option<&str>,
    command: Option<&str>,
    args: &[String],
    allow_private: bool,
    allow_stdio: bool,
) -> Result<ValidatedTransportConfig, AppError> {
    match transport {
        McpTransport::Http => {
            let raw_url = endpoint_url
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest("HTTP MCP server requires a non-empty endpoint_url".into())
                })?;
            let validated = netsec::validate_outbound_url_with_dns(raw_url, allow_private)?;
            Ok(ValidatedTransportConfig {
                endpoint_url: Some(validated.to_string()),
                command: None,
                args: Vec::new(),
            })
        }
        McpTransport::Stdio => {
            if !allow_stdio {
                return Err(AppError::Forbidden(format!(
                    "Stdio MCP transport is disabled by default for security; set {FDBASE_ALLOW_STDIO_MCP_ENV}=true to enable"
                )));
            }
            let raw_cmd = command
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest("Stdio MCP server requires a non-empty command".into())
                })?;
            if raw_cmd.contains('\0') || raw_cmd.contains('\n') || raw_cmd.contains('\r') {
                return Err(AppError::BadRequest(
                    "Stdio MCP command must not contain NUL or newline characters".into(),
                ));
            }
            for arg in args {
                if arg.contains('\0') {
                    return Err(AppError::BadRequest(
                        "Stdio MCP argument must not contain NUL characters".into(),
                    ));
                }
            }
            Ok(ValidatedTransportConfig {
                endpoint_url: None,
                command: Some(raw_cmd.to_string()),
                args: args.to_vec(),
            })
        }
    }
}

/// Sends a JSON-RPC 2.0 request over MCP Streamable HTTP (supporting both `application/json`
/// and `text/event-stream` responses) with fail-closed SSRF validation.
async fn call_http_rpc(
    endpoint_url: &str,
    allow_private: bool,
    secret_headers: &HashMap<String, String>,
    method: &str,
    params: Value,
) -> Result<Value, AppError> {
    let (validated, _) =
        netsec::resolve_and_validate_outbound_url(endpoint_url, allow_private).await?;
    let client =
        netsec::build_safe_http_client(allow_private, Duration::from_secs(MCP_RPC_TIMEOUT_SECS))?;

    let mut headers = HeaderMap::new();
    headers.insert(
        ACCEPT,
        HeaderValue::from_static("application/json, text/event-stream"),
    );
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    for (k, v) in secret_headers {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.insert(name, value);
        }
    }

    let payload = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": method,
        "params": params,
    });

    let response = client
        .post(validated)
        .headers(headers)
        .json(&payload)
        .send()
        .await
        .map_err(|err| AppError::Internal(format!("MCP HTTP transport error: {err}")))?;

    let status = response.status();
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();

    let body_text = read_http_response_bounded(response, MAX_MCP_HTTP_RESPONSE_BYTES).await?;

    if !status.is_success() {
        return Err(AppError::Internal(format!(
            "MCP HTTP server returned status {}: {}",
            status.as_u16(),
            body_text.chars().take(240).collect::<String>()
        )));
    }

    let rpc_value = if content_type.contains("text/event-stream") {
        parse_sse_jsonrpc_response(&body_text)?
    } else {
        serde_json::from_str::<Value>(&body_text)
            .map_err(|err| AppError::Internal(format!("invalid MCP JSON-RPC response: {err}")))?
    };

    extract_jsonrpc_result(rpc_value)
}

async fn read_http_response_bounded(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<String, AppError> {
    let too_large = || AppError::Internal(format!("MCP HTTP response exceeds {max_bytes} bytes"));
    if response
        .content_length()
        .is_some_and(|len| len > max_bytes as u64)
    {
        return Err(too_large());
    }
    let mut buf = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| AppError::Internal(format!("failed reading MCP HTTP response: {e}")))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(too_large());
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf)
        .map_err(|e| AppError::Internal(format!("MCP HTTP response invalid UTF-8: {e}")))
}

fn row_to_mcp_server(row: sqlx::postgres::PgRow) -> Result<McpServerRow, AppError> {
    let id: Uuid = row.try_get("id").map_err(map_col_err("id"))?;
    let org_id = OrgId::from_uuid(
        row.try_get::<Uuid, _>("org_id")
            .map_err(map_col_err("org_id"))?,
    );
    let space_id: Option<SpaceId> = row
        .try_get::<Option<Uuid>, _>("space_id")
        .map_err(map_col_err("space_id"))?
        .map(SpaceId::from_uuid);
    let name: String = row.try_get("name").map_err(map_col_err("name"))?;
    let transport_raw: String = row.try_get("transport").map_err(map_col_err("transport"))?;
    let transport = McpTransport::parse(&transport_raw)?;
    let endpoint_url: Option<String> = row
        .try_get("endpoint_url")
        .map_err(map_col_err("endpoint_url"))?;
    let command: Option<String> = row.try_get("command").map_err(map_col_err("command"))?;
    let args_val: Value = row.try_get("args_json").map_err(map_col_err("args_json"))?;
    let args: Vec<String> = serde_json::from_value(args_val).unwrap_or_default();
    let headers_secret_id: Option<SecretId> = row
        .try_get::<Option<Uuid>, _>("headers_secret_id")
        .map_err(map_col_err("headers_secret_id"))?
        .map(SecretId::from_uuid);
    let enabled: bool = row.try_get("enabled").map_err(map_col_err("enabled"))?;
    let allow_private: bool = row
        .try_get("allow_private")
        .map_err(map_col_err("allow_private"))?;
    let consecutive_failures: i32 = row
        .try_get("consecutive_failures")
        .map_err(map_col_err("consecutive_failures"))?;
    let circuit_open_until: Option<DateTime<Utc>> = row
        .try_get("circuit_open_until")
        .map_err(map_col_err("circuit_open_until"))?;
    let last_error: Option<String> = row
        .try_get("last_error")
        .map_err(map_col_err("last_error"))?;
    let last_healthy_at: Option<DateTime<Utc>> = row
        .try_get("last_healthy_at")
        .map_err(map_col_err("last_healthy_at"))?;
    let tools_val: Value = row
        .try_get("discovered_tools_json")
        .map_err(map_col_err("discovered_tools_json"))?;
    let discovered_tools: Vec<McpDiscoveredTool> =
        serde_json::from_value(tools_val).unwrap_or_default();
    let disabled_val: Value = row
        .try_get("disabled_tools_json")
        .map_err(map_col_err("disabled_tools_json"))?;
    let disabled_tools: Vec<String> = serde_json::from_value(disabled_val).unwrap_or_default();
    let stats_val: Value = row
        .try_get("tool_stats_json")
        .map_err(map_col_err("tool_stats_json"))?;
    let tool_stats: BTreeMap<String, McpToolStats> =
        serde_json::from_value(stats_val).unwrap_or_default();
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;
    let updated_at: DateTime<Utc> = row
        .try_get("updated_at")
        .map_err(map_col_err("updated_at"))?;

    Ok(McpServerRow {
        summary: McpServerSummary {
            id,
            org_id,
            space_id,
            name,
            transport,
            endpoint_url,
            command,
            args,
            has_headers_secret: headers_secret_id.is_some(),
            enabled,
            allow_private,
            consecutive_failures,
            circuit_open_until,
            last_error,
            last_healthy_at,
            discovered_tools,
            disabled_tools,
            tool_stats,
            created_at,
            updated_at,
        },
        headers_secret_id,
    })
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading mcp_servers.{col}: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_url(scheme: &str, authority: &str, path: &str) -> String {
        format!("{scheme}://{authority}{path}")
    }

    #[test]
    fn circuit_breaker_opens_on_third_failure_for_one_hour_and_resets() {
        let now = Utc::now();

        let (f1, u1) = evaluate_failure_transition(0, now);
        assert_eq!(f1, 1);
        assert!(u1.is_none());
        assert!(!is_circuit_open(u1, now));

        let (f2, u2) = evaluate_failure_transition(f1, now);
        assert_eq!(f2, 2);
        assert!(u2.is_none());
        assert!(!is_circuit_open(u2, now));

        let (f3, u3) = evaluate_failure_transition(f2, now);
        assert_eq!(f3, 3);
        let until = u3.unwrap_or(now);
        assert_eq!((until - now).num_seconds(), MCP_CIRCUIT_OPEN_DURATION_SECS);
        assert!(is_circuit_open(u3, now));
        assert!(is_circuit_open(u3, now + chrono::Duration::seconds(3599)));
        assert!(!is_circuit_open(u3, now + chrono::Duration::seconds(3600)));

        // Reset clears circuit
        assert!(!is_circuit_open(None, now));
    }

    #[test]
    fn http_transport_blocks_ssrf_and_imds_targets() {
        let loopback = test_url("http", "127.0.0.1:8080", "/mcp");
        let imds = test_url("http", "169.254.169.254", "/latest/meta-data/");
        let nat64_imds = test_url("http", "[64:ff9b::a9fe:a9fe]", "/mcp");

        assert!(matches!(
            validate_transport_config(McpTransport::Http, Some(&loopback), None, &[], false),
            Err(AppError::Forbidden(_))
        ));
        assert!(matches!(
            validate_transport_config(McpTransport::Http, Some(&imds), None, &[], true),
            Err(AppError::Forbidden(_))
        ));
        assert!(matches!(
            validate_transport_config(McpTransport::Http, Some(&nat64_imds), None, &[], true),
            Err(AppError::Forbidden(_))
        ));
        assert!(
            validate_transport_config(McpTransport::Http, Some(&loopback), None, &[], true).is_ok()
        );
    }

    #[test]
    fn parses_streamable_http_sse_jsonrpc_frame() -> Result<(), Box<dyn std::error::Error>> {
        let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"tools\":[{\"name\":\"kb.search\",\"description\":\"Search KB\",\"inputSchema\":{\"type\":\"object\"},\"annotations\":{\"readOnlyHint\":true}}]}}\n\n";
        let frame = parse_sse_jsonrpc_response(sse)?;
        let res = extract_jsonrpc_result(frame)?;
        let tools = parse_discovered_tools(&res);
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "kb.search");
        assert!(tools[0].read_only);
        Ok(())
    }

    #[test]
    fn stdio_transport_is_denied_by_default_and_allowed_when_enabled() {
        let denied = validate_transport_config_with_stdio_policy(
            McpTransport::Stdio,
            None,
            Some("/usr/bin/env"),
            &[],
            false,
            false,
        );
        assert!(matches!(denied, Err(AppError::Forbidden(_))));

        let allowed = validate_transport_config_with_stdio_policy(
            McpTransport::Stdio,
            None,
            Some("/usr/bin/env"),
            &[],
            false,
            true,
        );
        assert!(allowed.is_ok());
    }

    #[test]
    fn disabled_tools_prune_llm_schema_and_stats_accumulate() {
        let now = Utc::now();
        let summary = McpServerSummary {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            space_id: None,
            name: "Tools".to_string(),
            transport: McpTransport::Http,
            endpoint_url: Some("https://mcp.example.com".to_string()),
            command: None,
            args: Vec::new(),
            has_headers_secret: false,
            enabled: true,
            allow_private: false,
            consecutive_failures: 0,
            circuit_open_until: None,
            last_error: None,
            last_healthy_at: None,
            discovered_tools: vec![
                McpDiscoveredTool {
                    name: "read_file".to_string(),
                    description: "Read".to_string(),
                    input_schema: json!({"type": "object"}),
                    read_only: true,
                },
                McpDiscoveredTool {
                    name: "delete_file".to_string(),
                    description: "Delete".to_string(),
                    input_schema: json!({"type": "object"}),
                    read_only: false,
                },
            ],
            disabled_tools: vec!["delete_file".to_string()],
            tool_stats: BTreeMap::new(),
            created_at: now,
            updated_at: now,
        };

        assert!(is_tool_disabled(&summary, "delete_file"));
        assert!(!is_tool_disabled(&summary, "read_file"));
        let enabled = filter_enabled_tools(&summary);
        assert_eq!(enabled.len(), 1);
        assert_eq!(enabled[0].name, "read_file");

        let mut stats = BTreeMap::new();
        apply_tool_stats_sample(&mut stats, "read_file", 100, None, now);
        apply_tool_stats_sample(&mut stats, "read_file", 200, Some("timeout"), now);
        let entry = stats.get("read_file").unwrap_or_else(|| unreachable!());
        assert_eq!(entry.call_count, 2);
        assert_eq!(entry.error_count, 1);
        assert_eq!(entry.avg_latency_ms, 150);
        assert_eq!(entry.last_latency_ms, 200);
        assert_eq!(entry.last_error.as_deref(), Some("timeout"));
    }
}

#[cfg(test)]
#[path = "mcp_test.rs"]
mod security_tests;
