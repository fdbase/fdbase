//! `ZeroClawLocalAdapter` wiring `fdbase-agent-zeroclaw::FdbZeroClawEngine` into
//! `edge-core`'s local harness runtime.

use std::collections::HashMap;
use std::path::PathBuf;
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
    AdapterStartContext, EffectiveExecutionPolicy, LocalHarnessEvent, LocalHarnessEventPayload,
    LocalHarnessProtocol, LocalHarnessSession, ManagedProcess, RunRaceStateMachine,
};

use super::events::agent_usage_to_local;
pub use super::events::{LocalHarnessEventSink, LocalHitlApprovalHandler};
use super::memory::{
    resolve_space_memory_provider_with_mcp, resolve_space_memory_provider_with_status_and_mcp,
};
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

/// Runtime options injected into [`ZeroClawLocalAdapter`] (`ZC-11`/`ZC-12`/`ZC-23`/`ZC-28`).
#[derive(Clone, Default)]
pub struct ZeroClawStartOptions {
    pub trust_store: Option<Arc<FolderTrustStore>>,
    pub policy: EffectiveExecutionPolicy,
    pub reasoning_effort: Option<String>,
    pub trusted_proxy_env: HashMap<String, String>,
    pub bg_shell_dir: Option<PathBuf>,
    pub offline_mode: bool,
}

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
        Self::start_with_options(ctx, ZeroClawStartOptions::default()).await
    }

    /// Starts an in-process sandboxed ZeroClaw local session with explicit [`ZeroClawStartOptions`]
    /// (`FolderTrustStore`, [`EffectiveExecutionPolicy`], reasoning effort, trusted proxy env,
    /// background shell spool dir, and offline mode flag).
    pub async fn start_with_options(
        ctx: AdapterStartContext,
        opts: ZeroClawStartOptions,
    ) -> EdgeResult<LocalHarnessSession> {
        let llm_config = EdgeLlmConfig::resolve(ctx.request.model.as_deref(), &ctx.env)?;
        let billing_mode = llm_config.billing_mode.to_string();
        let provider: Arc<dyn AgentModelProvider> =
            Arc::new(EdgeHttpModelProvider::new(llm_config)?);
        let (memory, _bridge_state, _reason) = resolve_space_memory_provider_with_status_and_mcp(
            &ctx.env,
            ctx.request.memory_hub_mcp.as_ref(),
            opts.offline_mode,
        );
        Self::start_with_provider_and_options(ctx, provider, memory, billing_mode, opts).await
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
        Self::start_with_provider_and_memory(ctx, provider, memory, billing_mode, trust_store).await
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
        let opts = ZeroClawStartOptions {
            trust_store,
            ..Default::default()
        };
        Self::start_with_provider_and_options(ctx, provider, memory, billing_mode, opts).await
    }

    /// Full entry point with injected provider, memory, and [`ZeroClawStartOptions`].
    pub async fn start_with_provider_and_options(
        ctx: AdapterStartContext,
        provider: Arc<dyn AgentModelProvider>,
        memory: Arc<dyn AgentMemoryProvider>,
        billing_mode: String,
        opts: ZeroClawStartOptions,
    ) -> EdgeResult<LocalHarnessSession> {
        let read_only_plan = opts.policy.is_plan_only() || is_plan_read_only_requested(&ctx.env);
        if let Some(projects) = parse_bot_local_projects(&ctx.env)? {
            validate_bot_local_project_access(
                &ctx.resolved_cwd,
                &projects,
                opts.trust_store.as_deref(),
                !read_only_plan,
            )?;
        }
        let trust_for_approval = opts.trust_store.clone();
        let workspace_cwd = ctx.resolved_cwd.clone();
        let policy = EffectiveExecutionPolicy::new(opts.policy.permission_mode, read_only_plan);
        let sandbox = Arc::new(
            LocalWorkspaceSandbox::open_with_mode(
                &ctx.resolved_cwd.to_string_lossy(),
                &ctx.allowed_roots,
                opts.trust_store,
                ctx.home_dir.clone(),
                &ctx.env,
                ctx.kill_grace,
                read_only_plan,
            )?
            .with_plan_mode(read_only_plan)
            .with_bg_shell_dir(opts.bg_shell_dir)
            .with_trusted_proxy_env(&opts.trusted_proxy_env),
        );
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

        let mut system_prompt = if read_only_plan {
            LOCAL_ZEROCLAW_PLAN_SYSTEM_PROMPT.to_string()
        } else {
            LOCAL_ZEROCLAW_SYSTEM_PROMPT.to_string()
        };
        if policy.is_plan_only() {
            system_prompt.push_str(
                "\n\n[EXECUTION POLICY: PLAN MODE (READ-ONLY)] You must NOT edit files, write files, or run shell commands. Only read/search tools are allowed.",
            );
        }
        if let Some(ref effort) = opts.reasoning_effort {
            system_prompt.push_str(&format!("\n\n[REASONING EFFORT]: {effort}"));
        }

        let sm_loop = state_machine.clone();
        let event_tx = ctx.event_tx.clone();
        let cancel_loop = cancel_token.clone();
        let done_loop = done_token.clone();

        let exit_handle = tokio::spawn(async move {
            let approvals: Arc<dyn AgentApprovalHandler> =
                Arc::new(LocalHitlApprovalHandler::new_with_policy(
                    run_id_loop.clone(),
                    server_id.clone(),
                    conversation_id.clone(),
                    sm_loop.clone(),
                    event_tx.clone(),
                    policy,
                    trust_for_approval,
                    Some(workspace_cwd),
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::folder_trust::FolderTrustLevel;
    use crate::harness::types::ExecutionPermissionMode;
    use fdbase_agent_zeroclaw::{AgentToolRiskLevel, ApprovalDecision, ApprovalRequest};

    #[tokio::test]
    async fn plan_mode_blocks_writes_and_shell_while_reads_and_denial_notes_work() {
        let dir = tempfile::tempdir().expect("dir");
        let ws = dir.path().join("ws");
        std::fs::create_dir_all(&ws).expect("ws");
        std::fs::write(ws.join("readme.txt"), "hello plan mode\n").expect("write");

        let trust = Arc::new(
            FolderTrustStore::open_with_context(dir.path(), None, dir.path().join("edge"))
                .expect("trust"),
        );
        trust
            .grant(&ws, FolderTrustLevel::Standard, None, "test")
            .expect("grant");

        // 1. Sandbox in plan_mode allows file_read but blocks file_write & run_shell
        let sandbox = LocalWorkspaceSandbox::open(
            &ws.to_string_lossy(),
            &[dir.path().to_path_buf()],
            Some(trust.clone()),
            None,
            &HashMap::new(),
            Duration::from_millis(100),
        )
        .expect("sandbox")
        .with_plan_mode(true);

        let read_res = sandbox
            .execute_tool(
                "file_read",
                &serde_json::json!({ "path": "readme.txt" }),
                CancellationToken::new(),
            )
            .await
            .expect("read in plan mode must succeed");
        assert!(!read_res.is_error);

        let write_err = sandbox
            .execute_tool(
                "file_write",
                &serde_json::json!({ "path": "out.txt", "content": "nope" }),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert!(write_err.to_string().contains("PLAN_MODE_READ_ONLY"));

        let shell_err = sandbox
            .execute_tool(
                "run_shell",
                &serde_json::json!({ "command": "echo hi" }),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert!(shell_err.to_string().contains("PLAN_MODE_READ_ONLY"));

        // 2. ApprovalHandler in Plan mode denies immediately without cancelling
        let sm = Arc::new(Mutex::new(RunRaceStateMachine::new()));
        sm.lock().await.mark_starting().unwrap();
        sm.lock().await.mark_running();
        let (ev_tx, mut ev_rx) = mpsc::channel(16);
        let plan_handler = LocalHitlApprovalHandler::new_with_policy(
            "run-plan".into(),
            None,
            None,
            sm.clone(),
            ev_tx.clone(),
            EffectiveExecutionPolicy::new(ExecutionPermissionMode::Plan, true),
            Some(trust.clone()),
            Some(ws.clone()),
        );
        let dec = plan_handler
            .request_approval(
                ApprovalRequest {
                    session_id: None,
                    call_id: "c-1".into(),
                    tool_name: "file_edit".into(),
                    arguments: serde_json::json!({}),
                    description: "edit file".into(),
                    risk_level: AgentToolRiskLevel::WriteRequiresApproval,
                },
                CancellationToken::new(),
            )
            .await
            .expect("plan approval");
        assert!(matches!(dec, ApprovalDecision::Deny { ref reason } if reason.contains("Plan")));

        // 3. ApprovalHandler in Ask mode forwards user denial note into next-turn feedback
        let ask_handler = LocalHitlApprovalHandler::new_with_policy(
            "run-ask".into(),
            None,
            None,
            sm.clone(),
            ev_tx,
            EffectiveExecutionPolicy::new(ExecutionPermissionMode::Ask, false),
            Some(trust),
            Some(ws),
        );
        let sm_responder = sm.clone();
        let responder_task = tokio::spawn(async move {
            if let Some(ev) = ev_rx.recv().await
                && let LocalHarnessEventPayload::PermissionRequest { request_id, .. } = ev.payload
            {
                sm_responder.lock().await.resolve_permission(
                    crate::harness::types::PermissionDecision {
                        request_id,
                        behavior: "deny".into(),
                        option_id: Some("deny".into()),
                        scope: None,
                        reason: Some("Use safe dry-run instead".into()),
                        updated_input: None,
                    },
                );
            }
        });
        let ask_dec = ask_handler
            .request_approval(
                ApprovalRequest {
                    session_id: None,
                    call_id: "c-2".into(),
                    tool_name: "run_shell".into(),
                    arguments: serde_json::json!({ "command": "cargo publish" }),
                    description: "run shell".into(),
                    risk_level: AgentToolRiskLevel::WriteRequiresApproval,
                },
                CancellationToken::new(),
            )
            .await
            .expect("ask approval");
        let _ = responder_task.await;
        match ask_dec {
            ApprovalDecision::Deny { reason } => {
                assert!(reason.contains("Use safe dry-run instead"));
            }
            other => panic!("expected Deny with user note, got {other:?}"),
        }
    }
}
