//! ADR-0007 Z-04 E2E & integration test suite for cloud-to-local controlled delegation
//! (`node_run_task`).
//!
//! Covers all 4 core security & execution scenarios deterministically without requiring
//! an external PostgreSQL instance:
//! (a) Authorized online node + L1 HITL approval -> dispatches `node.run_task` over the
//!     compute-node JSON-RPC 2.0 channel and returns safely truncated output + structured DiffPatch.
//! (b) HITL rejection -> zero execution on the node side.
//! (c) Node timeout -> explicit timeout error and clean pending-RPC teardown.
//! (d) Cross-tenant (`org_id` mismatch) / unauthorized space / non-owner / offline node /
//!     host-safety invariant -> strictly blocked with zero cross-tenant leakage.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentEventSink, AgentModelProvider, AgentResult, AgentRunConfig, AgentTool,
    AgentToolCall, AgentToolResult, AgentToolRiskLevel, AgentToolSpec, AgentTurnOutcome,
    AgentUsage, DenyAllWriteApprovalHandler, FdbZeroClawEngine, ModelStreamChunk, ModelTurnRequest,
    ModelTurnResponse, NoopEventSink, StaticToolRegistry, SuspendOnWriteApprovalHandler,
};
use fdbase_ext::{ToolAccessLevel, ToolRegistry, ToolScopeCeiling};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, OrgId, Principal, Role, SessionId, SpaceId, ToolRiskLevel, UserId};
use fdbase_server::compat_state::{
    CompatRuntimeState, MAX_NODE_OUTPUT_BYTES, NODE_TASK_METHOD, NodeRpcResponse,
};
use fdbase_server::tools::node_dispatch::{TOOL_NODE_RUN_TASK, register_node_dispatch_tools};
use fdbase_server::zeroclaw_bridge::{
    is_forbidden_server_tool, verify_server_tool_descriptors_safe,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

struct ScriptedModelProvider {
    turns: StdMutex<VecDeque<ModelTurnResponse>>,
}

impl ScriptedModelProvider {
    fn new(turns: Vec<ModelTurnResponse>) -> Self {
        Self {
            turns: StdMutex::new(VecDeque::from(turns)),
        }
    }
}

impl AgentModelProvider for ScriptedModelProvider {
    fn stream_turn<'a>(
        &'a self,
        _request: ModelTurnRequest,
        _chunk_tx: mpsc::Sender<ModelStreamChunk>,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ModelTurnResponse>> {
        let next = self.turns.locked().pop_front().unwrap_or_default();
        Box::pin(async move { Ok(next) })
    }
}

/// Bridges `ToolRegistry`'s `node_run_task` into `FdbZeroClawEngine`'s `AgentTool` trait.
struct RegistryNodeRunTaskAdapter {
    registry: Arc<ToolRegistry>,
    principal: Principal,
    space_id: SpaceId,
}

impl AgentTool for RegistryNodeRunTaskAdapter {
    fn spec(&self) -> AgentToolSpec {
        let desc = self
            .registry
            .get(TOOL_NODE_RUN_TASK)
            .map(|h| h.descriptor())
            .unwrap_or_else(|| fdbase_proto::ToolDescriptor {
                name: TOOL_NODE_RUN_TASK.to_string(),
                module_id: "compute_nodes".to_string(),
                description: String::new(),
                risk_level: ToolRiskLevel::WriteRequiresApproval,
                parameters_schema: json!({}),
            });
        AgentToolSpec {
            name: desc.name,
            description: desc.description,
            parameters: desc.parameters_schema,
            risk_level: match desc.risk_level {
                ToolRiskLevel::ReadOnly => AgentToolRiskLevel::ReadOnly,
                ToolRiskLevel::WriteRequiresApproval => AgentToolRiskLevel::WriteRequiresApproval,
            },
            plugin_id: None,
            required_capabilities: Vec::new(),
        }
    }

    fn execute<'a>(
        &'a self,
        call_id: String,
        arguments: Value,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>> {
        let registry = Arc::clone(&self.registry);
        let principal = self.principal.clone();
        let space_id = self.space_id;
        Box::pin(async move {
            let ceiling =
                ToolScopeCeiling::new(true, ToolAccessLevel::Allow, ToolAccessLevel::Allow);
            match registry
                .execute_with_ceiling(
                    TOOL_NODE_RUN_TASK,
                    &principal,
                    space_id,
                    arguments,
                    ceiling,
                    false,
                )
                .await
            {
                Ok(out) => Ok(AgentToolResult {
                    call_id,
                    tool_name: TOOL_NODE_RUN_TASK.to_string(),
                    output: out.result_json.to_string(),
                    success: out.ok,
                    metadata: None,
                }),
                Err(err) => Ok(AgentToolResult {
                    call_id,
                    tool_name: TOOL_NODE_RUN_TASK.to_string(),
                    output: err.to_string(),
                    success: false,
                    metadata: None,
                }),
            }
        })
    }
}

fn make_principal(org_id: OrgId, user_id: UserId, role: Role) -> Principal {
    Principal {
        user_id,
        org_id,
        role,
        email: format!("user-{user_id}@example.test"),
        display_name: "Test User".to_string(),
        session_id: SessionId::new(),
    }
}

fn tool_call_turn(node_slug: &str, prompt: &str) -> ModelTurnResponse {
    ModelTurnResponse {
        text: "Requesting local compute node execution.".to_string(),
        thinking: None,
        tool_calls: vec![AgentToolCall {
            id: "call_node_1".to_string(),
            name: TOOL_NODE_RUN_TASK.to_string(),
            arguments: json!({
                "node_slug": node_slug,
                "task_prompt": prompt,
                "working_dir": "apps/demo",
                "harness": "zeroclaw",
                "timeout_secs": 15
            }),
        }],
        usage: AgentUsage::default(),
        finish_reason: "tool_calls".to_string(),
    }
}

fn build_registry_with_node_dispatch(
    compat: Arc<CompatRuntimeState>,
) -> Result<Arc<ToolRegistry>, AppError> {
    let registry = ToolRegistry::new();
    register_node_dispatch_tools(&registry, compat, None)?;
    Ok(Arc::new(registry))
}

#[tokio::test]
async fn scenario_a_authorized_node_hitl_approved_dispatches_and_truncates_safely()
-> Result<(), Box<dyn std::error::Error>> {
    let compat = Arc::new(CompatRuntimeState::new());
    let registry = build_registry_with_node_dispatch(Arc::clone(&compat))?;

    // Verify mandatory L1 HITL risk level and server safety invariant (zero host shell/fs)
    let desc = registry
        .get(TOOL_NODE_RUN_TASK)
        .ok_or("node_run_task must be registered")?
        .descriptor();
    assert_eq!(desc.risk_level, ToolRiskLevel::WriteRequiresApproval);
    assert!(!is_forbidden_server_tool(&desc.name));
    verify_server_tool_descriptors_safe(&[desc])?;

    let org_id = OrgId::new();
    let user_id = UserId::new();
    let space_id = SpaceId::new();
    let principal = make_principal(org_id, user_id, Role::Owner);
    let slug = "mac-studio-01";

    // Simulate an authenticated online compute node attached to the Reverse WS channel
    let (out_tx, mut out_rx) = mpsc::channel::<String>(16);
    let session_id = compat
        .register_ws_session(&principal, slug, vec![space_id], out_tx)
        .await?;

    let node_exec_count = Arc::new(AtomicUsize::new(0));
    let node_exec_count_bg = Arc::clone(&node_exec_count);
    let compat_bg = Arc::clone(&compat);
    let node_task = tokio::spawn(async move {
        while let Some(raw_frame) = out_rx.recv().await {
            node_exec_count_bg.fetch_add(1, Ordering::SeqCst);
            let frame: Value = match serde_json::from_str(&raw_frame) {
                Ok(v) => v,
                Err(_) => continue,
            };
            assert_eq!(frame["method"], NODE_TASK_METHOD);
            assert_eq!(frame["params"]["harness"], "zeroclaw");
            assert_eq!(frame["params"]["working_dir"], "apps/demo");
            let req_id = frame["id"].as_str().unwrap_or_default().to_string();

            // Return oversized UTF-8 output + structured DiffPatch to verify safe truncation
            let big_stdout = format!("{}世界", "a".repeat(MAX_NODE_OUTPUT_BYTES + 1024));
            compat_bg
                .resolve_ws_response(
                    org_id,
                    slug,
                    None,
                    &req_id,
                    NodeRpcResponse {
                        result: Some(json!({
                            "task_id": frame["params"]["task_id"],
                            "harness": "zeroclaw",
                            "working_dir": "/trusted/workspace/apps/demo",
                            "status": "completed",
                            "exit_code": 0,
                            "summary": "Updated handler and verified tests",
                            "stdout": big_stdout,
                            "truncated": false,
                            "diff_patches": [{
                                "path": "apps/demo/src/main.rs",
                                "diff": "@@ -1,2 +1,2 @@\n-fn old() {}\n+fn new() {}\n",
                                "language": "rust"
                            }],
                            "duration_ms": 128
                        })),
                        error: None,
                    },
                )
                .await;
        }
    });

    // Step 1: ZeroClaw agent invokes `node_run_task` -> MUST suspend for L1 HITL approval first!
    let mut static_reg = StaticToolRegistry::new();
    static_reg.register(RegistryNodeRunTaskAdapter {
        registry: Arc::clone(&registry),
        principal: principal.clone(),
        space_id,
    });
    let model = Arc::new(ScriptedModelProvider::new(vec![tool_call_turn(
        slug,
        "Refactor handler in apps/demo",
    )]));
    let engine = FdbZeroClawEngine::new(model, Arc::new(static_reg))
        .with_approvals(Arc::new(SuspendOnWriteApprovalHandler));

    let outcome = engine
        .run_turn(
            Some("Run refactor on my Mac Studio".to_string()),
            AgentRunConfig::default(),
            Arc::new(NoopEventSink) as Arc<dyn AgentEventSink>,
            CancellationToken::new(),
        )
        .await?;

    let AgentTurnOutcome::SuspendedForApproval(susp) = outcome else {
        return Err("expected SuspendedForApproval before executing node_run_task".into());
    };
    assert_eq!(susp.request.tool_name, TOOL_NODE_RUN_TASK);
    assert_eq!(
        node_exec_count.load(Ordering::SeqCst),
        0,
        "node MUST NOT execute prior to HITL approval"
    );

    // Step 2: After human approves HITL card -> execute via ToolRegistry
    let ceiling = ToolScopeCeiling::new(true, ToolAccessLevel::Allow, ToolAccessLevel::Allow);
    let output = registry
        .execute_with_ceiling(
            TOOL_NODE_RUN_TASK,
            &principal,
            space_id,
            susp.request.arguments,
            ceiling,
            false,
        )
        .await?;

    assert!(output.ok);
    assert_eq!(node_exec_count.load(Ordering::SeqCst), 1);
    assert_eq!(output.result_json["status"], "completed");
    assert_eq!(output.result_json["exit_code"], 0);
    assert_eq!(output.result_json["truncated"], true);
    let returned_stdout = output.result_json["stdout"]
        .as_str()
        .ok_or("expected stdout string")?;
    assert!(returned_stdout.len() <= MAX_NODE_OUTPUT_BYTES);
    assert_eq!(
        output.result_json["diff_patches"][0]["path"],
        "apps/demo/src/main.rs"
    );

    compat.unregister_ws_session(org_id, slug, session_id).await;
    node_task.abort();
    Ok(())
}

#[tokio::test]
async fn scenario_b_hitl_rejection_guarantees_zero_node_execution()
-> Result<(), Box<dyn std::error::Error>> {
    let compat = Arc::new(CompatRuntimeState::new());
    let registry = build_registry_with_node_dispatch(Arc::clone(&compat))?;

    let org_id = OrgId::new();
    let user_id = UserId::new();
    let space_id = SpaceId::new();
    let principal = make_principal(org_id, user_id, Role::Owner);
    let slug = "mac-deny-node";

    let (out_tx, mut out_rx) = mpsc::channel::<String>(8);
    let _ = compat
        .register_ws_session(&principal, slug, vec![space_id], out_tx)
        .await?;

    let mut static_reg = StaticToolRegistry::new();
    static_reg.register(RegistryNodeRunTaskAdapter {
        registry: Arc::clone(&registry),
        principal: principal.clone(),
        space_id,
    });
    let model = Arc::new(ScriptedModelProvider::new(vec![
        tool_call_turn(slug, "Delete unused files"),
        ModelTurnResponse {
            text: "Understood, task was rejected and not sent to your node.".to_string(),
            thinking: None,
            tool_calls: Vec::new(),
            usage: AgentUsage::default(),
            finish_reason: "stop".to_string(),
        },
    ]));
    let engine = FdbZeroClawEngine::new(model, Arc::new(static_reg))
        .with_approvals(Arc::new(DenyAllWriteApprovalHandler));

    let outcome = engine
        .run_turn(
            Some("Clean up repo on mac-deny-node".to_string()),
            AgentRunConfig::default(),
            Arc::new(NoopEventSink) as Arc<dyn AgentEventSink>,
            CancellationToken::new(),
        )
        .await?;

    assert!(matches!(outcome, AgentTurnOutcome::Completed { .. }));
    assert!(
        out_rx.try_recv().is_err(),
        "rejected HITL approval must result in ZERO frames sent to the compute node"
    );
    Ok(())
}

#[tokio::test]
async fn scenario_c_node_timeout_returns_explicit_timeout_error()
-> Result<(), Box<dyn std::error::Error>> {
    let compat = Arc::new(CompatRuntimeState::new());
    let registry = build_registry_with_node_dispatch(Arc::clone(&compat))?;

    let org_id = OrgId::new();
    let user_id = UserId::new();
    let space_id = SpaceId::new();
    let principal = make_principal(org_id, user_id, Role::Owner);
    let slug = "mac-slow-node";

    // Node stays connected and receives frames, but never replies before timeout_secs = 1
    let (out_tx, mut out_rx) = mpsc::channel::<String>(8);
    let _ = compat
        .register_ws_session(&principal, slug, vec![space_id], out_tx)
        .await?;
    let drain_handle = tokio::spawn(async move {
        let _frame = out_rx.recv().await;
        tokio::time::sleep(Duration::from_secs(10)).await;
    });

    let ceiling = ToolScopeCeiling::new(true, ToolAccessLevel::Allow, ToolAccessLevel::Allow);
    let err = registry
        .execute_with_ceiling(
            TOOL_NODE_RUN_TASK,
            &principal,
            space_id,
            json!({
                "node_slug": slug,
                "task_prompt": "Run long build",
                "timeout_secs": 1
            }),
            ceiling,
            false,
        )
        .await
        .expect_err("expected explicit timeout error");

    let msg = err.to_string().to_ascii_lowercase();
    assert!(
        msg.contains("timed out"),
        "expected explicit timeout message, got: {msg}"
    );
    drain_handle.abort();
    Ok(())
}

#[tokio::test]
async fn scenario_d_cross_tenant_unauthorized_space_and_offline_strictly_blocked()
-> Result<(), Box<dyn std::error::Error>> {
    let compat = Arc::new(CompatRuntimeState::new());
    let registry = build_registry_with_node_dispatch(Arc::clone(&compat))?;

    let org_a = OrgId::new();
    let org_b = OrgId::new();
    let owner_a = UserId::new();
    let other_member_a = UserId::new();
    let attacker_b = UserId::new();
    let space_a1 = SpaceId::new();
    let space_a2 = SpaceId::new();
    let slug = "tenant-a-mac";

    let (out_tx, mut out_rx) = mpsc::channel::<String>(8);
    let p_owner_a = make_principal(org_a, owner_a, Role::Owner);
    let _ = compat
        .register_ws_session(&p_owner_a, slug, vec![space_a1], out_tx)
        .await?;

    let ceiling = ToolScopeCeiling::new(true, ToolAccessLevel::Allow, ToolAccessLevel::Allow);
    let payload = json!({
        "node_slug": slug,
        "task_prompt": "Inspect local repo",
        "timeout_secs": 5
    });

    // 1. Cross-tenant (Org B -> Org A node): MUST be blocked with zero leakage
    let p_org_b = make_principal(org_b, attacker_b, Role::Owner);
    let cross_org_err = registry
        .execute_with_ceiling(
            TOOL_NODE_RUN_TASK,
            &p_org_b,
            space_a1,
            payload.clone(),
            ceiling,
            false,
        )
        .await
        .expect_err("cross-tenant org_id dispatch must fail");
    assert!(matches!(cross_org_err, AppError::NotFound(_)));

    // 2. Unauthorized space within Org A (space_a2 != space_a1): MUST be forbidden
    let p_owner_a = make_principal(org_a, owner_a, Role::Owner);
    let wrong_space_err = registry
        .execute_with_ceiling(
            TOOL_NODE_RUN_TASK,
            &p_owner_a,
            space_a2,
            payload.clone(),
            ceiling,
            false,
        )
        .await
        .expect_err("dispatch from unauthorized space must fail");
    assert!(matches!(wrong_space_err, AppError::Forbidden(_)));

    // 3. Non-owner regular Member within Org A trying to use owner_a's personal node: MUST be forbidden
    let p_member_a = make_principal(org_a, other_member_a, Role::Member);
    let wrong_owner_err = registry
        .execute_with_ceiling(
            TOOL_NODE_RUN_TASK,
            &p_member_a,
            space_a1,
            payload.clone(),
            ceiling,
            false,
        )
        .await
        .expect_err("non-owner member dispatch must fail");
    assert!(matches!(wrong_owner_err, AppError::Forbidden(_)));

    // 4. Space Viewer ceiling: blocked by ToolRegistry before execute()
    let viewer_ceiling = ToolScopeCeiling::new(
        true,
        ToolAccessLevel::from_space_role(fdbase_proto::SpaceRole::Viewer),
        ToolAccessLevel::Allow,
    );
    let viewer_err = registry
        .execute_with_ceiling(
            TOOL_NODE_RUN_TASK,
            &p_owner_a,
            space_a1,
            payload.clone(),
            viewer_ceiling,
            false,
        )
        .await
        .expect_err("viewer ceiling must block WriteRequiresApproval node_run_task");
    assert!(matches!(viewer_err, AppError::Forbidden(_)));

    // 5. Offline / non-existent node & invalid timeout > 300s & traversal working_dir
    let offline_err = registry
        .execute_with_ceiling(
            TOOL_NODE_RUN_TASK,
            &p_owner_a,
            space_a1,
            json!({
                "node_slug": "offline-node",
                "task_prompt": "hello"
            }),
            ceiling,
            false,
        )
        .await
        .expect_err("offline node must fail");
    assert!(matches!(offline_err, AppError::NotFound(_)));

    let bad_timeout = registry
        .execute_with_ceiling(
            TOOL_NODE_RUN_TASK,
            &p_owner_a,
            space_a1,
            json!({
                "node_slug": slug,
                "task_prompt": "hello",
                "timeout_secs": 999
            }),
            ceiling,
            false,
        )
        .await
        .expect_err("timeout_secs > 300 must be rejected");
    assert!(matches!(bad_timeout, AppError::BadRequest(_)));

    let bad_dir = registry
        .execute_with_ceiling(
            TOOL_NODE_RUN_TASK,
            &p_owner_a,
            space_a1,
            json!({
                "node_slug": slug,
                "task_prompt": "hello",
                "working_dir": "../../etc"
            }),
            ceiling,
            false,
        )
        .await
        .expect_err("path traversal working_dir must be rejected");
    assert!(matches!(bad_dir, AppError::BadRequest(_)));

    // Confirm ZERO frames ever reached tenant A's node across all blocked attempts
    assert!(
        out_rx.try_recv().is_err(),
        "blocked/cross-tenant requests must never send frames to the compute node"
    );
    Ok(())
}
