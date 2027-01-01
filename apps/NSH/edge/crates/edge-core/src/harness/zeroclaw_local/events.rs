//! Slot 4 (`LocalHitlApprovalHandler` + `LocalHarnessEventSink`) bridging ZeroClaw HITL
//! approvals and event streams into `edge-core`'s `RunRaceStateMachine` and `LocalHarnessEvent`.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

use fdbase_agent_zeroclaw::{
    AgentApprovalHandler, AgentBoxFuture, AgentError, AgentEvent, AgentEventSink, AgentResult,
    AgentUsage, ApprovalDecision, ApprovalRequest,
};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::folder_trust::{FolderTrustStore, PermissionRuleKind, extract_safe_shell_prefix};
use crate::harness::types::{
    EffectiveExecutionPolicy, LocalHarnessEvent, LocalHarnessEventPayload, LocalHarnessUsage,
    PermissionDecision, PermissionOption, RunRaceStateMachine,
};

use super::sandbox::LocalDiffPatch;

/// Slot 4a (`AgentApprovalHandler`): bridges ZeroClaw HITL approval requests into
/// `RunRaceStateMachine`, enforces [`EffectiveExecutionPolicy`] (`Plan`/`Ask`/`Guarded`/`Auto`),
/// evaluates and persists workspace allowlist rules in [`FolderTrustStore`], and injects user
/// denial notes into the next-turn tool result context (`ZC-12`).
pub struct LocalHitlApprovalHandler {
    run_id: String,
    server_id: Option<String>,
    conversation_id: Option<String>,
    state_machine: Arc<Mutex<RunRaceStateMachine>>,
    event_tx: mpsc::Sender<LocalHarnessEvent>,
    session_approved_tools: Mutex<HashSet<String>>,
    policy: EffectiveExecutionPolicy,
    trust_store: Option<Arc<FolderTrustStore>>,
    workspace_cwd: Option<PathBuf>,
}

impl LocalHitlApprovalHandler {
    pub fn new(
        run_id: String,
        server_id: Option<String>,
        conversation_id: Option<String>,
        state_machine: Arc<Mutex<RunRaceStateMachine>>,
        event_tx: mpsc::Sender<LocalHarnessEvent>,
    ) -> Self {
        Self::new_with_policy(
            run_id,
            server_id,
            conversation_id,
            state_machine,
            event_tx,
            EffectiveExecutionPolicy::default(),
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new_with_policy(
        run_id: String,
        server_id: Option<String>,
        conversation_id: Option<String>,
        state_machine: Arc<Mutex<RunRaceStateMachine>>,
        event_tx: mpsc::Sender<LocalHarnessEvent>,
        policy: EffectiveExecutionPolicy,
        trust_store: Option<Arc<FolderTrustStore>>,
        workspace_cwd: Option<PathBuf>,
    ) -> Self {
        Self {
            run_id,
            server_id,
            conversation_id,
            state_machine,
            event_tx,
            session_approved_tools: Mutex::new(HashSet::new()),
            policy,
            trust_store,
            workspace_cwd,
        }
    }

    fn persist_workspace_allowlist(&self, request: &ApprovalRequest) {
        let (Some(store), Some(cwd)) = (&self.trust_store, &self.workspace_cwd) else {
            return;
        };
        if request.tool_name == "run_shell" {
            if let Some(cmd) = request.arguments.get("command").and_then(|v| v.as_str())
                && let Some(prefix) = extract_safe_shell_prefix(cmd)
            {
                let _ = store.add_permission_rule(
                    cwd,
                    PermissionRuleKind::ShellPrefix,
                    &prefix,
                    Some("Approved via HITL allow_workspace".to_string()),
                );
            }
            return;
        }
        let kind = if request.tool_name.starts_with("mcp:") {
            PermissionRuleKind::McpTool
        } else {
            PermissionRuleKind::Tool
        };
        let _ = store.add_permission_rule(
            cwd,
            kind,
            &request.tool_name,
            Some("Approved via HITL allow_workspace".to_string()),
        );
    }
}

impl AgentApprovalHandler for LocalHitlApprovalHandler {
    fn request_approval<'a>(
        &'a self,
        request: ApprovalRequest,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ApprovalDecision>> {
        Box::pin(async move {
            // 1. Plan mode strictly forbids mutating tools & shell without cancelling sibling
            // read-only tool calls in the same turn (relaxed execution policy, ZC-12).
            if self.policy.is_plan_only() {
                return Ok(ApprovalDecision::Deny {
                    reason: format!(
                        "Blocked by Plan (read-only) mode: tool '{}' cannot modify files or execute commands. Continue planning with read-only tools.",
                        request.tool_name
                    ),
                });
            }

            // 2. Auto mode auto-approves within FolderTrustStore & OS sandbox boundaries.
            if self.policy.auto_approves_writes() {
                return Ok(ApprovalDecision::Allow);
            }

            // 3. Session-level approval cache.
            if self
                .session_approved_tools
                .lock()
                .await
                .contains(&request.tool_name)
            {
                return Ok(ApprovalDecision::Allow);
            }

            // 4. Persisted workspace allowlist rules (`permission-rules.json`).
            if let (Some(store), Some(cwd)) = (&self.trust_store, &self.workspace_cwd)
                && store.matches_permission_rule(cwd, &request.tool_name, &request.arguments)
            {
                return Ok(ApprovalDecision::Allow);
            }

            let request_id = format!("perm-{}", Uuid::new_v4().simple());
            let (tx, rx) = oneshot::channel::<PermissionDecision>();
            let event = {
                let mut sm = self.state_machine.lock().await;
                let ok = sm.register_permission(
                    request_id.clone(),
                    Box::new(move |decision| {
                        let _ = tx.send(decision);
                    }),
                );
                if ok {
                    let seq = sm.next_seq();
                    Some(LocalHarnessEvent::new(
                        self.run_id.clone(),
                        self.server_id.clone(),
                        self.conversation_id.clone(),
                        seq,
                        LocalHarnessEventPayload::PermissionRequest {
                            request_id: request_id.clone(),
                            tool_name: request.tool_name.clone(),
                            title: Some(format!("Approve local tool '{}'", request.tool_name)),
                            description: Some(request.description.clone()),
                            input: Some(request.arguments.clone()),
                            options: vec![
                                PermissionOption {
                                    option_id: "allow_once".to_string(),
                                    label: "Allow once".to_string(),
                                    kind: Some("allow_once".to_string()),
                                },
                                PermissionOption {
                                    option_id: "allow_session".to_string(),
                                    label: "Allow for session".to_string(),
                                    kind: Some("allow_always".to_string()),
                                },
                                PermissionOption {
                                    option_id: "allow_workspace".to_string(),
                                    label: "Always allow in workspace".to_string(),
                                    kind: Some("allow_workspace".to_string()),
                                },
                                PermissionOption {
                                    option_id: "deny".to_string(),
                                    label: "Deny".to_string(),
                                    kind: Some("reject_once".to_string()),
                                },
                            ],
                            raw_kind: Some("write_requires_approval".to_string()),
                        },
                    ))
                } else {
                    None
                }
            };

            let Some(ev) = event else {
                return Err(AgentError::Cancelled);
            };
            let _ = self.event_tx.send(ev).await;

            let decision = tokio::select! {
                _ = cancel.cancelled() => return Err(AgentError::Cancelled),
                res = rx => match res {
                    Ok(d) => d,
                    Err(_) => return Err(AgentError::Cancelled),
                },
            };

            if decision.behavior.eq_ignore_ascii_case("allow") {
                let workspace_scope = decision
                    .scope
                    .as_deref()
                    .is_some_and(|s| s.eq_ignore_ascii_case("workspace"))
                    || decision
                        .option_id
                        .as_deref()
                        .is_some_and(|s| s == "allow_workspace");
                let session_scope = workspace_scope
                    || decision
                        .scope
                        .as_deref()
                        .is_some_and(|s| s.eq_ignore_ascii_case("session"))
                    || decision
                        .option_id
                        .as_deref()
                        .is_some_and(|s| s == "allow_session");
                if workspace_scope {
                    self.persist_workspace_allowlist(&request);
                }
                if session_scope {
                    self.session_approved_tools
                        .lock()
                        .await
                        .insert(request.tool_name);
                }
                Ok(ApprovalDecision::Allow)
            } else {
                let user_note = decision
                    .reason
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
                let formatted_reason = match user_note {
                    Some(note) => format!(
                        "User denied tool '{}': {note}. Incorporate this feedback into your next step.",
                        request.tool_name
                    ),
                    None => format!("User denied tool '{}'", request.tool_name),
                };
                Ok(ApprovalDecision::Deny {
                    reason: formatted_reason,
                })
            }
        })
    }
}

/// Slot 4b (`AgentEventSink`): normalizes `fdbase-agent-zeroclaw::AgentEvent`
/// stream into `LocalHarnessEvent` (including synthesized `DiffPatch` extraction).
pub struct LocalHarnessEventSink {
    run_id: String,
    server_id: Option<String>,
    conversation_id: Option<String>,
    billing_mode: String,
    state_machine: Arc<Mutex<RunRaceStateMachine>>,
    event_tx: mpsc::Sender<LocalHarnessEvent>,
}

impl LocalHarnessEventSink {
    pub fn new(
        run_id: String,
        server_id: Option<String>,
        conversation_id: Option<String>,
        billing_mode: String,
        state_machine: Arc<Mutex<RunRaceStateMachine>>,
        event_tx: mpsc::Sender<LocalHarnessEvent>,
    ) -> Self {
        Self {
            run_id,
            server_id,
            conversation_id,
            billing_mode,
            state_machine,
            event_tx,
        }
    }

    async fn send_payload(&self, payload: LocalHarnessEventPayload) {
        let seq = self.state_machine.lock().await.next_seq();
        let _ = self
            .event_tx
            .send(LocalHarnessEvent::new(
                self.run_id.clone(),
                self.server_id.clone(),
                self.conversation_id.clone(),
                seq,
                payload,
            ))
            .await;
    }
}

impl AgentEventSink for LocalHarnessEventSink {
    fn emit<'a>(&'a self, event: AgentEvent) -> AgentBoxFuture<'a, ()> {
        Box::pin(async move {
            match event {
                AgentEvent::TextDelta { text } => {
                    if !text.is_empty() {
                        self.send_payload(LocalHarnessEventPayload::TextDelta {
                            text,
                            message_id: None,
                        })
                        .await;
                    }
                }
                AgentEvent::ThinkingDelta { text } => {
                    if !text.is_empty() {
                        self.send_payload(LocalHarnessEventPayload::ThinkingDelta {
                            text,
                            message_id: None,
                        })
                        .await;
                    }
                }
                AgentEvent::ToolStarted {
                    call_id,
                    tool_name,
                    arguments,
                    ..
                } => {
                    self.send_payload(LocalHarnessEventPayload::ToolCall {
                        tool_call_id: call_id,
                        tool_name,
                        input: Some(arguments),
                        status: Some("running".to_string()),
                    })
                    .await;
                }
                AgentEvent::ToolCompleted { record } => {
                    if let Some(patch_val) =
                        record.metadata.as_ref().and_then(|m| m.get("diffPatch"))
                        && let Ok(patch) =
                            serde_json::from_value::<LocalDiffPatch>(patch_val.clone())
                    {
                        self.send_payload(LocalHarnessEventPayload::DiffPatch {
                            path: patch.path,
                            diff: patch.diff,
                            worktree_id: None,
                            language: patch.language,
                        })
                        .await;
                    }

                    let parsed_output = serde_json::from_str::<serde_json::Value>(&record.output)
                        .unwrap_or_else(|_| {
                            if !record.approved && !record.success {
                                serde_json::json!({
                                    "error": record.output,
                                    "denied": true,
                                })
                            } else {
                                serde_json::json!({ "output": record.output })
                            }
                        });
                    self.send_payload(LocalHarnessEventPayload::ToolResult {
                        tool_call_id: record.call_id,
                        tool_name: Some(record.tool_name),
                        output: Some(parsed_output),
                        is_error: Some(!record.success),
                    })
                    .await;
                }
                AgentEvent::Usage { usage } => {
                    self.send_payload(LocalHarnessEventPayload::Usage {
                        usage: agent_usage_to_local(&usage),
                        billing_mode: Some(self.billing_mode.clone()),
                    })
                    .await;
                }
                // PermissionRequest is emitted by `LocalHitlApprovalHandler` with the
                // registered CAS `request_id`; terminal `Done` is emitted after `run_turn`.
                AgentEvent::ApprovalRequired { .. }
                | AgentEvent::CompactionNotice { .. }
                | AgentEvent::LoopGuardNotice { .. }
                | AgentEvent::SopStepChanged { .. }
                | AgentEvent::Finished { .. } => {}
            }
        })
    }
}

pub(super) fn agent_usage_to_local(u: &AgentUsage) -> LocalHarnessUsage {
    LocalHarnessUsage {
        input_tokens: Some(u.prompt_tokens),
        output_tokens: Some(u.completion_tokens),
        cache_read_tokens: None,
        cache_write_tokens: None,
    }
}
