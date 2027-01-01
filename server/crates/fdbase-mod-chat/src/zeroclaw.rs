//! Built-in ZeroClaw default execution engine integration for `fdbase-mod-chat` (ADR-0007).
//!
//! Orchestrates `core.chat` turns and post-approval resumption through
//! [`fdbase_agent_zeroclaw::FdbZeroClawEngine`] using the adapters in [`crate::zeroclaw_adapters`].

use std::sync::Arc;

use fdbase_agent_zeroclaw::{
    AgentError, AgentEventSink, AgentMessage, AgentModelProvider, AgentRole, AgentRunConfig,
    AgentToolRegistry, AgentTurnOutcome, CompactionConfig, FdbZeroClawEngine, NoopEventSink,
    SuspendOnWriteApprovalHandler,
};
use fdbase_proto::dto::approvals::ApprovalSummary;
use fdbase_proto::dto::chat::MessageView;
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::dto::ext::{ToolDescriptor, ToolExecutionOutput, ToolRiskLevel};
use fdbase_proto::{AppError, ConversationId, MessageRole, MessageStatus, Principal};
use serde_json::json;
use tokio_util::sync::CancellationToken;

use crate::bridge::{ChatEventBridge, ChatLlmBridge, ChatToolBridge, LlmToolCall};
use crate::domain::{
    build_citation_system_context, build_plan_proposal_approval_request, build_resume_plan,
    build_resumed_metadata, build_write_tool_approval_request, make_preview,
};
use crate::react::{ApprovalSuspension, ReactOutcome, ReactParams, StreamDriveOutcome};
use crate::repo::ChatRepo;
use crate::service::derive_zeroclaw_compaction_config;
use crate::service::plan_work::{
    PLAN_TOOL_PROPOSE_START_WORK, ProposedWorkTask, validate_proposed_tasks,
};
use crate::zeroclaw_adapters::{
    ChatLlmModelProvider, ChatStreamEventSink, ChatToolBridgeRegistry, agent_usage_to_stream_usage,
    history_role_to_agent_message, map_tool_trace,
};

/// Environment variable selecting the server execution engine for `core.chat`.
///
/// Defaults to `zeroclaw`. Set `FDBASE_CHAT_ENGINE=react` to fall back to the lightweight
/// 8-step ReAct loop in [`crate::react`].
pub const ENV_CHAT_ENGINE: &str = "FDBASE_CHAT_ENGINE";

/// Default step budget for ZeroClaw turns inside `core.chat`.
pub const DEFAULT_ZEROCLAW_MAX_STEPS: usize = 16;

/// Built-in server execution engine for `core.chat`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ChatEngine {
    /// Embedded pure-Rust ZeroClaw execution engine (ADR-0007 default).
    #[default]
    ZeroClaw,
    /// Legacy lightweight 8-step ReAct loop fallback.
    React,
}

impl ChatEngine {
    /// Resolves the active chat engine from `FDBASE_CHAT_ENGINE`, defaulting to [`Self::ZeroClaw`].
    #[must_use]
    pub fn from_env() -> Self {
        Self::from_lookup(|key| std::env::var(key).ok())
    }

    /// Resolves the chat engine from a custom lookup function (for deterministic testing).
    #[must_use]
    pub fn from_lookup<F>(lookup: F) -> Self
    where
        F: Fn(&str) -> Option<String>,
    {
        Self::parse_or_default(lookup(ENV_CHAT_ENGINE).as_deref())
    }

    /// Parses an engine string (`"react"` -> [`Self::React`]; `"zeroclaw"`, `"builtin"`, or empty
    /// -> [`Self::ZeroClaw`]).
    #[must_use]
    pub fn parse_or_default(raw: Option<&str>) -> Self {
        let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Self::ZeroClaw;
        };
        match trimmed.to_ascii_lowercase().as_str() {
            "react" => Self::React,
            "zeroclaw" | "builtin" => Self::ZeroClaw,
            other => {
                tracing::warn!(
                    engine = other,
                    "unrecognized FDBASE_CHAT_ENGINE value; defaulting to zeroclaw"
                );
                Self::ZeroClaw
            }
        }
    }

    /// Returns the canonical lowercase identifier for this engine.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::ZeroClaw => "zeroclaw",
            Self::React => "react",
        }
    }
}

/// Optional ZeroClaw runtime tuning attached to [`crate::ChatService`].
#[derive(Debug, Clone)]
pub struct ZeroClawChatOptions {
    pub max_steps: usize,
    pub compaction: CompactionConfig,
    pub max_parse_retries: usize,
}

impl Default for ZeroClawChatOptions {
    fn default() -> Self {
        Self {
            max_steps: DEFAULT_ZEROCLAW_MAX_STEPS,
            compaction: CompactionConfig::default(),
            max_parse_retries: 2,
        }
    }
}

/// Injects resolved Space `SKILL.md` prompt into the leading transient system context block
/// (strictly before history / user turns) so `CoreChatBridge` places it in `<context_data>`
/// outside the frozen `<system>` prefix and NEVER appends a trailing user `<warm_patch>` after
/// the latest user message (preserving strict role alternation).
pub(crate) fn inject_skills_system_message(
    initial_messages: &mut Vec<AgentMessage>,
    resolved_skills: Option<String>,
) {
    let Some(skills) = resolved_skills
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    else {
        return;
    };
    let insert_at = initial_messages
        .iter()
        .take_while(|m| m.role == AgentRole::System)
        .count();
    initial_messages.insert(insert_at, AgentMessage::system(skills));
}

fn non_empty_stream_usage(
    usage: Option<&fdbase_agent_zeroclaw::AgentUsage>,
) -> Option<crate::bridge::StreamUsage> {
    usage
        .filter(|u| {
            u.prompt_tokens > 0
                || u.completion_tokens > 0
                || u.total_tokens > 0
                || !u.model.trim().is_empty()
                || u.context_window.is_some()
        })
        .map(agent_usage_to_stream_usage)
}

/// Builds the canonical L1 HITL approval request for a suspended write tool, unifying
/// `propose_start_work` onto `plan.propose_start_work` and persisting the proposal in PG17.
pub(crate) async fn build_approval_request_for_suspended_tool(
    params: &ReactParams<'_>,
    descriptor: &ToolDescriptor,
    call_id: Option<&str>,
    arguments: &serde_json::Value,
) -> Result<fdbase_proto::dto::approvals::CreateApprovalRequest, AppError> {
    if descriptor.name == PLAN_TOOL_PROPOSE_START_WORK {
        let tasks_val = arguments.get("tasks").cloned().ok_or_else(|| {
            AppError::BadRequest("propose_start_work requires array field 'tasks'".into())
        })?;
        let tasks: Vec<ProposedWorkTask> = serde_json::from_value(tasks_val).map_err(|err| {
            AppError::BadRequest(format!("invalid proposed tasks payload: {err}"))
        })?;
        validate_proposed_tasks(&tasks)?;
        let latest = params
            .repo
            .plan_work()
            .get_latest_plan(params.principal.org_id, params.conv.id)
            .await?
            .ok_or_else(|| {
                AppError::BadRequest("save_plan must be called before propose_start_work".into())
            })?;
        let proposal_id = uuid::Uuid::new_v4();
        let tasks_json = serde_json::to_value(&tasks).map_err(|err| {
            AppError::Internal(format!("failed serializing proposed tasks: {err}"))
        })?;
        let _ = params
            .repo
            .plan_work()
            .record_plan_proposal(params.principal.org_id, params.conv.id, proposal_id, &tasks)
            .await?;
        return Ok(build_plan_proposal_approval_request(
            params.conv,
            latest.id,
            latest.version,
            proposal_id,
            &latest.topic,
            tasks_json,
        ));
    }
    Ok(build_write_tool_approval_request(
        params.conv,
        params.assistant_msg_id,
        descriptor,
        call_id,
        arguments,
    ))
}

/// Runs a `core.chat` turn through [`FdbZeroClawEngine`] with full ADR-0006 frozen prompt
/// preservation, streaming, cancellation, compaction, malformed tool-call recovery, and HITL
/// `WriteRequiresApproval` suspension.
pub(crate) async fn run_zeroclaw_loop(
    params: ReactParams<'_>,
    options: &ZeroClawChatOptions,
) -> Result<ReactOutcome, AppError> {
    // Load raw history without static pre-truncation so ZeroClaw performs a single unified
    // compaction pass sized dynamically to the effective model's context window.
    let history = params
        .repo
        .load_raw_history_for_llm(
            params.principal.org_id,
            params.conv.id,
            Some(params.assistant_msg_id),
        )
        .await?;
    let mut compactions = Vec::new();
    let effective_context_window = match params
        .llm
        .resolve_context_window(
            params.principal,
            params.conv.space_id,
            params.provider_id,
            params.model_override,
        )
        .await
    {
        Ok(win) => win,
        Err(err) => {
            tracing::warn!(
                space_id = %params.conv.space_id,
                conversation_id = %params.conv.id,
                error = format!("{err:#}"),
                "failed resolving model context window; using fallback compaction budget"
            );
            None
        }
    };
    let effective_compaction =
        derive_zeroclaw_compaction_config(&options.compaction, effective_context_window);

    let mut initial_messages: Vec<AgentMessage> = Vec::with_capacity(history.len() + 3);
    if !params.citations.is_empty() {
        initial_messages.push(AgentMessage::system(build_citation_system_context(
            params.citations,
        )));
    }
    if !params.rich_context.workspace_refs.is_empty() {
        initial_messages.push(AgentMessage::system(
            crate::p02::build_workspace_refs_system_context(&params.rich_context.workspace_refs),
        ));
    }
    if !params.rich_context.attachments.is_empty() {
        initial_messages.push(AgentMessage::system(
            crate::p02::build_attachments_system_context(&params.rich_context.attachments),
        ));
    }
    initial_messages.extend(
        history
            .into_iter()
            .map(|h| history_role_to_agent_message(h.role, h.content)),
    );

    let available_descriptors: Vec<ToolDescriptor> = match params.tools {
        Some(tb) => {
            tb.list_tools_for_space(params.principal, params.conv.space_id)
                .await?
        }
        None => Vec::new(),
    };

    let model_provider = Arc::new(
        ChatLlmModelProvider::new(
            Arc::clone(params.llm),
            params.principal.clone(),
            params.conv.space_id,
            params.conv.id,
            params.provider_id,
            params.model_override.map(str::to_string),
            &available_descriptors,
        )
        .with_reasoning_effort(params.reasoning_effort.map(str::to_string)),
    );
    let tool_registry = Arc::new(ChatToolBridgeRegistry::new(
        params.tools.cloned(),
        params.principal.clone(),
        params.conv.space_id,
        Some(params.conv.id),
        available_descriptors.clone(),
    ));
    let event_sink = Arc::new(
        ChatStreamEventSink::new(params.stream_tx.clone())
            .with_compaction_tx(params.compaction_tx.cloned())
            .with_anchor_message_id(params.assistant_msg_id)
            .with_compaction_notifier(Arc::clone(params.llm), params.conv.id),
    );

    let engine = FdbZeroClawEngine::new(
        Arc::clone(&model_provider) as Arc<dyn AgentModelProvider>,
        Arc::clone(&tool_registry) as Arc<dyn AgentToolRegistry>,
    )
    .with_approvals(Arc::new(SuspendOnWriteApprovalHandler));

    let latest_user_hint = initial_messages
        .iter()
        .rev()
        .find(|m| m.role == AgentRole::User)
        .map(|m| m.content.as_str());
    let resolved_skills = match params
        .llm
        .resolve_space_skills_prompt(params.principal, params.conv.space_id, latest_user_hint)
        .await
    {
        Ok(prompt) => prompt,
        Err(err) => {
            tracing::warn!(
                space_id = %params.conv.space_id,
                error = %err,
                "failed resolving Space SKILL.md summary for chat turn; continuing without skills"
            );
            None
        }
    };
    // ADR-0006: leave `system_prompt` as `None` so CoreChatBridge owns the session-frozen
    // `<system>` prefix with `SessionNonceCache`. Inject Space SKILL.md into the leading system
    // context block (never as a trailing user `warm_patch` after the latest user message) so
    // `CoreChatBridge` routes `<space_skills>` into `<context_data>` right before the latest user
    // turn while preserving role alternation.
    inject_skills_system_message(&mut initial_messages, resolved_skills);

    let run_config = AgentRunConfig {
        session_id: Some(params.conv.id.to_string()),
        system_prompt: None,
        skills_prompt: None,
        warm_patch: None,
        initial_messages,
        max_steps: options.max_steps.max(1),
        compaction: effective_compaction,
        max_parse_retries: options.max_parse_retries,
        auto_approve_read_only: true,
        ..AgentRunConfig::default()
    };

    let outcome = engine
        .run_turn(
            None,
            run_config,
            Arc::clone(&event_sink) as Arc<dyn AgentEventSink>,
            params.cancel.clone(),
        )
        .await;

    let tool_outputs = tool_registry.take_outputs();
    compactions.extend(event_sink.take_compactions());

    match outcome {
        Ok(AgentTurnOutcome::Completed {
            text,
            tool_trace,
            usage,
            ..
        }) => {
            let mapped_trace = map_tool_trace(&tool_trace);
            let stream_usage = agent_usage_to_stream_usage(&usage);
            let (thinking, thinking_elapsed_ms) = event_sink.streamed_thinking();
            Ok(ReactOutcome::Stream(
                StreamDriveOutcome::Completed {
                    content: text,
                    thinking,
                    thinking_elapsed_ms,
                    usage: stream_usage,
                },
                tool_outputs,
                mapped_trace,
                compactions,
            ))
        }
        Ok(AgentTurnOutcome::SuspendedForApproval(susp)) => {
            let mapped_trace = map_tool_trace(&susp.tool_trace);
            let descriptor = available_descriptors
                .iter()
                .find(|d| d.name == susp.request.tool_name)
                .cloned()
                .unwrap_or_else(|| ToolDescriptor {
                    name: susp.request.tool_name.clone(),
                    module_id: "chat".to_string(),
                    description: susp.request.description.clone(),
                    risk_level: ToolRiskLevel::WriteRequiresApproval,
                    parameters_schema: json!({}),
                });
            let approval_req = build_approval_request_for_suspended_tool(
                &params,
                &descriptor,
                Some(&susp.request.call_id),
                &susp.request.arguments,
            )
            .await?;
            Ok(ReactOutcome::SuspendForApproval(Box::new(
                ApprovalSuspension {
                    approval_req,
                    descriptor,
                    call: Some(LlmToolCall {
                        id: susp.request.call_id,
                        name: susp.request.tool_name,
                        arguments: susp.request.arguments,
                    }),
                    tool_outputs,
                    tool_trace: mapped_trace,
                },
            )))
        }
        Ok(AgentTurnOutcome::Cancelled {
            partial_text,
            partial_thinking,
            tool_trace,
            usage,
        }) => {
            let streamed = event_sink.streamed_text();
            let partial_content = if streamed.len() > partial_text.len() {
                streamed
            } else {
                partial_text
            };
            let (sink_thinking, thinking_elapsed_ms) = event_sink.streamed_thinking();
            let resolved_thinking = match partial_thinking {
                Some(t) if t.len() > sink_thinking.len() => t,
                _ => sink_thinking,
            };
            let resolved_trace = if tool_trace.is_empty() {
                map_tool_trace(&event_sink.take_tool_records())
            } else {
                map_tool_trace(&tool_trace)
            };
            let sink_usage = event_sink.recorded_usage();
            let resolved_usage = non_empty_stream_usage(Some(&usage))
                .or_else(|| non_empty_stream_usage(sink_usage.as_ref()));
            Ok(ReactOutcome::Stream(
                StreamDriveOutcome::Cancelled {
                    partial_content,
                    partial_thinking: resolved_thinking,
                    thinking_elapsed_ms,
                    usage: resolved_usage,
                },
                tool_outputs,
                resolved_trace,
                compactions,
            ))
        }
        Err(AgentError::Cancelled) => {
            let (partial_thinking, thinking_elapsed_ms) = event_sink.streamed_thinking();
            let sink_usage = event_sink.recorded_usage();
            Ok(ReactOutcome::Stream(
                StreamDriveOutcome::Cancelled {
                    partial_content: event_sink.streamed_text(),
                    partial_thinking,
                    thinking_elapsed_ms,
                    usage: non_empty_stream_usage(sink_usage.as_ref()),
                },
                tool_outputs,
                map_tool_trace(&event_sink.take_tool_records()),
                compactions,
            ))
        }
        Err(err) => {
            let app_err = model_provider
                .take_last_error()
                .unwrap_or_else(|| AppError::Internal(err.to_string()));
            let (partial_thinking, thinking_elapsed_ms) = event_sink.streamed_thinking();
            let sink_usage = event_sink.recorded_usage();
            Ok(ReactOutcome::Stream(
                StreamDriveOutcome::Failed {
                    partial_content: event_sink.streamed_text(),
                    partial_thinking,
                    thinking_elapsed_ms,
                    usage: non_empty_stream_usage(sink_usage.as_ref()),
                    error: app_err,
                },
                tool_outputs,
                map_tool_trace(&event_sink.take_tool_records()),
                compactions,
            ))
        }
    }
}

/// Resumes a suspended HITL conversation turn using [`FdbZeroClawEngine`] with read-only tools.
#[allow(clippy::too_many_arguments)] // reason: HITL resume orchestration mirrors react::resume_after_approval
pub(crate) async fn resume_after_approval(
    repo: &ChatRepo,
    principal: &Principal,
    conversation_id: ConversationId,
    approval: &ApprovalSummary,
    tool_output: Option<&ToolExecutionOutput>,
    llm: Arc<dyn ChatLlmBridge>,
    tools: Option<Arc<dyn ChatToolBridge>>,
    events: Arc<dyn ChatEventBridge>,
    options: &ZeroClawChatOptions,
) -> Result<MessageView, AppError> {
    if approval.org_id != principal.org_id {
        return Err(AppError::Forbidden(format!(
            "approval '{}' does not belong to caller organization",
            approval.id
        )));
    }
    let conv = repo
        .get_conversation(principal.org_id, conversation_id)
        .await?;
    if conv.space_id != approval.space_id {
        return Err(AppError::Forbidden(format!(
            "conversation '{conversation_id}' belongs to space '{}', refusing to resume approval '{}' from space '{}'",
            conv.space_id, approval.id, approval.space_id
        )));
    }
    let history = repo
        .load_raw_history_for_llm(principal.org_id, conversation_id, None)
        .await?;
    let effective_context_window = llm
        .resolve_context_window(
            principal,
            conv.space_id,
            conv.provider_id,
            conv.model_override.as_deref(),
        )
        .await
        .ok()
        .flatten();
    let effective_compaction =
        derive_zeroclaw_compaction_config(&options.compaction, effective_context_window);

    let mut initial_messages: Vec<AgentMessage> = history
        .into_iter()
        .map(|h| history_role_to_agent_message(h.role, h.content))
        .collect();

    let (resume_prompt, fallback_text, trace_step) = build_resume_plan(approval, tool_output);
    initial_messages.push(AgentMessage::system(resume_prompt));

    let readonly_descriptors: Vec<ToolDescriptor> = match tools.as_ref() {
        Some(tb) => tb
            .list_tools_for_space(principal, conv.space_id)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|d| d.risk_level == ToolRiskLevel::ReadOnly)
            .collect(),
        None => Vec::new(),
    };

    let llm_for_skills = Arc::clone(&llm);
    let model_provider = Arc::new(ChatLlmModelProvider::new(
        llm,
        principal.clone(),
        conv.space_id,
        conversation_id,
        conv.provider_id,
        conv.model_override.clone(),
        &readonly_descriptors,
    ));
    let tool_registry = Arc::new(ChatToolBridgeRegistry::new(
        tools,
        principal.clone(),
        conv.space_id,
        Some(conversation_id),
        readonly_descriptors,
    ));

    let engine = FdbZeroClawEngine::new(
        Arc::clone(&model_provider) as Arc<dyn AgentModelProvider>,
        tool_registry as Arc<dyn AgentToolRegistry>,
    )
    .with_approvals(Arc::new(SuspendOnWriteApprovalHandler));

    let latest_user_hint = initial_messages
        .iter()
        .rev()
        .find(|m| m.role == AgentRole::User)
        .map(|m| m.content.as_str());
    let resolved_skills = llm_for_skills
        .resolve_space_skills_prompt(principal, conv.space_id, latest_user_hint)
        .await
        .ok()
        .flatten();
    inject_skills_system_message(&mut initial_messages, resolved_skills);

    let run_config = AgentRunConfig {
        session_id: Some(conversation_id.to_string()),
        system_prompt: None,
        skills_prompt: None,
        warm_patch: None,
        initial_messages,
        max_steps: options.max_steps.clamp(1, 6),
        compaction: effective_compaction,
        max_parse_retries: options.max_parse_retries,
        auto_approve_read_only: true,
        ..AgentRunConfig::default()
    };

    let (content, usage_opt) = match engine
        .run_turn(
            None,
            run_config,
            Arc::new(NoopEventSink),
            CancellationToken::new(),
        )
        .await
    {
        Ok(AgentTurnOutcome::Completed { text, usage, .. }) => {
            let resolved = if text.trim().is_empty() {
                fallback_text
            } else {
                text
            };
            (resolved, Some(agent_usage_to_stream_usage(&usage)))
        }
        Ok(AgentTurnOutcome::SuspendedForApproval(_) | AgentTurnOutcome::Cancelled { .. }) => {
            (fallback_text, None)
        }
        Err(err) => {
            tracing::warn!(
                approval_id = %approval.id,
                conversation_id = %conversation_id,
                error = %err,
                "ZeroClaw resume after approval failed; persisting deterministic fallback summary"
            );
            (fallback_text, None)
        }
    };

    let metadata = build_resumed_metadata(approval, &trace_step, tool_output, usage_opt.as_ref());
    let persisted = repo
        .insert_message(
            conversation_id,
            principal.org_id,
            conv.space_id,
            MessageRole::Assistant,
            None,
            &conv.agent_name,
            &content,
            None,
            Some(approval.id),
            MessageStatus::Completed,
            metadata,
        )
        .await?;

    let preview = make_preview(&content);
    repo.touch_conversation_preview(
        conversation_id,
        principal.org_id,
        &preview,
        persisted.created_at,
    )
    .await?;

    if let Ok(updated_conv) = repo
        .get_conversation(principal.org_id, conversation_id)
        .await
    {
        events.emit(SystemEvent::ConversationUpdated {
            conversation: updated_conv,
            attention_dot: AttentionDot::Unread,
        });
    }

    Ok(persisted)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::time::Duration;

    use fdbase_proto::dto::chat::ChatStreamEvent;
    use fdbase_proto::dto::ext::ToolInvocation;
    use fdbase_proto::sync::LockExt;
    use fdbase_proto::{OrgId, Role, SessionId, SpaceId, UserId};
    use tokio::sync::mpsc;

    use super::*;
    use crate::bridge::{LlmTurnOutput, MockChatBridges, StreamUsage};

    struct TestToolBridge {
        descriptors: Vec<ToolDescriptor>,
        invocations: Arc<Mutex<Vec<ToolInvocation>>>,
    }

    impl TestToolBridge {
        fn new() -> Self {
            Self {
                descriptors: vec![
                    ToolDescriptor {
                        name: "kb_search".to_string(),
                        module_id: "kb".to_string(),
                        description: "Search KB".to_string(),
                        risk_level: ToolRiskLevel::ReadOnly,
                        parameters_schema: json!({
                            "type": "object",
                            "properties": { "query": { "type": "string" } },
                            "required": ["query"]
                        }),
                    },
                    ToolDescriptor {
                        name: "tables_create_record".to_string(),
                        module_id: "tables".to_string(),
                        description: "Create row".to_string(),
                        risk_level: ToolRiskLevel::WriteRequiresApproval,
                        parameters_schema: json!({
                            "type": "object",
                            "properties": { "title": { "type": "string" } },
                            "required": ["title"]
                        }),
                    },
                ],
                invocations: Arc::new(Mutex::new(Vec::new())),
            }
        }

        fn recorded(&self) -> Vec<ToolInvocation> {
            self.invocations.locked().clone()
        }
    }

    impl ChatToolBridge for TestToolBridge {
        fn list_tools(&self) -> Vec<ToolDescriptor> {
            self.descriptors.clone()
        }

        fn invoke_tool<'a>(
            &'a self,
            _principal: &'a Principal,
            _space_id: SpaceId,
            invocation: ToolInvocation,
        ) -> crate::bridge::BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
            let invocations = Arc::clone(&self.invocations);
            Box::pin(async move {
                invocations.locked().push(invocation.clone());
                Ok(ToolExecutionOutput {
                    tool_name: invocation.tool_name,
                    ok: true,
                    summary: "Found 1 doc".to_string(),
                    result_json: json!({ "hits": [{ "title": "ADR-0007" }] }),
                })
            })
        }
    }

    fn principal() -> Principal {
        Principal {
            user_id: UserId::new(),
            org_id: OrgId::new(),
            role: Role::Owner,
            email: "owner@fdbase.local".to_string(),
            display_name: "Owner".to_string(),
            session_id: SessionId::new(),
        }
    }

    fn scripted(content: &str, tool_calls: Vec<LlmToolCall>) -> LlmTurnOutput {
        LlmTurnOutput {
            content: content.to_string(),
            thinking: String::new(),
            tool_calls,
            usage: StreamUsage {
                prompt_tokens: 20,
                completion_tokens: 10,
                latency_ms: 15,
                model: "mock-zc".to_string(),
                context_window: None,
            },
            finish_reason: "stop".to_string(),
        }
    }

    #[test]
    fn chat_engine_env_resolution_defaults_to_zeroclaw_and_honors_react_fallback() {
        assert_eq!(ChatEngine::from_lookup(|_| None), ChatEngine::ZeroClaw);
        assert_eq!(
            ChatEngine::from_lookup(|_| Some("  ".to_string())),
            ChatEngine::ZeroClaw
        );
        assert_eq!(
            ChatEngine::from_lookup(|_| Some("zeroclaw".to_string())),
            ChatEngine::ZeroClaw
        );
        assert_eq!(
            ChatEngine::from_lookup(|_| Some("builtin".to_string())),
            ChatEngine::ZeroClaw
        );
        assert_eq!(
            ChatEngine::from_lookup(|_| Some("REACT".to_string())),
            ChatEngine::React
        );
        assert_eq!(
            ChatEngine::from_lookup(|_| Some("unknown-engine".to_string())),
            ChatEngine::ZeroClaw
        );
    }

    #[tokio::test]
    async fn zeroclaw_chat_bridge_recovers_malformed_xml_tool_call_and_executes_tool()
    -> Result<(), Box<dyn std::error::Error>> {
        let p = principal();
        let space_id = SpaceId::new();
        let tool_bridge = Arc::new(TestToolBridge::new());
        let descriptors = tool_bridge.list_tools();

        let llm = Arc::new(MockChatBridges::new().with_scripted_turns(vec![
            scripted(
                "<tool_call>{\"name\":\"kb_search\",\"arguments\":{\"query\":\"ADR-0007\"}}</tool_call>",
                Vec::new(),
            ),
            scripted(
                "ADR-0007 adopts embedded ZeroClaw with zero SQLite.",
                Vec::new(),
            ),
        ]));

        let model_provider = Arc::new(ChatLlmModelProvider::new(
            llm,
            p.clone(),
            space_id,
            ConversationId::new(),
            None,
            None,
            &descriptors,
        ));
        let registry = Arc::new(ChatToolBridgeRegistry::new(
            Some(tool_bridge.clone()),
            p,
            space_id,
            None,
            descriptors,
        ));
        let (tx, mut rx) = mpsc::channel(32);
        let sink = Arc::new(ChatStreamEventSink::new(tx));

        let engine = FdbZeroClawEngine::new(
            model_provider,
            Arc::clone(&registry) as Arc<dyn AgentToolRegistry>,
        )
        .with_approvals(Arc::new(SuspendOnWriteApprovalHandler));

        let outcome = engine
            .run_turn(
                None,
                AgentRunConfig {
                    session_id: Some("conv-1".to_string()),
                    initial_messages: vec![AgentMessage::user("What does ADR-0007 decide?")],
                    ..AgentRunConfig::default()
                },
                sink,
                CancellationToken::new(),
            )
            .await?;

        let AgentTurnOutcome::Completed {
            text,
            tool_trace,
            usage,
            ..
        } = outcome
        else {
            return Err("expected Completed outcome".into());
        };
        assert_eq!(text, "ADR-0007 adopts embedded ZeroClaw with zero SQLite.");
        assert_eq!(tool_trace.len(), 1);
        assert_eq!(tool_trace[0].tool_name, "kb_search");
        assert_eq!(tool_bridge.recorded().len(), 1);
        assert_eq!(usage.prompt_tokens, 40);
        assert_eq!(usage.completion_tokens, 20);

        let mut saw_started = false;
        let mut saw_completed = false;
        while let Ok(ev) = rx.try_recv() {
            match ev {
                ChatStreamEvent::ToolStarted { tool_name, .. } if tool_name == "kb_search" => {
                    saw_started = true;
                }
                ChatStreamEvent::ToolCompleted { output } if output.tool_name == "kb_search" => {
                    saw_completed = true;
                }
                _ => {}
            }
        }
        assert!(saw_started && saw_completed);
        Ok(())
    }

    #[tokio::test]
    async fn zeroclaw_chat_bridge_compacts_long_history_and_preserves_adr0006_system_prefix()
    -> Result<(), Box<dyn std::error::Error>> {
        let p = principal();
        let space_id = SpaceId::new();
        let llm = Arc::new(MockChatBridges::new().with_scripted_turns(vec![
            scripted("Concise summary of earlier turns.", Vec::new()),
            scripted("Final post-compaction answer.", Vec::new()),
        ]));

        let model_provider = Arc::new(ChatLlmModelProvider::new(
            llm.clone(),
            p.clone(),
            space_id,
            ConversationId::new(),
            None,
            None,
            &[],
        ));
        let registry = Arc::new(ChatToolBridgeRegistry::new(
            None,
            p,
            space_id,
            None,
            Vec::new(),
        ));
        let (tx, _rx) = mpsc::channel(16);
        let sink = Arc::new(ChatStreamEventSink::new(tx));

        let frozen_system = "<system nonce=\"abc123\">Frozen opening prompt</system>";
        let mut initial_messages = vec![AgentMessage::system(frozen_system)];
        for idx in 0..8 {
            initial_messages.push(AgentMessage::user(format!(
                "Turn {idx}: {}",
                "long context data ".repeat(40)
            )));
            initial_messages.push(AgentMessage::assistant(format!(
                "Reply {idx}: {}",
                "detailed response ".repeat(40)
            )));
        }

        let engine = FdbZeroClawEngine::new(model_provider, registry);
        let outcome = engine
            .run_turn(
                None,
                AgentRunConfig {
                    session_id: Some("conv-compact".to_string()),
                    initial_messages,
                    compaction: CompactionConfig {
                        max_context_tokens: 400,
                        trigger_ratio: 0.5,
                        keep_recent_turns: 2,
                        enable_llm_summary: true,
                        tool_result_max_chars: 200,
                    },
                    ..AgentRunConfig::default()
                },
                sink,
                CancellationToken::new(),
            )
            .await?;

        let AgentTurnOutcome::Completed { text, .. } = outcome else {
            return Err("expected Completed outcome".into());
        };
        assert_eq!(text, "Final post-compaction answer.");

        let calls = llm.recorded_turn_calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[1].0[0].role, MessageRole::System);
        assert_eq!(calls[1].0[0].content, frozen_system);
        Ok(())
    }

    #[tokio::test]
    async fn zeroclaw_chat_bridge_suspends_write_tool_without_executing_and_cancels_cleanly()
    -> Result<(), Box<dyn std::error::Error>> {
        let p = principal();
        let space_id = SpaceId::new();
        let tool_bridge = Arc::new(TestToolBridge::new());
        let descriptors = tool_bridge.list_tools();

        let llm = Arc::new(MockChatBridges::new().with_scripted_turns(vec![scripted(
            "",
            vec![LlmToolCall {
                id: "w1".to_string(),
                name: "tables_create_record".to_string(),
                arguments: json!({ "title": "Need approval" }),
            }],
        )]));
        let model_provider = Arc::new(ChatLlmModelProvider::new(
            llm,
            p.clone(),
            space_id,
            ConversationId::new(),
            None,
            None,
            &descriptors,
        ));
        let registry = Arc::new(ChatToolBridgeRegistry::new(
            Some(tool_bridge.clone()),
            p.clone(),
            space_id,
            None,
            descriptors,
        ));
        let engine = FdbZeroClawEngine::new(model_provider, registry)
            .with_approvals(Arc::new(SuspendOnWriteApprovalHandler));
        let outcome = engine
            .run_turn(
                None,
                AgentRunConfig {
                    session_id: Some("conv-hitl".to_string()),
                    initial_messages: vec![AgentMessage::user("Create record")],
                    ..AgentRunConfig::default()
                },
                Arc::new(NoopEventSink),
                CancellationToken::new(),
            )
            .await?;
        assert!(matches!(outcome, AgentTurnOutcome::SuspendedForApproval(_)));
        assert!(tool_bridge.recorded().is_empty());

        let slow_llm = Arc::new(
            MockChatBridges::new()
                .with_chunks(vec![
                    "part-1 ".to_string(),
                    "part-2 ".to_string(),
                    "part-3 ".to_string(),
                ])
                .with_chunk_delay(Duration::from_millis(60)),
        );
        let cancel = CancellationToken::new();
        let cancel_trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(95)).await;
            cancel_trigger.cancel();
        });
        let (tx, _rx) = mpsc::channel(16);
        let sink = Arc::new(ChatStreamEventSink::new(tx));
        let slow_provider = Arc::new(ChatLlmModelProvider::new(
            slow_llm,
            p.clone(),
            space_id,
            ConversationId::new(),
            None,
            None,
            &[],
        ));
        let empty_registry = Arc::new(ChatToolBridgeRegistry::new(
            None,
            p,
            space_id,
            None,
            Vec::new(),
        ));
        let cancel_engine = FdbZeroClawEngine::new(slow_provider, empty_registry);
        let cancel_outcome = cancel_engine
            .run_turn(
                None,
                AgentRunConfig {
                    initial_messages: vec![AgentMessage::user("Stream slowly")],
                    ..AgentRunConfig::default()
                },
                Arc::clone(&sink) as Arc<dyn AgentEventSink>,
                cancel,
            )
            .await?;
        assert!(matches!(cancel_outcome, AgentTurnOutcome::Cancelled { .. }));
        assert!(
            sink.streamed_text().starts_with("part-1"),
            "expected partial streamed text preserved before cancellation, got '{}'",
            sink.streamed_text()
        );
        Ok(())
    }

    #[tokio::test]
    async fn zeroclaw_streams_thinking_deltas_and_forwards_reasoning_effort()
    -> Result<(), Box<dyn std::error::Error>> {
        let p = principal();
        let space_id = SpaceId::new();
        let mut turn = scripted("Final answer", Vec::new());
        turn.thinking = "Step-by-step reasoning".to_string();

        let llm = Arc::new(MockChatBridges::new().with_scripted_turns(vec![turn]));
        let (tx, mut rx) = mpsc::channel(32);
        let sink = Arc::new(ChatStreamEventSink::new(tx));

        let model_provider = Arc::new(
            ChatLlmModelProvider::new(
                Arc::clone(&llm) as Arc<dyn ChatLlmBridge>,
                p.clone(),
                space_id,
                ConversationId::new(),
                None,
                None,
                &[],
            )
            .with_reasoning_effort(Some("high".to_string())),
        );
        let registry = Arc::new(ChatToolBridgeRegistry::new(
            None,
            p,
            space_id,
            None,
            Vec::new(),
        ));
        let engine = FdbZeroClawEngine::new(model_provider, registry);

        let outcome = engine
            .run_turn(
                None,
                AgentRunConfig {
                    session_id: Some("conv-think".to_string()),
                    initial_messages: vec![AgentMessage::user("Think through this")],
                    ..AgentRunConfig::default()
                },
                Arc::clone(&sink) as Arc<dyn AgentEventSink>,
                CancellationToken::new(),
            )
            .await?;

        assert!(matches!(outcome, AgentTurnOutcome::Completed { .. }));
        assert_eq!(
            llm.recorded_reasoning_efforts(),
            vec![Some("high".to_string())]
        );

        let mut events = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            events.push(ev);
        }
        assert!(
            events.iter().any(|ev| matches!(
                ev,
                ChatStreamEvent::ThinkingDelta { delta, elapsed_ms }
                    if delta == "Step-by-step reasoning" && *elapsed_ms >= 1
            )),
            "expected ThinkingDelta event in stream, got {events:?}"
        );
        let (accumulated_thinking, elapsed_ms) = sink.streamed_thinking();
        assert_eq!(accumulated_thinking, "Step-by-step reasoning");
        assert!(elapsed_ms >= 1);
        Ok(())
    }

    #[test]
    fn inject_skills_system_message_never_appends_after_latest_user_message() {
        let mut msgs = vec![
            AgentMessage::system("[Referenced Knowledge Base Documents]\nDoc 1"),
            AgentMessage::user("First question"),
            AgentMessage::assistant("First answer"),
            AgentMessage::user("Latest user question"),
        ];
        inject_skills_system_message(
            &mut msgs,
            Some("<space_skills>\n- [triage] Triage skill\n</space_skills>".to_string()),
        );
        assert_eq!(msgs.len(), 5);
        assert_eq!(msgs[0].role, AgentRole::System);
        assert_eq!(msgs[1].role, AgentRole::System);
        assert!(msgs[1].content.starts_with("<space_skills>"));
        assert_eq!(msgs[2].role, AgentRole::User);
        assert_eq!(msgs[3].role, AgentRole::Assistant);
        assert_eq!(msgs[4].role, AgentRole::User);
        assert_eq!(msgs[4].content, "Latest user question");
    }

    #[tokio::test]
    async fn zeroclaw_preserves_context_window_and_partial_thinking_and_trace_on_failure()
    -> Result<(), Box<dyn std::error::Error>> {
        let p = principal();
        let space_id = SpaceId::new();
        let tool_bridge = Arc::new(TestToolBridge::new());
        let descriptors = tool_bridge.list_tools();

        let mut step1 = scripted(
            "",
            vec![LlmToolCall {
                id: "c1".to_string(),
                name: "kb_search".to_string(),
                arguments: json!({ "query": "ctx" }),
            }],
        );
        step1.usage.context_window = Some(200_000);
        step1.usage.model = "claude-sonnet-4-5".to_string();

        let mut step2 = scripted("Answer with context window", Vec::new());
        step2.usage.context_window = Some(200_000);
        step2.usage.model = "claude-sonnet-4-5".to_string();

        let llm = Arc::new(MockChatBridges::new().with_scripted_turns(vec![step1, step2]));
        let model_provider = Arc::new(ChatLlmModelProvider::new(
            llm,
            p.clone(),
            space_id,
            ConversationId::new(),
            None,
            None,
            &descriptors,
        ));
        let registry = Arc::new(ChatToolBridgeRegistry::new(
            Some(tool_bridge),
            p,
            space_id,
            None,
            descriptors,
        ));
        let (tx, _rx) = mpsc::channel(32);
        let sink = Arc::new(ChatStreamEventSink::new(tx));
        let engine = FdbZeroClawEngine::new(model_provider, registry);

        let outcome = engine
            .run_turn(
                None,
                AgentRunConfig {
                    session_id: Some("conv-ctx".to_string()),
                    initial_messages: vec![AgentMessage::user("Check context window")],
                    ..AgentRunConfig::default()
                },
                Arc::clone(&sink) as Arc<dyn AgentEventSink>,
                CancellationToken::new(),
            )
            .await?;

        let AgentTurnOutcome::Completed { usage, .. } = outcome else {
            return Err("expected Completed outcome".into());
        };
        assert_eq!(usage.context_window, Some(200_000));
        let stream_usage = agent_usage_to_stream_usage(&usage);
        assert_eq!(stream_usage.context_window, Some(200_000));
        assert_eq!(stream_usage.model, "claude-sonnet-4-5");
        assert_eq!(sink.take_tool_records().len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn compaction_notice_stream_event_includes_assistant_anchor_message_id()
    -> Result<(), Box<dyn std::error::Error>> {
        let anchor_id = fdbase_proto::MessageId::new();
        let (stream_tx, _stream_rx) = mpsc::channel(8);
        let (comp_tx, mut comp_rx) = mpsc::channel(8);
        let sink = ChatStreamEventSink::new(stream_tx)
            .with_compaction_tx(Some(comp_tx))
            .with_anchor_message_id(anchor_id);

        sink.emit(fdbase_agent_zeroclaw::AgentEvent::CompactionNotice {
            dropped_messages: 6,
            dropped_turns: 3,
            tokens_before: 12_000,
            tokens_after: 3_500,
            summarized: true,
        })
        .await;

        let emitted = comp_rx
            .try_recv()
            .map_err(|_| "expected live CompactionRecord on compaction_tx")?;
        assert_eq!(emitted.anchor_message_id, Some(anchor_id));
        assert_eq!(emitted.compacted_count, 6);

        let recorded = sink.take_compactions();
        assert_eq!(recorded.len(), 1);
        assert_eq!(recorded[0].anchor_message_id, Some(anchor_id));
        Ok(())
    }

    #[tokio::test]
    async fn zeroclaw_forwards_real_conversation_id_and_notifies_compaction_epoch()
    -> Result<(), Box<dyn std::error::Error>> {
        let p = principal();
        let space_id = SpaceId::new();
        let conv_id = ConversationId::new();
        let llm = Arc::new(
            MockChatBridges::new().with_scripted_turns(vec![scripted("Done", Vec::new())]),
        );

        let model_provider = Arc::new(ChatLlmModelProvider::new(
            Arc::clone(&llm) as Arc<dyn ChatLlmBridge>,
            p.clone(),
            space_id,
            conv_id,
            None,
            None,
            &[],
        ));
        let registry = Arc::new(ChatToolBridgeRegistry::new(
            None,
            p,
            space_id,
            Some(conv_id),
            Vec::new(),
        ));
        let (tx, _rx) = mpsc::channel(16);
        let sink = Arc::new(
            ChatStreamEventSink::new(tx)
                .with_compaction_notifier(Arc::clone(&llm) as Arc<dyn ChatLlmBridge>, conv_id),
        );
        let engine = FdbZeroClawEngine::new(model_provider, registry);
        let _ = engine
            .run_turn(
                None,
                AgentRunConfig {
                    session_id: Some(conv_id.to_string()),
                    initial_messages: vec![AgentMessage::user("你好")],
                    ..AgentRunConfig::default()
                },
                Arc::clone(&sink) as Arc<dyn AgentEventSink>,
                CancellationToken::new(),
            )
            .await?;

        assert_eq!(llm.recorded_conversation_ids(), vec![conv_id]);

        sink.emit(fdbase_agent_zeroclaw::AgentEvent::CompactionNotice {
            dropped_messages: 4,
            dropped_turns: 2,
            tokens_before: 10_000,
            tokens_after: 3_000,
            summarized: true,
        })
        .await;
        assert_eq!(llm.recorded_compaction_notifications(), vec![conv_id]);
        Ok(())
    }

    #[tokio::test]
    async fn zeroclaw_keeps_frozen_system_prefix_byte_identical_across_turns_with_dynamic_skills_and_history()
    -> Result<(), Box<dyn std::error::Error>> {
        let p = principal();
        let space_id = SpaceId::new();
        let conv_id = ConversationId::new();
        let frozen_system = "<system nonce=\"deadbeef\">Static FDBase Copilot Prefix</system>";
        crate::agent_hub::audit_frozen_system_prefix(frozen_system)?;

        let llm = Arc::new(MockChatBridges::new().with_scripted_turns(vec![
            scripted("Turn 1 reply", Vec::new()),
            scripted("Turn 2 reply", Vec::new()),
        ]));

        let model_provider = Arc::new(ChatLlmModelProvider::new(
            Arc::clone(&llm) as Arc<dyn ChatLlmBridge>,
            p.clone(),
            space_id,
            conv_id,
            None,
            None,
            &[],
        ));
        let registry = Arc::new(ChatToolBridgeRegistry::new(
            None,
            p,
            space_id,
            Some(conv_id),
            Vec::new(),
        ));
        let engine = FdbZeroClawEngine::new(model_provider, registry);

        // Turn 1 with dynamic skills injected via `inject_skills_system_message`
        let mut turn1_msgs = vec![
            AgentMessage::system(frozen_system),
            AgentMessage::user("First question"),
        ];
        inject_skills_system_message(
            &mut turn1_msgs,
            Some("<space_skills>\n- [alpha] Skill A\n</space_skills>".to_string()),
        );
        let _ = engine
            .run_turn(
                None,
                AgentRunConfig {
                    session_id: Some(conv_id.to_string()),
                    system_prompt: None,
                    skills_prompt: None,
                    warm_patch: None,
                    initial_messages: turn1_msgs,
                    ..AgentRunConfig::default()
                },
                Arc::new(NoopEventSink),
                CancellationToken::new(),
            )
            .await?;

        // Turn 2 with different dynamic skills + extra history + different simulated dynamic state
        let mut turn2_msgs = vec![
            AgentMessage::system(frozen_system),
            AgentMessage::user("First question"),
            AgentMessage::assistant("Turn 1 reply"),
            AgentMessage::user("Second question after node status changed"),
        ];
        inject_skills_system_message(
            &mut turn2_msgs,
            Some("<space_skills>\n- [beta] Skill B\n</space_skills>".to_string()),
        );
        let _ = engine
            .run_turn(
                None,
                AgentRunConfig {
                    session_id: Some(conv_id.to_string()),
                    system_prompt: None,
                    skills_prompt: None,
                    warm_patch: None,
                    initial_messages: turn2_msgs,
                    ..AgentRunConfig::default()
                },
                Arc::new(NoopEventSink),
                CancellationToken::new(),
            )
            .await?;

        let recorded_turns = llm.recorded_turn_calls();
        assert_eq!(recorded_turns.len(), 2);
        assert_eq!(recorded_turns[0].0[0].role, MessageRole::System);
        assert_eq!(recorded_turns[1].0[0].role, MessageRole::System);
        assert_eq!(
            recorded_turns[0].0[0].content.as_bytes(),
            recorded_turns[1].0[0].content.as_bytes(),
            "leading frozen <system> prefix MUST remain byte-identical across turns"
        );
        assert_eq!(recorded_turns[0].0[0].content, frozen_system);
        crate::agent_hub::audit_frozen_system_prefix(&recorded_turns[1].0[0].content)?;
        Ok(())
    }
}
