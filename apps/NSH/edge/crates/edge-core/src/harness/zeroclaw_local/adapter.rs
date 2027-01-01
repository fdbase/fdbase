//! `ZeroClawLocalAdapter` wiring `fdbase-agent-zeroclaw::FdbZeroClawEngine` into
//! `edge-core`'s local harness runtime.

use std::sync::Arc;
use std::time::Duration;

use fdbase_agent_zeroclaw::{
    AgentApprovalHandler, AgentError, AgentEventSink, AgentFinishReason, AgentMemoryProvider,
    AgentModelProvider, AgentResult, AgentRunConfig, AgentToolRegistry, AgentTurnOutcome,
    FdbZeroClawEngine,
};
use tokio::sync::{Mutex, mpsc};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::error::EdgeResult;
use crate::folder_trust::FolderTrustStore;
use crate::harness::types::{
    AdapterStartContext, LocalHarnessEvent, LocalHarnessEventPayload, LocalHarnessProtocol,
    LocalHarnessSession, ManagedProcess, RunRaceStateMachine,
};
use crate::permission_rules::PermissionRulesStore;

use super::events::agent_usage_to_local;
pub use super::events::{LocalHarnessEventSink, LocalHitlApprovalHandler};
use super::memory::resolve_space_memory_provider_with_mcp;
use super::plan_policy::{
    is_plan_read_only_requested, parse_bot_local_projects, validate_bot_local_project_access,
};
use super::provider::{EdgeHttpModelProvider, EdgeLlmConfig};
use super::sandbox::LocalWorkspaceSandbox;
use super::tools::LocalWorkspaceToolRegistry;

/// System prompt used for built-in local Coding Agent sessions.
const LOCAL_ZEROCLAW_SYSTEM_PROMPT: &str = "You are ZeroClaw, FDBase's built-in pure-Rust local coding agent. \
Operate strictly inside the sandboxed workspace using the provided tools (`file_read`, `file_search`, \
`grep_files`, `file_edit`, `file_write`, `run_shell`). Prefer reading and searching before editing.";

/// System prompt used for read-only `/plan` local research threads where write tools are physically absent.
const LOCAL_ZEROCLAW_PLAN_SYSTEM_PROMPT: &str = "You are ZeroClaw running in strict read-only /plan mode. \
Only inspection tools (`file_read`, `file_search`, `grep_files`) exist. Do not attempt to edit files or run shell commands; \
research the codebase and produce a concise, actionable plan.";

fn finish_reason_to_str(reason: AgentFinishReason) -> &'static str {
    match reason {
        AgentFinishReason::Completed => "end_turn",
        AgentFinishReason::MaxStepsReached => "max_steps",
        AgentFinishReason::LoopBroken => "loop_broken",
        AgentFinishReason::BudgetExhausted => "budget_exhausted",
        AgentFinishReason::SuspendedForApproval => "suspended_for_approval",
        AgentFinishReason::Cancelled => "cancelled",
    }
}

/// Built-in zero-external-binary local Coding Agent adapter (`LocalHarnessProtocol::ZeroClawBuiltin`)
/// powered by `fdbase-agent-zeroclaw::FdbZeroClawEngine`.
pub struct ZeroClawLocalAdapter;

impl ZeroClawLocalAdapter {
    pub const PROTOCOL: LocalHarnessProtocol = LocalHarnessProtocol::ZeroClawBuiltin;
    pub const DEFAULT_MAX_STEPS: usize = 24;

    /// Starts an in-process sandboxed ZeroClaw local session using the configured pure-Rust
    /// `rustls/ring` HTTP LLM provider bridge and Space `MemoryHub` (when bound in `ctx.env`
    /// or `ctx.request.memory_hub_mcp`).
    pub async fn start(ctx: AdapterStartContext) -> EdgeResult<LocalHarnessSession> {
        Self::start_with_trust_and_rules(ctx, None, None).await
    }

    /// Starts an in-process sandboxed ZeroClaw local session with injected `FolderTrustStore`
    /// (`ReadOnly` hard-blocks writes) and workspace `PermissionRulesStore`.
    pub async fn start_with_trust_and_rules(
        ctx: AdapterStartContext,
        trust_store: Option<Arc<FolderTrustStore>>,
        permission_rules: Option<Arc<PermissionRulesStore>>,
    ) -> EdgeResult<LocalHarnessSession> {
        let mut llm_config = EdgeLlmConfig::resolve(ctx.request.model.as_deref(), &ctx.env)?;
        llm_config.reasoning_effort = ctx.request.reasoning_effort.clone();
        let billing_mode = llm_config.billing_mode.to_string();
        let provider: Arc<dyn AgentModelProvider> =
            Arc::new(EdgeHttpModelProvider::new(llm_config)?);
        let memory =
            resolve_space_memory_provider_with_mcp(&ctx.env, ctx.request.memory_hub_mcp.as_ref());
        Self::start_with_provider_memory_and_rules(
            ctx,
            provider,
            memory,
            billing_mode,
            trust_store,
            permission_rules,
        )
        .await
    }

    /// Starts an in-process sandboxed ZeroClaw local session with an injected
    /// `AgentModelProvider` and optional `FolderTrustStore` (resolves Space `MemoryHub` from
    /// `ctx.env` or `ctx.request.memory_hub_mcp`).
    pub async fn start_with_provider(
        ctx: AdapterStartContext,
        provider: Arc<dyn AgentModelProvider>,
        billing_mode: String,
        trust_store: Option<Arc<FolderTrustStore>>,
    ) -> EdgeResult<LocalHarnessSession> {
        let memory =
            resolve_space_memory_provider_with_mcp(&ctx.env, ctx.request.memory_hub_mcp.as_ref());
        Self::start_with_provider_memory_and_rules(
            ctx,
            provider,
            memory,
            billing_mode,
            trust_store,
            None,
        )
        .await
    }

    /// Starts an in-process sandboxed ZeroClaw local session with explicit `AgentModelProvider`
    /// and `AgentMemoryProvider` instances (enables deterministic testing and session sharing).
    pub async fn start_with_provider_and_memory(
        ctx: AdapterStartContext,
        provider: Arc<dyn AgentModelProvider>,
        memory: Arc<dyn AgentMemoryProvider>,
        billing_mode: String,
        trust_store: Option<Arc<FolderTrustStore>>,
    ) -> EdgeResult<LocalHarnessSession> {
        Self::start_with_provider_memory_and_rules(
            ctx,
            provider,
            memory,
            billing_mode,
            trust_store,
            None,
        )
        .await
    }

    /// Starts an in-process sandboxed ZeroClaw local session with explicit provider, memory,
    /// `FolderTrustStore`, and workspace `PermissionRulesStore`.
    pub async fn start_with_provider_memory_and_rules(
        ctx: AdapterStartContext,
        provider: Arc<dyn AgentModelProvider>,
        memory: Arc<dyn AgentMemoryProvider>,
        billing_mode: String,
        trust_store: Option<Arc<FolderTrustStore>>,
        permission_rules: Option<Arc<PermissionRulesStore>>,
    ) -> EdgeResult<LocalHarnessSession> {
        let read_only_plan = ctx.request.plan_mode || is_plan_read_only_requested(&ctx.env);
        if let Some(projects) = parse_bot_local_projects(&ctx.env)? {
            validate_bot_local_project_access(
                &ctx.resolved_cwd,
                &projects,
                trust_store.as_deref(),
                !read_only_plan,
            )?;
        }
        let permission_mode = ctx.request.permission_mode;
        let workspace_root = ctx.resolved_cwd.clone();
        let sandbox = Arc::new(LocalWorkspaceSandbox::open_with_mode(
            &ctx.resolved_cwd.to_string_lossy(),
            &ctx.allowed_roots,
            trust_store,
            ctx.home_dir.clone(),
            &ctx.env,
            ctx.kill_grace,
            read_only_plan,
        )?);
        let tool_registry: Arc<dyn AgentToolRegistry> = Arc::new(
            LocalWorkspaceToolRegistry::new_with_plan_mode(sandbox, read_only_plan),
        );

        let state_machine = Arc::new(Mutex::new(RunRaceStateMachine::new()));
        state_machine.lock().await.mark_starting()?;

        let cancel_token = CancellationToken::new();
        let done_token = CancellationToken::new();
        let process = ManagedProcess::in_process_handle(cancel_token.clone(), done_token.clone());

        let (steer_tx, mut steer_rx) = mpsc::channel::<(String, String)>(16);
        let (cancel_tx, mut cancel_rx) = mpsc::channel::<String>(4);

        let sm_steer = state_machine.clone();
        let done_steer = done_token.clone();
        tokio::spawn(async move {
            loop {
                let maybe_item = tokio::select! {
                    _ = done_steer.cancelled() => None,
                    item = steer_rx.recv() => item,
                };
                let Some((prompt, mode)) = maybe_item else {
                    break;
                };
                let _ = sm_steer.lock().await.prepare_steer(prompt, mode);
            }
        });

        let sm_cancel = state_machine.clone();
        let cancel_for_rx = cancel_token.clone();
        let done_cancel = done_token.clone();
        tokio::spawn(async move {
            let maybe_reason = tokio::select! {
                _ = done_cancel.cancelled() => None,
                r = cancel_rx.recv() => r,
            };
            if let Some(reason) = maybe_reason {
                let _ = sm_cancel.lock().await.begin_cancel(&reason);
                cancel_for_rx.cancel();
            }
        });

        state_machine.lock().await.mark_running();

        let run_id = ctx.request.run_id.clone();
        let run_id_loop = run_id.clone();
        let engine_name = ctx.request.engine.clone();
        let server_id = ctx.request.server_id.clone();
        let conversation_id = ctx.request.conversation_id.clone();
        let initial_prompt = ctx.request.prompt.clone();
        let external_session_id = ctx
            .request
            .external_session_id
            .clone()
            .unwrap_or_else(|| format!("zc-{}", Uuid::new_v4().simple()));
        let timeout_ms = ctx.request.timeout_ms;

        let sm_loop = state_machine.clone();
        let event_tx = ctx.event_tx.clone();
        let cancel_loop = cancel_token.clone();
        let done_loop = done_token.clone();

        let exit_handle = tokio::spawn(async move {
            let approvals: Arc<dyn AgentApprovalHandler> =
                Arc::new(LocalHitlApprovalHandler::with_policy(
                    run_id_loop.clone(),
                    server_id.clone(),
                    conversation_id.clone(),
                    sm_loop.clone(),
                    event_tx.clone(),
                    Some(workspace_root),
                    permission_mode,
                    permission_rules,
                ));
            let event_sink: Arc<dyn AgentEventSink> = Arc::new(LocalHarnessEventSink::new(
                run_id_loop.clone(),
                server_id.clone(),
                conversation_id.clone(),
                billing_mode.clone(),
                sm_loop.clone(),
                event_tx.clone(),
            ));

            let engine = FdbZeroClawEngine::new(provider, tool_registry)
                .with_memory(memory)
                .with_approvals(approvals);

            let system_prompt = if read_only_plan {
                LOCAL_ZEROCLAW_PLAN_SYSTEM_PROMPT.to_string()
            } else {
                LOCAL_ZEROCLAW_SYSTEM_PROMPT.to_string()
            };

            let run_cfg = AgentRunConfig {
                session_id: Some(external_session_id.clone()),
                system_prompt: Some(system_prompt),
                max_steps: Self::DEFAULT_MAX_STEPS,
                parallel_tool_calls: true,
                auto_approve_read_only: true,
                turn_timeout: timeout_ms.map(|ms| Duration::from_millis(ms.max(50))),
                ..Default::default()
            };

            let turn_res = engine
                .run_turn(
                    Some(initial_prompt),
                    run_cfg,
                    event_sink,
                    cancel_loop.clone(),
                )
                .await;

            let terminal_event = build_terminal_event(
                &sm_loop,
                turn_res,
                &run_id_loop,
                &server_id,
                &conversation_id,
                &external_session_id,
                billing_mode,
            )
            .await;

            if let Some(ev) = terminal_event {
                let _ = event_tx.send(ev).await;
            }
            done_loop.cancel();
        });

        Ok(LocalHarnessSession {
            run_id,
            engine: engine_name,
            protocol: Self::PROTOCOL,
            pid: None,
            state_machine,
            process,
            steer_tx,
            cancel_tx,
            control_tx: None,
            exit_handle: Mutex::new(Some(exit_handle)),
        })
    }
}

async fn build_terminal_event(
    sm_loop: &Arc<Mutex<RunRaceStateMachine>>,
    turn_res: AgentResult<AgentTurnOutcome>,
    run_id: &str,
    server_id: &Option<String>,
    conversation_id: &Option<String>,
    external_session_id: &str,
    billing_mode: String,
) -> Option<LocalHarnessEvent> {
    let mut sm = sm_loop.lock().await;
    match turn_res {
        Ok(AgentTurnOutcome::Completed {
            text,
            finish_reason,
            usage,
            ..
        }) => {
            if sm.mark_completed() {
                let seq = sm.next_seq();
                Some(LocalHarnessEvent::new(
                    run_id.to_string(),
                    server_id.clone(),
                    conversation_id.clone(),
                    seq,
                    LocalHarnessEventPayload::Done {
                        stop_reason: Some(finish_reason_to_str(finish_reason).to_string()),
                        external_session_id: Some(external_session_id.to_string()),
                        content: if text.is_empty() { None } else { Some(text) },
                        usage: Some(agent_usage_to_local(&usage)),
                        billing_mode: Some(billing_mode),
                    },
                ))
            } else {
                None
            }
        }
        Ok(AgentTurnOutcome::Cancelled {
            partial_text,
            usage,
            ..
        }) => {
            if sm.mark_cancelled() {
                let seq = sm.next_seq();
                Some(LocalHarnessEvent::new(
                    run_id.to_string(),
                    server_id.clone(),
                    conversation_id.clone(),
                    seq,
                    LocalHarnessEventPayload::Done {
                        stop_reason: Some("cancelled".to_string()),
                        external_session_id: Some(external_session_id.to_string()),
                        content: if partial_text.is_empty() {
                            None
                        } else {
                            Some(partial_text)
                        },
                        usage: Some(agent_usage_to_local(&usage)),
                        billing_mode: Some(billing_mode),
                    },
                ))
            } else {
                None
            }
        }
        Ok(AgentTurnOutcome::SuspendedForApproval(susp)) => {
            if sm.mark_completed() {
                let seq = sm.next_seq();
                Some(LocalHarnessEvent::new(
                    run_id.to_string(),
                    server_id.clone(),
                    conversation_id.clone(),
                    seq,
                    LocalHarnessEventPayload::Done {
                        stop_reason: Some("suspended_for_approval".to_string()),
                        external_session_id: Some(external_session_id.to_string()),
                        content: if susp.partial_text.is_empty() {
                            None
                        } else {
                            Some(susp.partial_text)
                        },
                        usage: Some(agent_usage_to_local(&susp.usage)),
                        billing_mode: Some(billing_mode),
                    },
                ))
            } else {
                None
            }
        }
        Err(AgentError::Cancelled) => {
            if sm.mark_cancelled() {
                let seq = sm.next_seq();
                Some(LocalHarnessEvent::new(
                    run_id.to_string(),
                    server_id.clone(),
                    conversation_id.clone(),
                    seq,
                    LocalHarnessEventPayload::Done {
                        stop_reason: Some("cancelled".to_string()),
                        external_session_id: Some(external_session_id.to_string()),
                        content: None,
                        usage: None,
                        billing_mode: Some(billing_mode),
                    },
                ))
            } else {
                None
            }
        }
        Err(err) => {
            if sm.mark_failed() {
                let seq = sm.next_seq();
                let code = match err {
                    AgentError::TurnTimeout { .. } | AgentError::StepTimeout { .. } => "TIMEOUT",
                    AgentError::LoopBroken(_) => "LOOP_BROKEN",
                    AgentError::BudgetExhausted(_) => "BUDGET_EXHAUSTED",
                    _ => "ZEROCLAW_ERROR",
                };
                Some(LocalHarnessEvent::new(
                    run_id.to_string(),
                    server_id.clone(),
                    conversation_id.clone(),
                    seq,
                    LocalHarnessEventPayload::Error {
                        code: code.to_string(),
                        message: err.to_string(),
                        recoverable: Some(false),
                    },
                ))
            } else {
                None
            }
        }
    }
}
