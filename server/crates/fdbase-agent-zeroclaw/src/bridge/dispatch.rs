//! Preflight approval gating, loop-detector refusal, and parallel/sequential
//! tool batch execution for [`super::engine::FdbZeroClawEngine`].

use std::collections::HashMap;
use std::sync::Arc;

use futures_util::stream::{self, StreamExt};
use tokio_util::sync::CancellationToken;

use crate::upstream::loop_detector::{LoopDetectionResult, LoopDetector};

use super::config::AgentRunConfig;
use super::error::AgentResult;
use super::stream::execute_one_tool;
use super::traits::{AgentApprovalHandler, AgentEventSink, AgentToolRegistry};
use super::types::{
    AgentEvent, AgentToolCall, AgentToolExecutionRecord, AgentToolRiskLevel, AgentToolSpec,
    ApprovalDecision, ApprovalRequest, LoopGuardSeverity,
};

/// One planned tool action after RBAC lookup, loop-detector preflight, and HITL approval.
pub(crate) enum PlannedCall {
    Execute {
        call: AgentToolCall,
        spec: AgentToolSpec,
        approved: bool,
    },
    SyntheticError {
        call: AgentToolCall,
        error: String,
        approved: bool,
    },
}

/// Result of preflight approval and loop-detector gating for a step's tool batch.
pub(crate) enum PlanBatchOutcome {
    Ready(Vec<PlannedCall>),
    Suspend {
        request: ApprovalRequest,
        approval_id: Option<String>,
        metadata: Option<serde_json::Value>,
    },
}

/// Runs RBAC lookup, loop-detector preflight, and HITL approval gating over `calls`.
#[allow(clippy::too_many_arguments)] // reason: preflight helper takes turn state references cleanly
pub(crate) async fn plan_tool_batch(
    calls: Vec<AgentToolCall>,
    spec_by_name: &HashMap<String, AgentToolSpec>,
    loop_detector: &LoopDetector,
    approvals: &Arc<dyn AgentApprovalHandler>,
    config: &AgentRunConfig,
    events: &Arc<dyn AgentEventSink>,
    cancel: &CancellationToken,
) -> AgentResult<PlanBatchOutcome> {
    let mut planned = Vec::with_capacity(calls.len());

    for call in calls {
        let Some(spec) = spec_by_name.get(&call.name).cloned() else {
            planned.push(PlannedCall::SyntheticError {
                error: format!("Tool '{}' is not authorized or does not exist.", call.name),
                call,
                approved: false,
            });
            continue;
        };

        if let LoopDetectionResult::Block(msg) =
            loop_detector.check_before_call(&call.name, &call.arguments)
        {
            events
                .emit(AgentEvent::LoopGuardNotice {
                    severity: LoopGuardSeverity::Blocked,
                    message: msg.clone(),
                })
                .await;
            planned.push(PlannedCall::SyntheticError {
                call,
                error: msg,
                approved: false,
            });
            continue;
        }

        let needs_approval = spec.risk_level == AgentToolRiskLevel::WriteRequiresApproval
            || !config.auto_approve_read_only;

        if needs_approval {
            let req = ApprovalRequest {
                session_id: config.session_id.clone(),
                call_id: call.id.clone(),
                tool_name: call.name.clone(),
                description: spec.description.clone(),
                arguments: call.arguments.clone(),
                risk_level: spec.risk_level,
            };
            events
                .emit(AgentEvent::ApprovalRequired {
                    request: req.clone(),
                })
                .await;

            let decision = approvals
                .request_approval(req.clone(), cancel.clone())
                .await?;

            match decision {
                ApprovalDecision::Allow => {
                    planned.push(PlannedCall::Execute {
                        call,
                        spec,
                        approved: true,
                    });
                }
                ApprovalDecision::Deny { reason } => {
                    planned.push(PlannedCall::SyntheticError {
                        call,
                        error: format!("Tool execution denied by approval policy: {reason}"),
                        approved: false,
                    });
                }
                ApprovalDecision::Suspend {
                    approval_id,
                    metadata,
                } => {
                    return Ok(PlanBatchOutcome::Suspend {
                        request: req,
                        approval_id,
                        metadata,
                    });
                }
            }
        } else {
            planned.push(PlannedCall::Execute {
                call,
                spec,
                approved: true,
            });
        }
    }

    Ok(PlanBatchOutcome::Ready(planned))
}

/// Executes a planned batch of tool calls: concurrently (bounded by `max_parallel_tools`)
/// when all calls are `ReadOnly` and `parallel_tool_calls` is enabled; sequentially otherwise.
///
/// Returns `None` if cancelled mid-batch in sequential mode.
pub(crate) async fn execute_tool_batch(
    planned: Vec<PlannedCall>,
    tools: &Arc<dyn AgentToolRegistry>,
    events: &Arc<dyn AgentEventSink>,
    parallel_tool_calls: bool,
    max_parallel_tools: usize,
    cancel: &CancellationToken,
) -> Option<Vec<AgentToolExecutionRecord>> {
    let all_read_only = planned.iter().all(|p| match p {
        PlannedCall::Execute { spec, .. } => spec.risk_level == AgentToolRiskLevel::ReadOnly,
        PlannedCall::SyntheticError { .. } => true,
    });
    let can_parallel = parallel_tool_calls && all_read_only && planned.len() > 1;

    if can_parallel {
        let max_conc = max_parallel_tools.max(1);
        let tools_ref = Arc::clone(tools);
        let events_ref = Arc::clone(events);
        let cancel_ref = cancel.clone();

        let indexed: Vec<(usize, PlannedCall)> = planned.into_iter().enumerate().collect();
        let mut completed: Vec<(usize, AgentToolExecutionRecord)> = stream::iter(indexed)
            .map(|(idx, item)| {
                let tools_c = Arc::clone(&tools_ref);
                let events_c = Arc::clone(&events_ref);
                let cancel_c = cancel_ref.clone();
                async move {
                    let rec = execute_planned_item(item, &tools_c, &events_c, cancel_c).await;
                    (idx, rec)
                }
            })
            .buffer_unordered(max_conc)
            .collect()
            .await;
        completed.sort_by_key(|(idx, _)| *idx);
        return Some(completed.into_iter().map(|(_, rec)| rec).collect());
    }

    let mut out = Vec::with_capacity(planned.len());
    for item in planned {
        if cancel.is_cancelled() {
            return None;
        }
        let rec = execute_planned_item(item, tools, events, cancel.clone()).await;
        out.push(rec);
    }
    Some(out)
}

async fn execute_planned_item(
    item: PlannedCall,
    tools: &Arc<dyn AgentToolRegistry>,
    events: &Arc<dyn AgentEventSink>,
    cancel: CancellationToken,
) -> AgentToolExecutionRecord {
    match item {
        PlannedCall::Execute {
            call,
            spec,
            approved,
        } => execute_one_tool(tools, events, call, spec.risk_level, approved, cancel).await,
        PlannedCall::SyntheticError {
            call,
            error,
            approved,
        } => {
            let rec = AgentToolExecutionRecord {
                call_id: call.id,
                tool_name: call.name,
                arguments: call.arguments,
                output: error,
                success: false,
                duration_ms: 0,
                metadata: None,
                approved,
            };
            events
                .emit(AgentEvent::ToolCompleted {
                    record: rec.clone(),
                })
                .await;
            rec
        }
    }
}
