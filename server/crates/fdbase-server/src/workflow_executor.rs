//! L1 [`WorkflowStepExecutor`] bridge for `core.workflows` (`fdbase-mod-workflows`).
//!
//! Executes side-effecting workflow steps (`ToolCall`, `WriteAction`, `Notify`, `AiPrompt`,
//! `HttpRequest`, `Delay`) against real kernel services (`ToolRegistry`, `CoreServices`,
//! `KbService`, `ChatService`, SSRF-guarded `reqwest`) while preserving strict Space RBAC,
//! plugin-enabled gating, and L3 module isolation (`no-cross-mod-dep`).

#[path = "workflow_executor_http.rs"]
mod http;

pub use http::{
    DEFAULT_HTTP_MAX_RESPONSE_BYTES, DEFAULT_HTTP_TIMEOUT_SECS, MAX_HTTP_RESPONSE_BYTES,
    MAX_HTTP_TIMEOUT_SECS, MAX_WORKFLOW_DELAY_SECS,
};

use std::str::FromStr;
use std::sync::{Arc, OnceLock};

use fdbase_core::CoreServices;
use fdbase_core::gateway::{GatewayChatMessage, StreamDelta};
use fdbase_core::prompt::{PromptBuilder, PromptNonce, sanitize_untrusted_data};
use fdbase_ext::{ToolAccessLevel, ToolRegistry, ToolScopeCeiling};
use fdbase_mod_chat::ChatService;
use fdbase_mod_kb::KbService;
use fdbase_mod_workflows::{WorkflowStepExecContext, WorkflowStepExecutor, WorkflowStepFuture};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::kb::CreateDocumentRequest;
use fdbase_proto::dto::plugins::{CORE_PLUGIN_CHAT, CORE_PLUGIN_WORKSPACE, plugin_id_for_module};
use fdbase_proto::{
    AppError, ConversationId, FolderId, OrgId, Principal, ProviderId, Role, SessionId, SpaceRole,
    UserId, WorkflowStepKind,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

/// Resolves a real [`Principal`] for system-initiated runs (webhooks, cron schedules, space events)
/// using the workflow author's persisted org role so Space RBAC is strictly preserved without
/// privilege escalation.
pub(crate) async fn resolve_system_principal(
    core: &CoreServices,
    org_id: OrgId,
    user_id: Option<UserId>,
) -> Result<Principal, AppError> {
    if let Some(uid) = user_id {
        let row: Option<(String, String, String)> = sqlx::query_as(
            "SELECT role, email, display_name FROM users WHERE id = $1 AND org_id = $2",
        )
        .bind(uid.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(core.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed loading workflow actor user: {err}")))?;

        if let Some((role_str, email, display_name)) = row {
            let role = Role::from_str(&role_str).unwrap_or(Role::Member);
            return Ok(Principal {
                user_id: uid,
                org_id,
                role,
                email,
                display_name,
                session_id: SessionId::new(),
            });
        }
    }

    let fallback: Option<(uuid::Uuid, String, String, String)> = sqlx::query_as(
        "SELECT id, role, email, display_name FROM users WHERE org_id = $1 AND status = 'active' ORDER BY created_at ASC LIMIT 1",
    )
    .bind(org_id.as_uuid())
    .fetch_optional(core.db.pool())
    .await
    .map_err(|err| AppError::Internal(format!("failed loading fallback org user: {err}")))?;

    if let Some((uid, role_str, email, display_name)) = fallback {
        let role = Role::from_str(&role_str).unwrap_or(Role::Member);
        return Ok(Principal {
            user_id: UserId::from_uuid(uid),
            org_id,
            role,
            email,
            display_name,
            session_id: SessionId::new(),
        });
    }

    Ok(Principal {
        user_id: user_id.unwrap_or_default(),
        org_id,
        role: Role::Member,
        email: String::new(),
        display_name: "workflow-system".to_string(),
        session_id: SessionId::new(),
    })
}

/// L1 workflow step executor wired into `WorkflowService` at server bootstrap.
#[derive(Debug, Clone)]
pub struct ServerWorkflowStepExecutor {
    core: Arc<CoreServices>,
    chat: Arc<ChatService>,
    kb: Arc<KbService>,
    tool_registry: Arc<OnceLock<Arc<ToolRegistry>>>,
}

impl ServerWorkflowStepExecutor {
    #[must_use]
    pub fn new(core: Arc<CoreServices>, chat: Arc<ChatService>, kb: Arc<KbService>) -> Self {
        Self {
            core,
            chat,
            kb,
            tool_registry: Arc::new(OnceLock::new()),
        }
    }

    /// Attaches the shared [`ToolRegistry`] after server bootstrap so `ToolCall` and
    /// `WriteAction` steps can dispatch real space-scoped tools.
    pub fn attach_tool_registry(&self, registry: Arc<ToolRegistry>) {
        let _ = self.tool_registry.set(registry);
    }

    fn require_tool_registry(&self) -> Result<Arc<ToolRegistry>, AppError> {
        self.tool_registry.get().cloned().ok_or_else(|| {
            AppError::Internal("workflow step executor tool registry is not initialized".into())
        })
    }

    async fn resolve_step_principal(
        &self,
        ctx: &WorkflowStepExecContext,
    ) -> Result<Principal, AppError> {
        if let Some(principal) = ctx.principal.clone() {
            return Ok(principal);
        }
        resolve_system_principal(&self.core, ctx.org_id, ctx.approved_by).await
    }

    async fn execute_registered_tool(
        &self,
        ctx: &WorkflowStepExecContext,
        raw_tool_name: &str,
        arguments: Value,
        approved: bool,
    ) -> Result<Value, AppError> {
        let registry = self.require_tool_registry()?;
        let canonical = resolve_tool_name(&registry, raw_tool_name).ok_or_else(|| {
            AppError::NotFound(format!("tool '{raw_tool_name}' not found in tool registry"))
        })?;
        let handler = registry
            .get(canonical)
            .ok_or_else(|| AppError::NotFound(format!("tool '{canonical}' not found")))?;
        let descriptor = handler.descriptor();

        let plugin_enabled = match plugin_id_for_module(&descriptor.module_id) {
            Some(plugin_id) => {
                self.core
                    .plugins
                    .is_plugin_enabled(ctx.org_id, Some(ctx.space_id), plugin_id)
                    .await?
            }
            None => true,
        };
        let principal = self.resolve_step_principal(ctx).await?;
        let space_role = self
            .core
            .spaces
            .effective_space_role(&principal, ctx.space_id)
            .await?;
        let ceiling = ToolScopeCeiling::new(
            plugin_enabled,
            ToolAccessLevel::from_space_role(space_role),
            ToolAccessLevel::Allow,
        );
        ceiling.authorize(&descriptor, approved)?;

        let output = registry
            .execute_with_ceiling(
                canonical,
                &principal,
                ctx.space_id,
                arguments,
                ceiling,
                approved,
            )
            .await?;

        Ok(json!({
            "executed": true,
            "tool": output.tool_name,
            "ok": output.ok,
            "summary": output.summary,
            "result": output.result_json,
        }))
    }

    async fn execute_tool_call(&self, ctx: &WorkflowStepExecContext) -> Result<Value, AppError> {
        let cfg = &ctx.resolved_config;
        let tool_name = cfg
            .get("tool")
            .or_else(|| cfg.get("tool_name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(
                    "tool_call step requires a non-empty 'tool' (or 'tool_name') string".into(),
                )
            })?;
        let arguments = cfg
            .get("arguments")
            .or_else(|| cfg.get("args"))
            .cloned()
            .unwrap_or_else(|| json!({}));

        let approved = ctx.approved_by.is_some();
        self.execute_registered_tool(ctx, tool_name, arguments, approved)
            .await
    }

    async fn execute_write_action(&self, ctx: &WorkflowStepExecContext) -> Result<Value, AppError> {
        let cfg = &ctx.resolved_config;
        let action = cfg
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("write_action");
        let payload = cfg.get("payload").cloned().unwrap_or_else(|| cfg.clone());
        let approved = ctx.approved_by.is_some();

        if let Some(explicit_tool) = action.strip_prefix("tool:") {
            let trimmed = explicit_tool.trim();
            if trimmed.is_empty() {
                return Err(AppError::BadRequest(
                    "write_action 'tool:' prefix requires a tool name".into(),
                ));
            }
            let mut out = self
                .execute_registered_tool(ctx, trimmed, payload, approved)
                .await?;
            if let Some(obj) = out.as_object_mut() {
                obj.insert("action".to_string(), json!(action));
            }
            return Ok(out);
        }

        if matches!(action, "workspace.create_doc" | "kb.create_document") {
            return self
                .execute_workspace_create_doc(ctx, action, &payload)
                .await;
        }

        if let Some(mapped_tool) = map_write_action_to_tool(action) {
            let mut out = self
                .execute_registered_tool(ctx, mapped_tool, payload, approved)
                .await?;
            if let Some(obj) = out.as_object_mut() {
                obj.insert("action".to_string(), json!(action));
            }
            return Ok(out);
        }

        // Custom declarative action (e.g. `ledger.post`): record immutable audit entry.
        let actor_id = ctx
            .approved_by
            .or_else(|| ctx.principal.as_ref().map(|p| p.user_id));
        let target_id = ctx.step_run_id.to_string();
        self.core
            .audit
            .record(
                ctx.org_id,
                Some(ctx.space_id),
                actor_id,
                "workflows.write_action",
                "workflow_step_run",
                Some(&target_id),
                json!({
                    "workflow_id": ctx.workflow_id,
                    "run_id": ctx.run_id,
                    "step_key": ctx.step.step_key,
                    "action": action,
                    "payload": payload,
                }),
                None,
            )
            .await?;

        Ok(json!({
            "executed": true,
            "audited": true,
            "action": action,
            "payload": payload,
        }))
    }

    async fn execute_workspace_create_doc(
        &self,
        ctx: &WorkflowStepExecContext,
        action: &str,
        payload: &Value,
    ) -> Result<Value, AppError> {
        let principal = self.resolve_step_principal(ctx).await?;
        self.core
            .plugins
            .require_plugin_enabled(ctx.org_id, Some(ctx.space_id), CORE_PLUGIN_WORKSPACE)
            .await?;
        self.core
            .spaces
            .require_space_access(&principal, ctx.space_id, SpaceRole::Editor)
            .await?;

        let title = payload
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest(format!("{action} requires a non-empty 'title' string"))
            })?
            .to_string();
        let content_md = payload
            .get("content_md")
            .or_else(|| payload.get("content"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let folder_id = match payload.get("folder_id").and_then(Value::as_str) {
            Some(raw) if !raw.trim().is_empty() => Some(
                FolderId::from_str(raw.trim())
                    .map_err(|err| AppError::BadRequest(format!("invalid folder_id: {err}")))?,
            ),
            _ => None,
        };

        let doc = self
            .kb
            .create_document(
                &principal,
                CreateDocumentRequest {
                    space_id: ctx.space_id,
                    folder_id,
                    title,
                    content_md,
                },
            )
            .await?;

        Ok(json!({
            "executed": true,
            "action": action,
            "document_id": doc.id,
            "title": doc.title,
            "version": doc.version,
        }))
    }

    async fn execute_notify(&self, ctx: &WorkflowStepExecContext) -> Result<Value, AppError> {
        let cfg = &ctx.resolved_config;
        let channel = cfg
            .get("channel")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("in_app")
            .to_string();
        let message = cfg
            .get("message")
            .or_else(|| cfg.get("body"))
            .or_else(|| cfg.get("summary"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&ctx.step.name)
            .to_string();
        let title = cfg
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let summary = match &title {
            Some(t) => format!("{t}: {message}"),
            None => message.clone(),
        };
        let attention_dot = parse_attention_dot(
            cfg.get("attention_dot")
                .or_else(|| cfg.get("level"))
                .and_then(Value::as_str),
        );

        let (sequenced, subscribers) =
            self.core
                .events
                .publish_sequenced(SystemEvent::BotActivity {
                    org_id: ctx.org_id,
                    space_id: ctx.space_id,
                    thread_id: None,
                    bot_id: None,
                    action: "workflow.notify".to_string(),
                    summary,
                    attention_dot,
                });

        let mut chat_conversation_id: Option<ConversationId> = None;
        if (channel.eq_ignore_ascii_case("chat") || cfg.get("conversation_id").is_some())
            && self
                .core
                .plugins
                .is_plugin_enabled(ctx.org_id, Some(ctx.space_id), CORE_PLUGIN_CHAT)
                .await
                .unwrap_or(false)
            && let Some(raw_conv_id) = cfg.get("conversation_id").and_then(Value::as_str)
        {
            let principal = self.resolve_step_principal(ctx).await?;
            let conv_id = ConversationId::from_str(raw_conv_id.trim()).map_err(|err| {
                AppError::BadRequest(format!("invalid notify conversation_id: {err}"))
            })?;
            let conv = self.chat.get_conversation(&principal, conv_id).await?;
            if conv.space_id != ctx.space_id {
                return Err(AppError::Forbidden(format!(
                    "conversation '{conv_id}' does not belong to space '{}'",
                    ctx.space_id
                )));
            }
            self.core.events.publish(SystemEvent::ConversationUpdated {
                conversation: conv,
                attention_dot,
            });
            chat_conversation_id = Some(conv_id);
        }

        let actor_id = ctx
            .approved_by
            .or_else(|| ctx.principal.as_ref().map(|p| p.user_id));
        let target_id = ctx.step_run_id.to_string();
        if let Err(err) = self
            .core
            .audit
            .record(
                ctx.org_id,
                Some(ctx.space_id),
                actor_id,
                "workflows.notify",
                "workflow_step_run",
                Some(&target_id),
                json!({
                    "workflow_id": ctx.workflow_id,
                    "run_id": ctx.run_id,
                    "step_key": ctx.step.step_key,
                    "channel": channel,
                    "event_rev": sequenced.rev,
                    "conversation_id": chat_conversation_id,
                }),
                None,
            )
            .await
        {
            tracing::warn!(
                run_id = %ctx.run_id,
                step_key = %ctx.step.step_key,
                error = format!("{err:#}"),
                "failed recording workflow notify audit event"
            );
        }

        Ok(json!({
            "delivered": true,
            "channel": channel,
            "title": title,
            "message": message,
            "event_rev": sequenced.rev,
            "subscribers": subscribers,
            "conversation_id": chat_conversation_id,
        }))
    }

    async fn execute_ai_prompt(&self, ctx: &WorkflowStepExecContext) -> Result<Value, AppError> {
        let cfg = &ctx.resolved_config;
        let prompt = cfg
            .get("prompt")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::BadRequest("ai_prompt step requires a non-empty 'prompt' string".into())
            })?;
        let custom_system = cfg
            .get("system_prompt")
            .or_else(|| cfg.get("system"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let model_override = cfg
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let reasoning_effort = cfg
            .get("reasoning_effort")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let provider_id = match cfg.get("provider_id").and_then(Value::as_str) {
            Some(raw) if !raw.trim().is_empty() => Some(
                ProviderId::from_str(raw.trim())
                    .map_err(|err| AppError::BadRequest(format!("invalid provider_id: {err}")))?,
            ),
            _ => None,
        };
        let wants_json = cfg
            .get("parse_json")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || cfg
                .get("output_format")
                .and_then(Value::as_str)
                .is_some_and(|fmt| fmt.eq_ignore_ascii_case("json"));

        let principal = self.resolve_step_principal(ctx).await?;
        let nonce = PromptNonce::generate();
        let mut builder = PromptBuilder::with_nonce(nonce.clone());
        let mut sys = String::from(
            "You are executing an automated workflow AI step inside FDBase. Follow the instructions concisely and accurately.",
        );
        if let Some(extra) = custom_system {
            sys.push_str("\n\n");
            sys.push_str(&sanitize_untrusted_data(extra, None));
        }
        if wants_json {
            sys.push_str("\n\nRespond with valid JSON only (no surrounding markdown prose).");
        }
        builder.system_instructions(sys);
        let system_prompt = builder.build();

        let safe_user_prompt = sanitize_untrusted_data(prompt, Some(nonce.as_str()));
        let messages = vec![
            GatewayChatMessage::text("system", system_prompt),
            GatewayChatMessage::text("user", safe_user_prompt),
        ];

        let (event_tx, mut event_rx) = mpsc::channel::<StreamDelta>(64);
        let drain = async move {
            let mut streamed = String::new();
            while let Some(delta) = event_rx.recv().await {
                if let StreamDelta::Text(chunk) = delta {
                    streamed.push_str(&chunk);
                }
            }
            streamed
        };

        let (turn_res, streamed_text) = tokio::join!(
            self.core.gateway.stream_chat_with_events(
                &principal,
                Some(ctx.space_id),
                provider_id,
                model_override,
                reasoning_effort,
                &messages,
                &[],
                ctx.cancel.clone(),
                event_tx,
            ),
            drain,
        );
        let turn = turn_res?;

        let response_text = if !turn.content.trim().is_empty() {
            turn.content
        } else {
            streamed_text
        };

        let parsed_json = if wants_json {
            extract_json_value(&response_text)
        } else {
            None
        };

        let mut out = json!({
            "executed": true,
            "response": response_text,
            "finish_reason": turn.finish_reason,
            "usage": {
                "prompt_tokens": turn.usage.prompt_tokens,
                "completion_tokens": turn.usage.completion_tokens,
                "total_tokens": turn.usage.prompt_tokens + turn.usage.completion_tokens,
                "latency_ms": turn.usage.latency_ms,
            },
        });
        if let Some(parsed) = parsed_json
            && let Some(obj) = out.as_object_mut()
        {
            obj.insert("json".to_string(), parsed);
        }
        Ok(out)
    }
}

impl WorkflowStepExecutor for ServerWorkflowStepExecutor {
    fn execute_step<'a>(&'a self, ctx: WorkflowStepExecContext) -> WorkflowStepFuture<'a> {
        Box::pin(async move {
            match ctx.step.kind {
                WorkflowStepKind::ToolCall => self.execute_tool_call(&ctx).await,
                WorkflowStepKind::WriteAction => self.execute_write_action(&ctx).await,
                WorkflowStepKind::Notify => self.execute_notify(&ctx).await,
                WorkflowStepKind::AiPrompt => self.execute_ai_prompt(&ctx).await,
                WorkflowStepKind::HttpRequest => http::execute_http_request(&ctx).await,
                WorkflowStepKind::Delay => http::execute_delay(&ctx).await,
                WorkflowStepKind::Compute | WorkflowStepKind::Condition => {
                    Err(AppError::Internal(format!(
                        "pure step kind '{}' should not reach ServerWorkflowStepExecutor",
                        ctx.step.kind
                    )))
                }
            }
        })
    }
}

fn resolve_tool_name<'a>(registry: &ToolRegistry, raw: &'a str) -> Option<&'a str> {
    let trimmed = raw.trim();
    if registry.get(trimmed).is_some() {
        return Some(trimmed);
    }
    let alias = match trimmed {
        "tables.list" => "table_list",
        "tables.query" => "table_query",
        "tables.create_record" => "table_create_record",
        "kb.search" => "kb_search",
        "kb.read" => "kb_read",
        "calendar.list_events" => "calendar_list_events",
        "calendar.create_event" => "calendar_create_event",
        "meetings.search" => "meetings_search",
        "meetings.create_action_item" => "meetings_create_action_item",
        "workflows.list" => "workflow_list",
        "workflows.get" => "workflow_get",
        "workflows.run_status" => "workflow_run_status",
        "workflows.trigger" => "workflow_trigger",
        _ => return None,
    };
    registry.get(alias).map(|_| alias)
}

fn map_write_action_to_tool(action: &str) -> Option<&'static str> {
    match action {
        "tables.create_record" | "table_create_record" => Some("table_create_record"),
        "calendar.create_event" | "calendar_create_event" => Some("calendar_create_event"),
        "meetings.create_action_item" | "meetings_create_action_item" => {
            Some("meetings_create_action_item")
        }
        _ => None,
    }
}

fn parse_attention_dot(raw: Option<&str>) -> AttentionDot {
    match raw.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("pending_approval" | "warning") => AttentionDot::PendingApproval,
        Some("failed" | "error" | "critical") => AttentionDot::Failed,
        Some("none" | "silent") => AttentionDot::None,
        _ => AttentionDot::Unread,
    }
}

fn extract_json_value(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
        return Some(val);
    }
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .and_then(|rest| rest.strip_suffix("```"))
        .map(str::trim)?;
    serde_json::from_str::<Value>(stripped).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_json_value_parses_plain_and_fenced_json() {
        assert_eq!(
            extract_json_value(r#"{"status":"ok","score":9}"#),
            Some(json!({"status": "ok", "score": 9}))
        );
        assert_eq!(
            extract_json_value("```json\n{\"ok\":true}\n```"),
            Some(json!({"ok": true}))
        );
        assert_eq!(extract_json_value("plain text"), None);
    }
}
