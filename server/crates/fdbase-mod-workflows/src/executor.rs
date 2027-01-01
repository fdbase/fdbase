//! Pluggable L1 bridge executor trait for side-effecting workflow steps
//! (`WriteAction`, `Notify`, `ToolCall`, `AiPrompt`, `HttpRequest`, `Delay`).
//!
//! `fdbase-mod-workflows` remains strictly isolated at L3 (`no-cross-mod-dep`): pure
//! deterministic steps (`Compute`, `Condition`) execute directly inside this crate, while
//! side-effecting steps delegate to an injected [`WorkflowStepExecutor`].

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;

use fdbase_proto::dto::workflows::WorkflowStepSpec;
use fdbase_proto::{
    AppError, OrgId, Principal, SpaceId, UserId, WorkflowId, WorkflowRunId, WorkflowStepKind,
    WorkflowStepRunId,
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

/// Pinned boxed future returned by [`WorkflowStepExecutor::execute_step`].
pub type WorkflowStepFuture<'a> =
    Pin<Box<dyn Future<Output = Result<Value, AppError>> + Send + 'a>>;

/// Full execution context passed to [`WorkflowStepExecutor::execute_step`].
#[derive(Debug, Clone)]
pub struct WorkflowStepExecContext {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub workflow_id: WorkflowId,
    pub run_id: WorkflowRunId,
    pub step_run_id: WorkflowStepRunId,
    pub step: WorkflowStepSpec,
    /// Template-resolved copy of `step.config_json` using `run_input` and `prior_outputs`.
    pub resolved_config: Value,
    /// Original run input JSON.
    pub run_input: Value,
    /// Persisted outputs of all previously succeeded steps in this run.
    pub prior_outputs: HashMap<String, Value>,
    /// Authenticated principal triggering or resuming the run, if available.
    pub principal: Option<Principal>,
    /// Populated when this step is executing immediately after HITL approval.
    pub approved_by: Option<UserId>,
    /// Optional approver note supplied when approving a HITL gate.
    pub approval_note: Option<String>,
    /// Structured cancellation token propagated from server shutdown / request cancellation.
    pub cancel: CancellationToken,
}

/// Pluggable executor trait implemented in L1 (`fdbase-server`) to run side-effecting
/// workflow steps against real kernel tools, notifications, LLMs, HTTP endpoints, and delays.
pub trait WorkflowStepExecutor: Send + Sync {
    fn execute_step<'a>(&'a self, ctx: WorkflowStepExecContext) -> WorkflowStepFuture<'a>;
}

/// Deterministic no-op fallback executor used in standalone unit tests and when no L1
/// bridge executor has been attached yet.
#[derive(Debug, Default, Clone, Copy)]
pub struct DefaultNoopExecutor;

impl WorkflowStepExecutor for DefaultNoopExecutor {
    fn execute_step<'a>(&'a self, ctx: WorkflowStepExecContext) -> WorkflowStepFuture<'a> {
        Box::pin(async move {
            let cfg = &ctx.resolved_config;
            let output = match ctx.step.kind {
                WorkflowStepKind::WriteAction => {
                    let action = cfg
                        .get("action")
                        .and_then(Value::as_str)
                        .unwrap_or("write_action")
                        .trim()
                        .to_string();
                    let payload = cfg.get("payload").cloned().unwrap_or_else(|| cfg.clone());
                    json!({
                        "executed": true,
                        "action": action,
                        "payload": payload,
                    })
                }
                WorkflowStepKind::Notify => {
                    let channel = cfg
                        .get("channel")
                        .and_then(Value::as_str)
                        .unwrap_or("in_app")
                        .trim()
                        .to_string();
                    let message = cfg
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or(&ctx.step.name)
                        .to_string();
                    json!({
                        "delivered": true,
                        "channel": channel,
                        "message": message,
                    })
                }
                WorkflowStepKind::ToolCall => {
                    let tool = cfg
                        .get("tool")
                        .or_else(|| cfg.get("tool_name"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    let arguments = cfg
                        .get("arguments")
                        .or_else(|| cfg.get("args"))
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    json!({
                        "executed": true,
                        "tool": tool,
                        "arguments": arguments,
                        "noop": true,
                    })
                }
                WorkflowStepKind::AiPrompt => {
                    let prompt = cfg
                        .get("prompt")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    json!({
                        "executed": true,
                        "prompt": prompt,
                        "response": "",
                        "noop": true,
                    })
                }
                WorkflowStepKind::HttpRequest => {
                    let method = cfg
                        .get("method")
                        .and_then(Value::as_str)
                        .unwrap_or("GET")
                        .to_ascii_uppercase();
                    let url = cfg
                        .get("url")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    json!({
                        "executed": true,
                        "method": method,
                        "url": url,
                        "status": 200,
                        "noop": true,
                    })
                }
                WorkflowStepKind::Delay => {
                    let seconds = cfg
                        .get("seconds")
                        .or_else(|| cfg.get("duration_secs"))
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    json!({
                        "delayed": true,
                        "seconds": seconds,
                        "noop": true,
                    })
                }
                WorkflowStepKind::Compute | WorkflowStepKind::Condition => {
                    return Err(AppError::Internal(format!(
                        "pure step kind '{}' should not be routed to WorkflowStepExecutor",
                        ctx.step.kind
                    )));
                }
            };
            Ok(output)
        })
    }
}
