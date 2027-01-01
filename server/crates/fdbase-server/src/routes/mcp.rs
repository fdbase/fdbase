//! Bidirectional MCP routes: outbound MCP server management + Reverse Inbound MCP JSON-RPC 2.0
//! server (`POST /api/v1/mcp`).

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use fdbase_ext::{MCP_PROTOCOL_VERSION, ToolAccessLevel, ToolScopeCeiling};
use fdbase_proto::dto::approvals::CreateApprovalRequest;
use fdbase_proto::dto::mcp::{
    CreateMcpServerRequest, InvokeMcpToolRequest, McpImportPreviewRequest,
    McpImportPreviewResponse, McpJsonRpcError, McpJsonRpcRequest, McpJsonRpcResponse,
    McpServerSummary, McpSyncResponse, McpToolCallResponse, McpTransport, UpdateMcpServerRequest,
};
use fdbase_proto::dto::plugins::plugin_id_for_module;
use fdbase_proto::{
    AppError, ApprovalRiskLevel, ErrorBody, Principal, Role, SpaceId, SpaceRole, ToolRiskLevel,
};
use serde::Deserialize;
use serde_json::{Value, json};
use utoipa::IntoParams;
use uuid::Uuid;

use crate::auth::{AuthPrincipal, AuthToken};
use crate::error::ApiResult;
use crate::state::{AppState, RuntimeServices};

/// Query parameters for `GET /api/v1/mcp/servers` and `POST /api/v1/mcp`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct McpSpaceQuery {
    /// Optional space ID scope.
    pub space_id: Option<SpaceId>,
}

/// Lists configured outbound MCP servers visible to the caller (never exposes secret headers).
#[utoipa::path(
    get,
    path = "/api/v1/mcp/servers",
    tag = "MCP",
    security(("bearer_auth" = [])),
    params(McpSpaceQuery),
    responses(
        (status = 200, description = "Configured MCP servers", body = [McpServerSummary]),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn list_mcp_servers(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<McpSpaceQuery>,
) -> ApiResult<Json<Vec<McpServerSummary>>> {
    let services = state.require_services()?;
    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
        let servers = services
            .mcp
            .list_servers(principal.org_id, Some(space_id))
            .await?;
        return Ok(Json(servers));
    }

    let mut servers = services.mcp.list_servers(principal.org_id, None).await?;
    if !matches!(principal.role, Role::Owner | Role::Admin) {
        let allowed = services
            .core
            .spaces
            .list_accessible_space_ids(&principal)
            .await?;
        servers.retain(|srv| srv.space_id.is_none_or(|sid| allowed.contains(&sid)));
    }
    Ok(Json(servers))
}

/// Registers a new outbound MCP server (org-wide requires Owner/Admin; space-scoped requires Space Admin).
#[utoipa::path(
    post,
    path = "/api/v1/mcp/servers",
    tag = "MCP",
    security(("bearer_auth" = [])),
    request_body = CreateMcpServerRequest,
    responses(
        (status = 201, description = "MCP server created", body = McpServerSummary),
        (status = 400, description = "Invalid configuration", body = ErrorBody),
        (status = 403, description = "Forbidden or SSRF blocked", body = ErrorBody)
    )
)]
pub async fn create_mcp_server(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<CreateMcpServerRequest>,
) -> ApiResult<(StatusCode, Json<McpServerSummary>)> {
    let services = state.require_services()?;
    require_mcp_admin(services, &principal, req.space_id).await?;
    require_stdio_owner(&principal, req.transport)?;

    let created = services
        .mcp
        .create_server(principal.org_id, principal.user_id, req)
        .await?;

    let target_id = created.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            created.space_id,
            Some(principal.user_id),
            "mcp.server_created",
            "mcp_server",
            Some(&target_id),
            json!({
                "name": created.name,
                "transport": created.transport.as_str(),
                "has_headers_secret": created.has_headers_secret
            }),
            None,
        )
        .await?;

    Ok((StatusCode::CREATED, Json(created)))
}

/// Updates an existing outbound MCP server or resets its circuit breaker.
#[utoipa::path(
    patch,
    path = "/api/v1/mcp/servers/{id}",
    tag = "MCP",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "MCP server ID")),
    request_body = UpdateMcpServerRequest,
    responses(
        (status = 200, description = "MCP server updated", body = McpServerSummary),
        (status = 400, description = "Invalid configuration", body = ErrorBody),
        (status = 403, description = "Forbidden or SSRF blocked", body = ErrorBody),
        (status = 404, description = "MCP server not found", body = ErrorBody)
    )
)]
pub async fn update_mcp_server(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateMcpServerRequest>,
) -> ApiResult<Json<McpServerSummary>> {
    let services = state.require_services()?;
    let existing = services.mcp.get_server(principal.org_id, id).await?;
    require_mcp_admin(services, &principal, existing.space_id).await?;
    require_stdio_owner(&principal, existing.transport)?;

    let reset_circuit = req.reset_circuit.unwrap_or(false);
    let updated = services
        .mcp
        .update_server(principal.org_id, id, req)
        .await?;

    let target_id = updated.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            updated.space_id,
            Some(principal.user_id),
            "mcp.server_updated",
            "mcp_server",
            Some(&target_id),
            json!({
                "name": updated.name,
                "enabled": updated.enabled,
                "reset_circuit": reset_circuit
            }),
            None,
        )
        .await?;

    Ok(Json(updated))
}

/// Deletes an outbound MCP server and its linked secret headers.
#[utoipa::path(
    delete,
    path = "/api/v1/mcp/servers/{id}",
    tag = "MCP",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "MCP server ID")),
    responses(
        (status = 204, description = "MCP server deleted"),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "MCP server not found", body = ErrorBody)
    )
)]
pub async fn delete_mcp_server(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
) -> ApiResult<StatusCode> {
    let services = state.require_services()?;
    let existing = services.mcp.get_server(principal.org_id, id).await?;
    require_mcp_admin(services, &principal, existing.space_id).await?;

    services.mcp.delete_server(principal.org_id, id).await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            existing.space_id,
            Some(principal.user_id),
            "mcp.server_deleted",
            "mcp_server",
            Some(&target_id),
            json!({ "name": existing.name }),
            None,
        )
        .await?;

    Ok(StatusCode::NO_CONTENT)
}

/// Synchronizes discovered tools from an outbound MCP server.
#[utoipa::path(
    post,
    path = "/api/v1/mcp/servers/{id}/sync",
    tag = "MCP",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "MCP server ID")),
    responses(
        (status = 200, description = "MCP tools synchronized", body = McpSyncResponse),
        (status = 400, description = "MCP server disabled", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "MCP server not found", body = ErrorBody),
        (status = 429, description = "Circuit breaker open", body = ErrorBody)
    )
)]
pub async fn sync_mcp_server(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<McpSyncResponse>> {
    let services = state.require_services()?;
    let existing = services.mcp.get_server(principal.org_id, id).await?;
    require_stdio_owner(&principal, existing.transport)?;
    match existing.space_id {
        Some(space_id) => {
            services
                .core
                .spaces
                .require_space_access(&principal, space_id, SpaceRole::Editor)
                .await?;
        }
        None => {
            if !matches!(principal.role, Role::Owner | Role::Admin) {
                return Err(AppError::Forbidden(
                    "organization owner or admin role is required to sync org-wide MCP servers"
                        .into(),
                )
                .into());
            }
        }
    }

    let synced = services.mcp.sync_server(principal.org_id, id).await?;
    Ok(Json(synced))
}

/// Invokes a discovered tool on an outbound MCP server (with 3-failure 1h circuit breaker).
#[utoipa::path(
    post,
    path = "/api/v1/mcp/servers/{id}/invoke",
    tag = "MCP",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "MCP server ID")),
    request_body = InvokeMcpToolRequest,
    responses(
        (status = 200, description = "MCP tool invocation result", body = McpToolCallResponse),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "MCP server not found", body = ErrorBody)
    )
)]
pub async fn invoke_mcp_tool(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
    Json(req): Json<InvokeMcpToolRequest>,
) -> ApiResult<Json<McpToolCallResponse>> {
    let services = state.require_services()?;
    let existing = services.mcp.get_server(principal.org_id, id).await?;
    require_stdio_owner(&principal, existing.transport)?;
    let effective_space = existing.space_id.or(req.space_id);
    if let Some(space_id) = existing.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    } else if let Some(space_id) = req.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }

    let tool_name = req.tool_name.clone();
    let resp = services.mcp.invoke_tool(principal.org_id, id, req).await?;

    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            effective_space,
            Some(principal.user_id),
            "mcp.tool_invoked",
            "mcp_server",
            Some(&target_id),
            json!({
                "tool_name": tool_name,
                "ok": resp.ok,
                "circuit_open": resp.circuit_open
            }),
            None,
        )
        .await?;

    Ok(Json(resp))
}

/// Manually resets an outbound MCP server's circuit breaker and failure counters.
#[utoipa::path(
    post,
    path = "/api/v1/mcp/servers/{id}/reset-circuit",
    tag = "MCP",
    security(("bearer_auth" = [])),
    params(("id" = Uuid, Path, description = "MCP server ID")),
    responses(
        (status = 200, description = "MCP server circuit breaker reset", body = McpServerSummary),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "MCP server not found", body = ErrorBody)
    )
)]
pub async fn reset_mcp_server_circuit(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Path(id): Path<Uuid>,
) -> ApiResult<Json<McpServerSummary>> {
    let services = state.require_services()?;
    let existing = services.mcp.get_server(principal.org_id, id).await?;
    require_mcp_admin(services, &principal, existing.space_id).await?;

    let updated = services.mcp.reset_circuit(principal.org_id, id).await?;
    let target_id = id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            updated.space_id,
            Some(principal.user_id),
            "mcp.circuit_reset",
            "mcp_server",
            Some(&target_id),
            json!({ "name": updated.name }),
            None,
        )
        .await?;
    Ok(Json(updated))
}

/// Dry-run preview for batch importing MCP servers with 3-state conflict resolution
/// (`skip` default / `merge` / `overwrite`).
#[utoipa::path(
    post,
    path = "/api/v1/mcp/servers/import/preview",
    tag = "MCP",
    security(("bearer_auth" = [])),
    request_body = McpImportPreviewRequest,
    responses(
        (status = 200, description = "Dry-run MCP import conflict plan", body = McpImportPreviewResponse),
        (status = 400, description = "Invalid import payload", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn preview_import_mcp_servers(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<McpImportPreviewRequest>,
) -> ApiResult<Json<McpImportPreviewResponse>> {
    let services = state.require_services()?;
    require_mcp_admin(services, &principal, req.space_id).await?;
    let preview = services.mcp.preview_import(principal.org_id, &req).await?;
    Ok(Json(preview))
}

/// Batch imports MCP servers using the selected 3-state conflict strategy (`skip` / `merge` / `overwrite`),
/// or returns a non-mutating dry-run plan when `dry_run: true`.
#[utoipa::path(
    post,
    path = "/api/v1/mcp/servers/import",
    tag = "MCP",
    security(("bearer_auth" = [])),
    request_body = McpImportPreviewRequest,
    responses(
        (status = 200, description = "MCP import execution or dry-run result", body = McpImportPreviewResponse),
        (status = 400, description = "Invalid import payload", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody)
    )
)]
pub async fn import_mcp_servers(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Json(req): Json<McpImportPreviewRequest>,
) -> ApiResult<Json<McpImportPreviewResponse>> {
    let services = state.require_services()?;
    require_mcp_admin(services, &principal, req.space_id).await?;
    let entries = fdbase_ext::parse_import_entries(&req)?;
    for entry in &entries {
        require_stdio_owner(&principal, entry.transport)?;
    }
    let space_id = req.space_id;
    let res = services
        .mcp
        .apply_import(principal.org_id, principal.user_id, req)
        .await?;
    if !res.dry_run {
        let _ = services
            .core
            .audit
            .record(
                principal.org_id,
                space_id,
                Some(principal.user_id),
                "mcp.servers_imported",
                "mcp_server",
                None,
                json!({
                    "creates": res.creates,
                    "merges": res.merges,
                    "overwrites": res.overwrites,
                    "skips": res.skips,
                }),
                None,
            )
            .await?;
    }
    Ok(Json(res))
}

/// Reverse Inbound MCP Server endpoint exposing FDBase tools over JSON-RPC 2.0
/// (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) with strict
/// token-scope, space-RBAC, Core Plugin toggle, and HITL write-approval enforcement.
#[utoipa::path(
    post,
    path = "/api/v1/mcp",
    tag = "MCP",
    security(("bearer_auth" = [])),
    params(McpSpaceQuery),
    request_body = McpJsonRpcRequest,
    responses(
        (status = 200, description = "JSON-RPC 2.0 response", body = McpJsonRpcResponse),
        (status = 401, description = "Unauthorized", body = ErrorBody)
    )
)]
pub async fn handle_inbound_mcp(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    AuthToken(raw_token): AuthToken,
    Query(query): Query<McpSpaceQuery>,
    Json(req): Json<McpJsonRpcRequest>,
) -> ApiResult<Json<McpJsonRpcResponse>> {
    let services = state.require_services()?;
    let id = req.id.clone();

    if req.jsonrpc != "2.0" {
        return Ok(Json(jsonrpc_err(
            id,
            -32600,
            "Invalid Request: jsonrpc must be '2.0'",
            None,
        )));
    }

    match req.method.as_str() {
        "initialize" => Ok(Json(jsonrpc_ok(
            id,
            json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": { "tools": {} },
                "serverInfo": {
                    "name": "fdbase",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
        ))),
        "notifications/initialized" | "ping" => Ok(Json(jsonrpc_ok(id, json!({})))),
        "tools/list" => {
            if let Some(space_id) = query.space_id
                && let Err(err) = services
                    .core
                    .spaces
                    .require_space_access(&principal, space_id, SpaceRole::Viewer)
                    .await
            {
                return Ok(Json(jsonrpc_err(id, -32003, &err.to_string(), None)));
            }

            let enabled_modules = services
                .core
                .plugins
                .enabled_module_ids(principal.org_id, query.space_id)
                .await?;
            let tools: Vec<Value> = services
                .tools
                .list_descriptors_filtered(|module_id| {
                    plugin_id_for_module(module_id).is_none() || enabled_modules.contains(module_id)
                })
                .into_iter()
                .map(|desc| {
                    json!({
                        "name": desc.name,
                        "description": desc.description,
                        "inputSchema": desc.parameters_schema,
                        "annotations": {
                            "readOnlyHint": desc.risk_level == ToolRiskLevel::ReadOnly
                        }
                    })
                })
                .collect();
            Ok(Json(jsonrpc_ok(id, json!({ "tools": tools }))))
        }
        "tools/call" => {
            let params = req.params.unwrap_or_else(|| json!({}));
            let Some(tool_name) = params
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                return Ok(Json(jsonrpc_err(
                    id,
                    -32602,
                    "Invalid params: 'name' is required",
                    None,
                )));
            };

            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            let requested_space = params
                .get("space_id")
                .and_then(Value::as_str)
                .and_then(|s| s.parse::<SpaceId>().ok())
                .or(query.space_id);

            let space_id = match requested_space {
                Some(sid) => sid,
                None => {
                    let spaces = services.core.spaces.list_spaces(&principal).await?;
                    match spaces
                        .iter()
                        .find(|s| s.is_default)
                        .or_else(|| spaces.first())
                    {
                        Some(s) => s.id,
                        None => {
                            return Ok(Json(jsonrpc_err(
                                id,
                                -32004,
                                "No accessible space found for caller",
                                None,
                            )));
                        }
                    }
                }
            };

            let space_role = match services
                .core
                .spaces
                .effective_space_role(&principal, space_id)
                .await
            {
                Ok(role) => role,
                Err(err) => {
                    return Ok(Json(jsonrpc_err(id, -32003, &err.to_string(), None)));
                }
            };

            let Some(handler) = services.tools.get(tool_name) else {
                return Ok(Json(jsonrpc_err(
                    id,
                    -32602,
                    &format!("Unknown tool '{tool_name}'"),
                    None,
                )));
            };
            let descriptor = handler.descriptor();

            let plugin_enabled = match plugin_id_for_module(&descriptor.module_id) {
                Some(plugin_id) => {
                    services
                        .core
                        .plugins
                        .is_plugin_enabled(principal.org_id, Some(space_id), plugin_id)
                        .await?
                }
                None => true,
            };

            let ceiling = ToolScopeCeiling::new(
                plugin_enabled,
                ToolAccessLevel::from_space_role(space_role),
                ToolAccessLevel::Allow,
            );

            match descriptor.risk_level {
                ToolRiskLevel::ReadOnly => {
                    match services
                        .tools
                        .execute_with_ceiling(
                            tool_name, &principal, space_id, arguments, ceiling, false,
                        )
                        .await
                    {
                        Ok(output) => {
                            let text = serde_json::to_string(&output)
                                .unwrap_or_else(|_| output.summary.clone());
                            Ok(Json(jsonrpc_ok(
                                id,
                                json!({
                                    "content": [{ "type": "text", "text": text }],
                                    "isError": !output.ok,
                                    "structuredContent": output
                                }),
                            )))
                        }
                        Err(err) => Ok(Json(jsonrpc_err(
                            id,
                            map_app_error_to_rpc_code(&err),
                            &err.to_string(),
                            None,
                        ))),
                    }
                }
                ToolRiskLevel::WriteRequiresApproval => {
                    if !plugin_enabled {
                        return Ok(Json(jsonrpc_err(
                            id,
                            -32004,
                            &format!(
                                "plugin_disabled: module '{}' is disabled for this space",
                                descriptor.module_id
                            ),
                            None,
                        )));
                    }

                    if services
                        .core
                        .auth
                        .authenticate_token_for_method(&raw_token, true)
                        .await
                        .is_err()
                    {
                        return Ok(Json(jsonrpc_err(
                            id,
                            -32003,
                            "API token lacks 'write' scope",
                            None,
                        )));
                    }

                    if matches!(space_role, SpaceRole::Viewer) {
                        return Ok(Json(jsonrpc_err(
                            id,
                            -32003,
                            "Forbidden: space role 'editor' or 'admin' is required for write tools",
                            None,
                        )));
                    }

                    let approval = services
                        .core
                        .approvals
                        .create_approval(
                            &principal,
                            CreateApprovalRequest {
                                space_id,
                                conversation_id: None,
                                action_kind: format!("tool.{tool_name}"),
                                title: format!("MCP tool call: {tool_name}"),
                                summary: format!(
                                    "Inbound MCP client requested write tool '{tool_name}'"
                                ),
                                payload_json: Some(json!({
                                    "tool_name": tool_name,
                                    "arguments": arguments,
                                    "source": "inbound_mcp"
                                })),
                                risk_level: Some(ApprovalRiskLevel::Medium),
                                expires_at: None,
                            },
                        )
                        .await?;

                    Ok(Json(jsonrpc_ok(
                        id,
                        json!({
                            "content": [{
                                "type": "text",
                                "text": format!("Approval required (id={})", approval.id)
                            }],
                            "isError": false,
                            "approval_required": true,
                            "approval_id": approval.id
                        }),
                    )))
                }
            }
        }
        other => Ok(Json(jsonrpc_err(
            id,
            -32601,
            &format!("Method not found: '{other}'"),
            None,
        ))),
    }
}

async fn require_mcp_admin(
    services: &RuntimeServices,
    principal: &Principal,
    space_id: Option<SpaceId>,
) -> Result<(), AppError> {
    match space_id {
        Some(sid) => {
            services
                .core
                .spaces
                .require_space_access(principal, sid, SpaceRole::Admin)
                .await
        }
        None => {
            if matches!(principal.role, Role::Owner | Role::Admin) {
                Ok(())
            } else {
                Err(AppError::Forbidden(
                    "organization owner or admin role is required for org-wide MCP servers".into(),
                ))
            }
        }
    }
}

fn jsonrpc_ok(id: Option<Value>, result: Value) -> McpJsonRpcResponse {
    McpJsonRpcResponse {
        jsonrpc: "2.0".to_string(),
        id,
        result: Some(result),
        error: None,
    }
}

fn jsonrpc_err(
    id: Option<Value>,
    code: i32,
    message: &str,
    data: Option<Value>,
) -> McpJsonRpcResponse {
    McpJsonRpcResponse {
        jsonrpc: "2.0".to_string(),
        id,
        result: None,
        error: Some(McpJsonRpcError {
            code,
            message: message.to_string(),
            data,
        }),
    }
}

fn require_stdio_owner(principal: &Principal, transport: McpTransport) -> Result<(), AppError> {
    if transport == McpTransport::Stdio && principal.role != Role::Owner {
        return Err(AppError::Forbidden(
            "organization owner role is required for Stdio MCP servers".into(),
        ));
    }
    Ok(())
}

const fn map_app_error_to_rpc_code(err: &AppError) -> i32 {
    match err {
        AppError::BadRequest(_) => -32602,
        AppError::Unauthorized(_) => -32001,
        AppError::Forbidden(_) => -32003,
        AppError::NotFound(_) => -32004,
        AppError::Conflict(_) => -32009,
        AppError::RateLimited(_) => -32029,
        AppError::Config(_) | AppError::Internal(_) => -32603,
    }
}

#[cfg(test)]
mod tests {
    use fdbase_proto::{OrgId, SessionId, UserId};

    use super::*;

    fn test_principal(role: Role) -> Principal {
        Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role,
            email: "user@fdbase.local".to_string(),
            display_name: "Test User".to_string(),
            session_id: SessionId::new(),
        }
    }

    #[test]
    fn stdio_mcp_requires_org_owner_role() {
        let owner = test_principal(Role::Owner);
        let admin = test_principal(Role::Admin);
        let member = test_principal(Role::Member);

        assert!(require_stdio_owner(&owner, McpTransport::Stdio).is_ok());
        assert!(matches!(
            require_stdio_owner(&admin, McpTransport::Stdio),
            Err(AppError::Forbidden(_))
        ));
        assert!(matches!(
            require_stdio_owner(&member, McpTransport::Stdio),
            Err(AppError::Forbidden(_))
        ));

        assert!(require_stdio_owner(&admin, McpTransport::Http).is_ok());
        assert!(require_stdio_owner(&member, McpTransport::Http).is_ok());
    }
}
