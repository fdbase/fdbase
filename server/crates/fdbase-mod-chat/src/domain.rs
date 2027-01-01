//! Pure domain logic for `fdbase-mod-chat`: conversation normalization/validation,
//! slash-command parsing (`/approve`, `/action`, `/tool`), citation and tool-result
//! prompt assembly, token usage aggregation, and message metadata builders.

use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
use fdbase_proto::dto::chat::{ConversationSummary, TokenUsage};
use fdbase_proto::dto::ext::{ToolDescriptor, ToolExecutionOutput, ToolInvocation};
use fdbase_proto::dto::kb::DocumentCitation;
use fdbase_proto::{AppError, ApprovalRiskLevel, ApprovalStatus, MessageId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::bridge::{ChatCitationContext, LlmToolCall, StreamUsage};
use crate::service::plan_work::APPROVAL_ACTION_PLAN_PROPOSE_START_WORK;

/// Maximum UTF-8 byte size accepted for a single user chat message (256 KiB).
pub const MAX_MESSAGE_CONTENT_BYTES: usize = 256 * 1024;
pub(crate) const DEFAULT_CONVERSATION_TITLE: &str = "New conversation";
pub(crate) const DEFAULT_AGENT_NAME: &str = "Copilot";
pub(crate) const DEFAULT_AGENT_COLOR: &str = "#6366f1";
pub(crate) const DEFAULT_MESSAGE_LIMIT: i64 = 50;
pub(crate) const MAX_MESSAGE_LIMIT: i64 = 200;
pub(crate) const HISTORY_CONTEXT_LIMIT: i64 = 50;
pub(crate) const PREVIEW_MAX_CHARS: usize = 120;
pub(crate) const MAX_PERSISTED_TOOL_OUTPUT_BYTES: usize = 16 * 1024;
pub(crate) const MAX_PERSISTED_TOOL_SUMMARY_CHARS: usize = 1_024;

/// Single tool-execution step persisted inside `messages.metadata_json.tool_trace`
/// and rendered by the frontend `ThinkingRow` component.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolTraceStep {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub tool_name: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub arguments: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
}

impl ToolTraceStep {
    pub(crate) fn from_output(
        id: Option<String>,
        arguments: Value,
        output: &ToolExecutionOutput,
        duration_ms: u64,
    ) -> Self {
        Self {
            id,
            tool_name: output.tool_name.clone(),
            status: if output.ok { "completed" } else { "failed" }.to_string(),
            arguments: Some(arguments),
            summary: Some(output.summary.clone()),
            duration_ms: Some(duration_ms),
            output: Some(output.result_json.clone()),
        }
    }

    pub(crate) fn failed(
        id: Option<String>,
        tool_name: impl Into<String>,
        arguments: Value,
        summary: impl Into<String>,
        duration_ms: u64,
        output: Value,
    ) -> Self {
        Self {
            id,
            tool_name: tool_name.into(),
            status: "failed".to_string(),
            arguments: Some(arguments),
            summary: Some(summary.into()),
            duration_ms: Some(duration_ms),
            output: Some(output),
        }
    }

    pub(crate) fn pending_approval(id: String, tool_name: &str, arguments: Value) -> Self {
        Self {
            id: Some(id),
            tool_name: tool_name.to_string(),
            status: "pending_approval".to_string(),
            arguments: Some(arguments),
            summary: Some(format_pending_approval_message(tool_name)),
            duration_ms: None,
            output: None,
        }
    }
}

/// Formats a Markdown-safe pending-approval message with the tool name wrapped in inline code
/// backticks so underscores are never parsed as emphasis and no redundant English title is added.
#[must_use]
pub(crate) fn format_pending_approval_message(tool_name: &str) -> String {
    format!("等待审批确认后继续执行 `{tool_name}`")
}

/// Parsed high-risk HITL approval trigger extracted from a user message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApprovalTrigger {
    pub action_kind: String,
    pub title: String,
    pub summary: String,
    pub risk_level: ApprovalRiskLevel,
    pub payload_json: Value,
}

/// Aggregator for token counts, latency, and model identifier across multi-step ReAct turns.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct UsageAccumulator {
    prompt_tokens: i32,
    completion_tokens: i32,
    latency_ms: i32,
    last_model: String,
    context_window: Option<u32>,
}

impl UsageAccumulator {
    pub(crate) fn record(&mut self, usage: &StreamUsage) {
        self.prompt_tokens = self.prompt_tokens.saturating_add(usage.prompt_tokens);
        self.completion_tokens = self
            .completion_tokens
            .saturating_add(usage.completion_tokens);
        self.latency_ms = self.latency_ms.saturating_add(usage.latency_ms);
        if !usage.model.is_empty() {
            self.last_model = usage.model.clone();
        }
        if usage.context_window.is_some() {
            self.context_window = usage.context_window;
        }
    }

    pub(crate) fn into_stream_usage(self) -> StreamUsage {
        StreamUsage {
            prompt_tokens: self.prompt_tokens,
            completion_tokens: self.completion_tokens,
            latency_ms: self.latency_ms,
            model: if self.last_model.is_empty() {
                "default".to_string()
            } else {
                self.last_model
            },
            context_window: self.context_window,
        }
    }
}

/// Trims an optional string and discards empty values.
#[must_use]
pub(crate) fn normalize_optional_str(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

/// Normalizes a conversation title on creation, falling back to [`DEFAULT_CONVERSATION_TITLE`].
#[must_use]
pub(crate) fn normalize_create_title(title: Option<&str>) -> &str {
    normalize_optional_str(title).unwrap_or(DEFAULT_CONVERSATION_TITLE)
}

/// Normalizes an agent display name on creation, falling back to [`DEFAULT_AGENT_NAME`].
#[must_use]
pub(crate) fn normalize_agent_name(agent_name: Option<&str>) -> &str {
    normalize_optional_str(agent_name).unwrap_or(DEFAULT_AGENT_NAME)
}

/// Normalizes an agent badge color on creation, falling back to [`DEFAULT_AGENT_COLOR`].
#[must_use]
pub(crate) fn normalize_agent_color(agent_color: Option<&str>) -> &str {
    normalize_optional_str(agent_color).unwrap_or(DEFAULT_AGENT_COLOR)
}

/// Validates and normalizes an updated conversation title.
pub(crate) fn validate_updated_title(
    requested: Option<String>,
    existing: String,
) -> Result<String, AppError> {
    match requested {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(AppError::BadRequest(
                    "conversation title must not be empty".into(),
                ));
            }
            Ok(trimmed.to_string())
        }
        None => Ok(existing),
    }
}

/// Normalizes an updated `model_override` field (`Some("")` clears the override).
#[must_use]
pub(crate) fn resolve_updated_model_override(
    requested: Option<String>,
    existing: Option<String>,
) -> Option<String> {
    match requested {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        None => existing,
    }
}

/// Validates that incoming user message content is non-empty after trimming and does not
/// exceed [`MAX_MESSAGE_CONTENT_BYTES`] (256 KiB).
pub fn validate_message_content(content: &str) -> Result<(), AppError> {
    if content.trim().is_empty() {
        return Err(AppError::BadRequest(
            "message content must not be empty".into(),
        ));
    }
    if content.len() > MAX_MESSAGE_CONTENT_BYTES {
        return Err(AppError::BadRequest(format!(
            "message content exceeds {} KiB limit ({} > {MAX_MESSAGE_CONTENT_BYTES} bytes)",
            MAX_MESSAGE_CONTENT_BYTES / 1024,
            content.len()
        )));
    }
    Ok(())
}

/// Clamps message page size to `[1, MAX_MESSAGE_LIMIT]`, defaulting to [`DEFAULT_MESSAGE_LIMIT`].
#[must_use]
pub(crate) fn clamp_message_limit(limit: i64) -> i64 {
    if limit <= 0 {
        DEFAULT_MESSAGE_LIMIT
    } else {
        limit.min(MAX_MESSAGE_LIMIT)
    }
}

/// Detects the built-in high-risk HITL approval command convention (`/approve ...` or `/action ...`).
#[must_use]
pub fn detect_approval_trigger(content: &str) -> Option<ApprovalTrigger> {
    let trimmed = content.trim();
    if let Some(detail) = strip_command_prefix(trimmed, "/approve") {
        let clean = detail.trim();
        let title = if clean.is_empty() {
            "Approval requested".to_string()
        } else {
            truncate_chars(clean, PREVIEW_MAX_CHARS)
        };
        let summary = if clean.is_empty() {
            "User requested a manual human-in-the-loop approval gate.".to_string()
        } else {
            clean.to_string()
        };
        return Some(ApprovalTrigger {
            action_kind: "chat.manual_approval".to_string(),
            title,
            summary,
            risk_level: ApprovalRiskLevel::High,
            payload_json: json!({ "trigger": "/approve", "command": clean }),
        });
    }

    if let Some(detail) = strip_command_prefix(trimmed, "/action") {
        let clean = detail.trim();
        let lower = clean.to_ascii_lowercase();
        let risk_level = if lower.contains("drop")
            || lower.contains("delete")
            || lower.contains("destroy")
            || lower.contains("deploy")
            || lower.contains("prod")
        {
            ApprovalRiskLevel::Critical
        } else {
            ApprovalRiskLevel::High
        };
        let title = if clean.is_empty() {
            "Execute high-risk action".to_string()
        } else {
            format!("Execute action: {}", truncate_chars(clean, 100))
        };
        let summary = if clean.is_empty() {
            "User requested execution of a gated high-risk action.".to_string()
        } else {
            clean.to_string()
        };
        return Some(ApprovalTrigger {
            action_kind: "chat.high_risk_action".to_string(),
            title,
            summary,
            risk_level,
            payload_json: json!({ "trigger": "/action", "command": clean }),
        });
    }

    None
}

/// Detects the built-in agent tool invocation command convention (`/tool <tool_name> [json_args]`).
pub fn detect_tool_command(content: &str) -> Result<Option<ToolInvocation>, AppError> {
    let trimmed = content.trim();
    let Some(rest) = strip_command_prefix(trimmed, "/tool") else {
        return Ok(None);
    };
    let rest = rest.trim();
    if rest.is_empty() {
        return Err(AppError::BadRequest(
            "usage: /tool <tool_name> [json_args]".into(),
        ));
    }
    let (tool_name, args_raw) = match rest.find(char::is_whitespace) {
        Some(idx) => (
            rest.get(..idx).unwrap_or_default().trim(),
            rest.get(idx..).unwrap_or_default().trim(),
        ),
        None => (rest, ""),
    };
    if tool_name.is_empty() {
        return Err(AppError::BadRequest(
            "usage: /tool <tool_name> [json_args]".into(),
        ));
    }
    let arguments = if args_raw.is_empty() {
        json!({})
    } else {
        serde_json::from_str::<Value>(args_raw).map_err(|err| {
            AppError::BadRequest(format!(
                "invalid JSON arguments for /tool {tool_name}: {err}"
            ))
        })?
    };
    Ok(Some(ToolInvocation {
        tool_name: tool_name.to_string(),
        arguments,
    }))
}

fn strip_command_prefix<'a>(text: &'a str, prefix: &str) -> Option<&'a str> {
    if text.len() < prefix.len() {
        return None;
    }
    let head = text.get(..prefix.len())?;
    if !head.eq_ignore_ascii_case(prefix) {
        return None;
    }
    let rest = text.get(prefix.len()..)?;
    if rest.is_empty() || rest.chars().next().is_some_and(char::is_whitespace) {
        Some(rest)
    } else {
        None
    }
}

/// Builds a compact, single-line UTF-8-safe preview suitable for roster snippets and reply quotes.
#[must_use]
pub fn make_preview(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&collapsed, PREVIEW_MAX_CHARS)
}

/// Picks `primary` for the roster preview when non-blank, otherwise falls back to `fallback`.
#[must_use]
pub(crate) fn resolve_preview(primary: &str, fallback: &str) -> String {
    if primary.trim().is_empty() {
        make_preview(fallback)
    } else {
        make_preview(primary)
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

/// Formats referenced knowledge base documents as a system context block for the LLM.
#[must_use]
pub(crate) fn build_citation_system_context(citations: &[ChatCitationContext]) -> String {
    let mut out = String::from(
        "[Referenced Knowledge Base Documents]\nUse the following knowledge base documents as reference context when answering the user's request.\n",
    );
    for item in citations {
        out.push_str(&format!(
            "\n--- Document: {} (id: {}) ---\n{}\n",
            item.citation.title, item.citation.document_id, item.prompt_content
        ));
    }
    out
}

/// Formats verified tool execution outputs as a system context block for `/tool` synthesis turns.
#[must_use]
pub(crate) fn build_tool_system_context(outputs: &[ToolExecutionOutput]) -> String {
    let mut out = String::from(
        "[Agent Tool Execution Results]\nUse the following verified tool execution results as reference context when answering the user's request.\n",
    );
    for item in outputs {
        let result_pretty =
            serde_json::to_string(&item.result_json).unwrap_or_else(|_| "{}".to_string());
        out.push_str(&format!(
            "\n--- Tool: {} (ok: {}, summary: {}) ---\n{}\n",
            item.tool_name, item.ok, item.summary, result_pretty
        ));
    }
    out
}

/// Builds a [`CreateApprovalRequest`] for a write-gated tool invocation.
#[must_use]
pub(crate) fn build_write_tool_approval_request(
    conv: &ConversationSummary,
    assistant_msg_id: MessageId,
    descriptor: &ToolDescriptor,
    tool_call_id: Option<&str>,
    arguments: &Value,
) -> CreateApprovalRequest {
    let mut payload = json!({
        "tool_name": descriptor.name,
        "arguments": arguments,
        "conversation_id": conv.id,
        "assistant_message_id": assistant_msg_id,
        "space_id": conv.space_id,
        "react_suspended": true,
    });
    if let Some(call_id) = tool_call_id
        && let Some(obj) = payload.as_object_mut()
    {
        obj.insert("tool_call_id".to_string(), json!(call_id));
    }
    CreateApprovalRequest {
        space_id: conv.space_id,
        conversation_id: Some(conv.id),
        action_kind: format!("tool.{}", descriptor.name),
        title: format!("Execute tool: {}", descriptor.name),
        summary: format!(
            "Agent requested write tool '{}' ({}) in space {}",
            descriptor.name, descriptor.description, conv.space_id
        ),
        payload_json: Some(payload),
        risk_level: Some(ApprovalRiskLevel::High),
        expires_at: None,
    }
}

/// Builds an L1 HITL [`CreateApprovalRequest`] for `propose_start_work` inside a read-only
/// `/plan` thread so only explicit human approval transitions the finalized plan into execution.
#[must_use]
pub(crate) fn build_plan_proposal_approval_request(
    conv: &ConversationSummary,
    plan_id: uuid::Uuid,
    plan_version: i32,
    proposal_id: uuid::Uuid,
    topic: &str,
    proposed_tasks_json: Value,
) -> CreateApprovalRequest {
    CreateApprovalRequest {
        space_id: conv.space_id,
        conversation_id: Some(conv.id),
        action_kind: APPROVAL_ACTION_PLAN_PROPOSE_START_WORK.to_string(),
        title: format!(
            "启动规划执行（v{plan_version}）：{}",
            truncate_chars(topic, 80)
        ),
        summary: format!(
            "Plan v{plan_version} for '{topic}' is ready. Approving spawns clean execution work tasks seeded strictly with the finalized plan text."
        ),
        payload_json: Some(json!({
            "plan_id": plan_id,
            "plan_version": plan_version,
            "proposal_id": proposal_id,
            "conversation_id": conv.id,
            "space_id": conv.space_id,
            "proposed_tasks": proposed_tasks_json,
        })),
        risk_level: Some(ApprovalRiskLevel::High),
        expires_at: None,
    }
}

/// Builds the `metadata_json` payload for a completed assistant message.
#[must_use]
pub(crate) fn build_completed_metadata(
    usage: &StreamUsage,
    token_usage: &TokenUsage,
    thinking: &str,
    thinking_elapsed_ms: u64,
    citation_dtos: &[DocumentCitation],
    tool_outputs: &[ToolExecutionOutput],
    tool_trace: &[ToolTraceStep],
) -> Value {
    let mut metadata = json!({
        "model": usage.model,
        "prompt_tokens": usage.prompt_tokens,
        "completion_tokens": usage.completion_tokens,
        "total_tokens": token_usage.total_tokens,
        "latency_ms": usage.latency_ms,
    });
    if let Some(obj) = metadata.as_object_mut() {
        if let Some(ctx_win) = token_usage.context_window {
            obj.insert("context_window".to_string(), json!(ctx_win));
        }
        if !thinking.trim().is_empty() {
            obj.insert("thinking".to_string(), json!(thinking));
            obj.insert(
                "thinking_elapsed_ms".to_string(),
                json!(thinking_elapsed_ms),
            );
        }
    }
    attach_optional_context(&mut metadata, citation_dtos, tool_outputs, tool_trace);
    metadata
}

/// Bounds an arbitrary JSON value to at most `max_bytes` of serialized UTF-8 so oversized tool
/// outputs never bloat a single PG17 `messages.metadata_json` row to megabytes.
#[must_use]
pub(crate) fn bound_json_value_for_metadata(val: &Value, max_bytes: usize) -> Value {
    let Ok(serialized) = serde_json::to_string(val) else {
        return json!({ "_truncated": true, "reason": "unserializable_json" });
    };
    if serialized.len() <= max_bytes {
        return val.clone();
    }
    let preview_budget = max_bytes.saturating_sub(256).min(4_096);
    json!({
        "_truncated": true,
        "original_bytes": serialized.len(),
        "preview": truncate_chars(&serialized, preview_budget),
    })
}

fn compact_tool_call_summary(output: &ToolExecutionOutput) -> Value {
    json!({
        "tool_name": output.tool_name,
        "ok": output.ok,
        "summary": truncate_chars(&output.summary, MAX_PERSISTED_TOOL_SUMMARY_CHARS),
    })
}

fn sanitize_tool_output_for_metadata(output: &ToolExecutionOutput) -> ToolExecutionOutput {
    ToolExecutionOutput {
        tool_name: output.tool_name.clone(),
        ok: output.ok,
        summary: truncate_chars(&output.summary, MAX_PERSISTED_TOOL_SUMMARY_CHARS),
        result_json: bound_json_value_for_metadata(
            &output.result_json,
            MAX_PERSISTED_TOOL_OUTPUT_BYTES,
        ),
    }
}

fn sanitize_tool_trace_step_for_metadata(step: &ToolTraceStep) -> ToolTraceStep {
    ToolTraceStep {
        id: step.id.clone(),
        tool_name: step.tool_name.clone(),
        status: step.status.clone(),
        arguments: step
            .arguments
            .as_ref()
            .map(|args| bound_json_value_for_metadata(args, MAX_PERSISTED_TOOL_OUTPUT_BYTES)),
        summary: step
            .summary
            .as_deref()
            .map(|s| truncate_chars(s, MAX_PERSISTED_TOOL_SUMMARY_CHARS)),
        duration_ms: step.duration_ms,
        output: step
            .output
            .as_ref()
            .map(|out| bound_json_value_for_metadata(out, MAX_PERSISTED_TOOL_OUTPUT_BYTES)),
    }
}

fn attach_usage_and_thinking(
    metadata: &mut Value,
    thinking: &str,
    thinking_elapsed_ms: u64,
    usage_opt: Option<&StreamUsage>,
) {
    let Some(obj) = metadata.as_object_mut() else {
        return;
    };
    if let Some(usage) = usage_opt {
        let token_usage = usage.to_token_usage();
        obj.insert("model".to_string(), json!(usage.model));
        obj.insert("prompt_tokens".to_string(), json!(usage.prompt_tokens));
        obj.insert(
            "completion_tokens".to_string(),
            json!(usage.completion_tokens),
        );
        obj.insert("total_tokens".to_string(), json!(token_usage.total_tokens));
        obj.insert("latency_ms".to_string(), json!(usage.latency_ms));
        if let Some(ctx_win) = token_usage.context_window {
            obj.insert("context_window".to_string(), json!(ctx_win));
        }
    }
    if !thinking.trim().is_empty() {
        obj.insert("thinking".to_string(), json!(thinking));
        obj.insert(
            "thinking_elapsed_ms".to_string(),
            json!(thinking_elapsed_ms),
        );
    }
}

/// Builds the `metadata_json` payload for a cancelled assistant message, preserving partial
/// thinking, token usage, citations, tool outputs, and tool trace.
#[must_use]
pub(crate) fn build_cancelled_metadata(
    thinking: &str,
    thinking_elapsed_ms: u64,
    usage: Option<&StreamUsage>,
    citation_dtos: &[DocumentCitation],
    tool_outputs: &[ToolExecutionOutput],
    tool_trace: &[ToolTraceStep],
) -> Value {
    let mut metadata = json!({ "cancelled": true });
    attach_usage_and_thinking(&mut metadata, thinking, thinking_elapsed_ms, usage);
    attach_optional_context(&mut metadata, citation_dtos, tool_outputs, tool_trace);
    metadata
}

/// Builds the `metadata_json` payload for a failed assistant message, preserving partial thinking,
/// token usage, citations, tool outputs, and tool trace.
#[must_use]
pub(crate) fn build_failed_metadata(
    error: &AppError,
    thinking: &str,
    thinking_elapsed_ms: u64,
    usage: Option<&StreamUsage>,
    citation_dtos: &[DocumentCitation],
    tool_outputs: &[ToolExecutionOutput],
    tool_trace: &[ToolTraceStep],
) -> Value {
    let mut metadata = json!({
        "error_code": error.error_code(),
        "error_message": error.to_string(),
    });
    attach_usage_and_thinking(&mut metadata, thinking, thinking_elapsed_ms, usage);
    attach_optional_context(&mut metadata, citation_dtos, tool_outputs, tool_trace);
    metadata
}

/// Builds the `metadata_json` payload for a ReAct turn suspended on a write-tool HITL approval.
#[must_use]
pub(crate) fn build_suspended_metadata(
    approval: &ApprovalSummary,
    descriptor: &ToolDescriptor,
    call: &LlmToolCall,
    citation_dtos: &[DocumentCitation],
    tool_outputs: &[ToolExecutionOutput],
    tool_trace: &[ToolTraceStep],
) -> Value {
    let sanitized_trace: Vec<ToolTraceStep> = tool_trace
        .iter()
        .map(sanitize_tool_trace_step_for_metadata)
        .collect();
    let mut metadata = json!({
        "approval_id": approval.id,
        "action_kind": approval.action_kind,
        "risk_level": approval.risk_level,
        "react_state": "suspended_for_approval",
        "pending_tool_call": {
            "id": call.id,
            "name": descriptor.name,
            "arguments": bound_json_value_for_metadata(&call.arguments, MAX_PERSISTED_TOOL_OUTPUT_BYTES),
        },
        "tool_trace": sanitized_trace,
    });
    attach_optional_context(&mut metadata, citation_dtos, tool_outputs, &[]);
    metadata
}

/// Builds the `metadata_json` payload for a resumed post-approval assistant message.
#[must_use]
pub(crate) fn build_resumed_metadata(
    approval: &ApprovalSummary,
    trace_step: &ToolTraceStep,
    tool_output: Option<&ToolExecutionOutput>,
    usage_opt: Option<&StreamUsage>,
) -> Value {
    let sanitized_step = sanitize_tool_trace_step_for_metadata(trace_step);
    let mut metadata = json!({
        "approval_id": approval.id,
        "approval_status": approval.status,
        "react_state": "resumed_after_approval",
        "tool_trace": [sanitized_step],
    });
    if let Some(output) = tool_output
        && let Some(obj) = metadata.as_object_mut()
    {
        // Full `output` payload is already stored on `tool_trace[0]`; keep compact
        // `tool_calls` entry for backwards compatibility without duplicating large JSON.
        obj.insert(
            "tool_calls".to_string(),
            json!([compact_tool_call_summary(output)]),
        );
    }
    attach_usage_and_thinking(&mut metadata, "", 0, usage_opt);
    metadata
}

fn attach_optional_context(
    metadata: &mut Value,
    citation_dtos: &[DocumentCitation],
    tool_outputs: &[ToolExecutionOutput],
    tool_trace: &[ToolTraceStep],
) {
    let Some(obj) = metadata.as_object_mut() else {
        return;
    };
    if !citation_dtos.is_empty() {
        obj.insert("citations".to_string(), json!(citation_dtos));
    }
    if !tool_trace.is_empty() {
        let sanitized: Vec<ToolTraceStep> = tool_trace
            .iter()
            .map(sanitize_tool_trace_step_for_metadata)
            .collect();
        obj.insert("tool_trace".to_string(), json!(sanitized));
    }
    if !tool_outputs.is_empty() {
        // When `tool_trace` is already present (carrying full sanitized `output`), store compact
        // `{ tool_name, ok, summary }` entries in `tool_calls` to eliminate double full-payload
        // storage while preserving compatibility for readers checking `tool_calls[i].tool_name/ok`.
        let has_trace = !tool_trace.is_empty()
            || obj
                .get("tool_trace")
                .and_then(Value::as_array)
                .is_some_and(|arr| !arr.is_empty());
        if has_trace {
            let compact: Vec<Value> = tool_outputs.iter().map(compact_tool_call_summary).collect();
            obj.insert("tool_calls".to_string(), Value::Array(compact));
        } else {
            let sanitized: Vec<ToolExecutionOutput> = tool_outputs
                .iter()
                .map(sanitize_tool_output_for_metadata)
                .collect();
            obj.insert("tool_calls".to_string(), json!(sanitized));
        }
    }
}

/// Builds the system prompt, deterministic fallback text, and `ToolTraceStep` used when resuming
/// a conversation after an HITL approval decision.
#[must_use]
pub(crate) fn build_resume_plan(
    approval: &ApprovalSummary,
    tool_output: Option<&ToolExecutionOutput>,
) -> (String, String, ToolTraceStep) {
    let tool_name = approval
        .payload_json
        .get("tool_name")
        .and_then(Value::as_str)
        .or_else(|| approval.action_kind.strip_prefix("tool."))
        .unwrap_or(&approval.action_kind)
        .to_string();
    let tool_args = approval.payload_json.get("arguments").cloned();
    let decision_note = normalize_optional_str(approval.decision_note.as_deref());

    if approval.status == ApprovalStatus::Rejected {
        let reason_text = decision_note.unwrap_or("No reason provided.");
        let prompt = format!(
            "[HITL Approval Decision: REJECTED]\nThe reviewer rejected the requested action '{}' (tool: '{}'). Reviewer note: {}.\nThe write tool was NOT executed. Acknowledge the rejection politely and offer alternative next steps.",
            approval.title, tool_name, reason_text
        );
        let fallback = match decision_note {
            Some(note) => format!("审批已拒绝（未执行 `{tool_name}`）：{note}"),
            None => format!("审批已拒绝，未执行 `{tool_name}`。"),
        };
        let step = ToolTraceStep {
            id: approval
                .payload_json
                .get("tool_call_id")
                .and_then(Value::as_str)
                .map(str::to_string),
            tool_name,
            status: "failed".to_string(),
            arguments: tool_args,
            summary: Some(format!("审批已拒绝：{reason_text}")),
            duration_ms: Some(0),
            output: Some(json!({ "rejected": true, "decision_note": decision_note })),
        };
        return (prompt, fallback, step);
    }

    if let Some(output) = tool_output {
        let result_str =
            serde_json::to_string(&output.result_json).unwrap_or_else(|_| "{}".to_string());
        let prompt = format!(
            "[HITL Approval Decision: APPROVED & EXECUTED]\nThe reviewer approved '{}' and tool '{}' finished (ok: {}, summary: {}).\nResult JSON: {}\nProvide a concise, helpful final response confirming the outcome to the user.",
            approval.title, output.tool_name, output.ok, output.summary, result_str
        );
        let fallback = if output.ok {
            format!("已批准并执行 `{}`：{}", output.tool_name, output.summary)
        } else {
            output.summary.clone()
        };
        let step = ToolTraceStep {
            id: approval
                .payload_json
                .get("tool_call_id")
                .and_then(Value::as_str)
                .map(str::to_string),
            tool_name: output.tool_name.clone(),
            status: if output.ok { "completed" } else { "failed" }.to_string(),
            arguments: tool_args,
            summary: Some(output.summary.clone()),
            duration_ms: None,
            output: Some(output.result_json.clone()),
        };
        return (prompt, fallback, step);
    }

    let note_suffix = decision_note
        .map(|n| format!(" Reviewer note: {n}"))
        .unwrap_or_default();
    let prompt = format!(
        "[HITL Approval Decision: APPROVED]\nThe reviewer approved '{}'.{} Provide a concise wrap-up response.",
        approval.title, note_suffix
    );
    let fallback = format!("审批已通过：{}", approval.title);
    let step = ToolTraceStep {
        id: None,
        tool_name,
        status: "completed".to_string(),
        arguments: tool_args,
        summary: Some(format!("审批已通过：{}", approval.title)),
        duration_ms: Some(0),
        output: None,
    };
    (prompt, fallback, step)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn title_and_limit_normalization_helpers_work() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(normalize_create_title(None), DEFAULT_CONVERSATION_TITLE);
        assert_eq!(
            normalize_create_title(Some("   ")),
            DEFAULT_CONVERSATION_TITLE
        );
        assert_eq!(normalize_create_title(Some("  Ops Chat ")), "Ops Chat");

        assert!(validate_updated_title(Some("   ".into()), "Old".into()).is_err());
        assert_eq!(
            validate_updated_title(Some("  New ".into()), "Old".into())?,
            "New"
        );
        assert_eq!(validate_updated_title(None, "Old".into())?, "Old");

        assert_eq!(clamp_message_limit(0), DEFAULT_MESSAGE_LIMIT);
        assert_eq!(clamp_message_limit(-10), DEFAULT_MESSAGE_LIMIT);
        assert_eq!(clamp_message_limit(25), 25);
        assert_eq!(clamp_message_limit(999), MAX_MESSAGE_LIMIT);
        Ok(())
    }

    #[test]
    fn detect_tool_command_parses_optional_json_args() -> Result<(), Box<dyn std::error::Error>> {
        assert!(detect_tool_command("plain message")?.is_none());
        assert!(detect_tool_command("/tool").is_err());
        assert!(detect_tool_command("/tool kb_search {bad json").is_err());

        let no_args = detect_tool_command("/tool kb_list")?.ok_or("expected tool")?;
        assert_eq!(no_args.tool_name, "kb_list");
        assert_eq!(no_args.arguments, json!({}));

        let with_args =
            detect_tool_command(r#"/TOOL kb_search {"query":"rust"}"#)?.ok_or("expected tool")?;
        assert_eq!(with_args.tool_name, "kb_search");
        assert_eq!(with_args.arguments["query"], "rust");
        Ok(())
    }

    #[test]
    fn usage_accumulator_sums_turns_and_tracks_last_model() {
        let mut acc = UsageAccumulator::default();
        acc.record(&StreamUsage {
            prompt_tokens: 10,
            completion_tokens: 5,
            latency_ms: 100,
            model: "gpt-4o-mini".to_string(),
            context_window: Some(128_000),
        });
        acc.record(&StreamUsage {
            prompt_tokens: 20,
            completion_tokens: 15,
            latency_ms: 150,
            model: "gpt-4o".to_string(),
            context_window: Some(200_000),
        });
        let total = acc.into_stream_usage();
        assert_eq!(total.prompt_tokens, 30);
        assert_eq!(total.completion_tokens, 20);
        assert_eq!(total.latency_ms, 250);
        assert_eq!(total.model, "gpt-4o");
        assert_eq!(total.context_window, Some(200_000));
        assert_eq!(total.to_token_usage().total_tokens, 50);
        assert_eq!(total.to_token_usage().context_window, Some(200_000));
    }

    #[test]
    fn pending_approval_message_wraps_tool_name_in_backticks_without_redundancy() {
        let msg = format_pending_approval_message("calendar_create_event");
        assert_eq!(msg, "等待审批确认后继续执行 `calendar_create_event`");
        assert!(!msg.contains("Execute tool:"));
        assert_eq!(msg.matches("calendar_create_event").count(), 1);

        let step = ToolTraceStep::pending_approval(
            "call_1".to_string(),
            "calendar_create_event",
            json!({ "title": "Standup" }),
        );
        assert_eq!(step.summary.as_deref(), Some(msg.as_str()));
    }

    #[test]
    fn metadata_builders_bound_oversized_tool_outputs_and_preserve_partial_state() {
        let huge_payload = json!({ "blob": "x".repeat(128 * 1024) });
        let bounded = bound_json_value_for_metadata(&huge_payload, MAX_PERSISTED_TOOL_OUTPUT_BYTES);
        assert_eq!(bounded["_truncated"], json!(true));
        let encoded = serde_json::to_string(&bounded).unwrap_or_default();
        assert!(
            encoded.len() < MAX_PERSISTED_TOOL_OUTPUT_BYTES,
            "truncated metadata payload must stay bounded, got {} bytes",
            encoded.len()
        );

        let usage = StreamUsage {
            prompt_tokens: 100,
            completion_tokens: 40,
            latency_ms: 250,
            model: "claude-sonnet-4-5".to_string(),
            context_window: Some(200_000),
        };
        let trace = vec![ToolTraceStep::from_output(
            Some("c1".to_string()),
            json!({ "q": "test" }),
            &ToolExecutionOutput {
                tool_name: "kb_search".to_string(),
                ok: true,
                summary: "ok".to_string(),
                result_json: huge_payload,
            },
            15,
        )];
        let cancelled_meta =
            build_cancelled_metadata("thinking partial", 42, Some(&usage), &[], &[], &trace);
        assert_eq!(cancelled_meta["cancelled"], json!(true));
        assert_eq!(cancelled_meta["thinking"], json!("thinking partial"));
        assert_eq!(cancelled_meta["thinking_elapsed_ms"], json!(42));
        assert_eq!(cancelled_meta["model"], json!("claude-sonnet-4-5"));
        assert_eq!(cancelled_meta["context_window"], json!(200_000));
        assert_eq!(
            cancelled_meta["tool_trace"][0]["output"]["_truncated"],
            json!(true)
        );

        let failed_meta = build_failed_metadata(
            &AppError::Internal("upstream timeout".into()),
            "partial thought",
            88,
            Some(&usage),
            &[],
            &[],
            &trace,
        );
        assert_eq!(failed_meta["thinking"], json!("partial thought"));
        assert_eq!(failed_meta["model"], json!("claude-sonnet-4-5"));
        assert_eq!(failed_meta["context_window"], json!(200_000));
        assert_eq!(
            failed_meta["tool_trace"][0]["output"]["_truncated"],
            json!(true)
        );
    }

    #[test]
    fn validate_message_content_enforces_256_kib_ceiling() {
        assert!(validate_message_content("   ").is_err());
        assert!(validate_message_content(&"a".repeat(MAX_MESSAGE_CONTENT_BYTES)).is_ok());
        let oversized = "a".repeat(MAX_MESSAGE_CONTENT_BYTES + 1);
        let err = validate_message_content(&oversized);
        assert!(matches!(err, Err(AppError::BadRequest(_))));
    }

    #[test]
    fn build_completed_metadata_deduplicates_tool_calls_payload_when_tool_trace_present()
    -> Result<(), Box<dyn std::error::Error>> {
        let payload = json!({ "rows": vec!["data-chunk"; 200] });
        let output = ToolExecutionOutput {
            tool_name: "kb_search".to_string(),
            ok: true,
            summary: "Found 200 rows".to_string(),
            result_json: payload.clone(),
        };
        let trace = vec![ToolTraceStep::from_output(
            Some("call-1".to_string()),
            json!({ "q": "pg17" }),
            &output,
            22,
        )];
        let usage = StreamUsage {
            prompt_tokens: 50,
            completion_tokens: 20,
            latency_ms: 100,
            model: "claude-sonnet-4-5".to_string(),
            context_window: Some(200_000),
        };
        let token_usage = usage.to_token_usage();

        let meta = build_completed_metadata(
            &usage,
            &token_usage,
            "",
            0,
            &[],
            std::slice::from_ref(&output),
            &trace,
        );
        // Backwards-compatible summary fields remain on `tool_calls`.
        assert_eq!(meta["tool_calls"][0]["tool_name"], json!("kb_search"));
        assert_eq!(meta["tool_calls"][0]["ok"], json!(true));
        assert_eq!(meta["tool_calls"][0]["summary"], json!("Found 200 rows"));
        // Heavy `result_json` is omitted from `tool_calls` because `tool_trace[0].output` holds it.
        assert!(meta["tool_calls"][0].get("result_json").is_none());
        assert_eq!(meta["tool_trace"][0]["output"], payload);

        let payload_len = serde_json::to_string(&payload)?.len();
        let meta_len = serde_json::to_string(&meta)?.len();
        assert!(
            meta_len < payload_len * 2,
            "deduplicated metadata ({meta_len} bytes) must not store two full copies of payload ({payload_len} bytes)"
        );
        Ok(())
    }
}
