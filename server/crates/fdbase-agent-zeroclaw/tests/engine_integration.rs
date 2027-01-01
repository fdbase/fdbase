use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use fdbase_agent_zeroclaw::{
    AgentApprovalHandler, AgentBoxFuture, AgentEvent, AgentEventSink, AgentFinishReason,
    AgentMemoryProvider, AgentMessage, AgentModelProvider, AgentResult, AgentRole, AgentRunConfig,
    AgentTool, AgentToolCall, AgentToolResult, AgentToolRiskLevel, AgentToolSpec, AgentTurnOutcome,
    AgentUsage, AllowAllApprovalHandler, ApprovalDecision, ApprovalRequest, ChannelEventSink,
    CompactionConfig, FdbZeroClawEngine, FlowRole, GraphNode, GraphWire, LoopDetectorConfig,
    MemoryOpening, MemoryWarmPatch, ModelStreamChunk, ModelTurnRequest, ModelTurnResponse,
    NodeKind, NodeRunState, NoopEventSink, PinClass, SopGraph, StaticToolRegistry,
    SuspendOnWriteApprovalHandler,
};
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc};
use tokio_util::sync::CancellationToken;

struct ScriptedModel {
    turns: Arc<Mutex<VecDeque<ModelTurnResponse>>>,
    seen_requests: Arc<Mutex<Vec<ModelTurnRequest>>>,
    summary_reply: Option<String>,
    chunk_delay: Duration,
}

impl ScriptedModel {
    fn new(turns: Vec<ModelTurnResponse>) -> Self {
        Self {
            turns: Arc::new(Mutex::new(VecDeque::from(turns))),
            seen_requests: Arc::new(Mutex::new(Vec::new())),
            summary_reply: None,
            chunk_delay: Duration::ZERO,
        }
    }

    fn with_summary(mut self, summary: impl Into<String>) -> Self {
        self.summary_reply = Some(summary.into());
        self
    }

    fn with_delay(mut self, delay: Duration) -> Self {
        self.chunk_delay = delay;
        self
    }

    async fn recorded_requests(&self) -> Vec<ModelTurnRequest> {
        self.seen_requests.lock().await.clone()
    }
}

impl AgentModelProvider for ScriptedModel {
    fn stream_turn<'a>(
        &'a self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ModelTurnResponse>> {
        let turns = Arc::clone(&self.turns);
        let seen = Arc::clone(&self.seen_requests);
        let delay = self.chunk_delay;
        Box::pin(async move {
            seen.lock().await.push(request);
            let resp = turns
                .lock()
                .await
                .pop_front()
                .unwrap_or_else(|| ModelTurnResponse {
                    text: "default fallback reply".to_string(),
                    thinking: None,
                    tool_calls: Vec::new(),
                    usage: AgentUsage {
                        prompt_tokens: 10,
                        completion_tokens: 5,
                        total_tokens: 15,
                        latency_ms: 5,
                        model: "mock-neon".to_string(),
                        context_window: None,
                    },
                    finish_reason: "stop".to_string(),
                });

            if !delay.is_zero() {
                tokio::select! {
                    () = cancel.cancelled() => {
                        return Err(fdbase_agent_zeroclaw::AgentError::Cancelled);
                    }
                    () = tokio::time::sleep(delay) => {}
                }
            }

            if let Some(thinking) = resp.thinking.as_ref() {
                let _ = chunk_tx
                    .send(ModelStreamChunk::ThinkingDelta(thinking.clone()))
                    .await;
            }
            if !resp.text.is_empty() {
                let _ = chunk_tx
                    .send(ModelStreamChunk::TextDelta(resp.text.clone()))
                    .await;
            }

            Ok(resp)
        })
    }

    fn summarize<'a>(
        &'a self,
        _system_prompt: String,
        _transcript: String,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<String>> {
        let reply = self.summary_reply.clone();
        Box::pin(async move {
            Ok(reply.unwrap_or_else(|| "## Goal\nCompacted earlier turns.".to_string()))
        })
    }
}

struct StubTool {
    spec: AgentToolSpec,
    invocations: Arc<AtomicUsize>,
    output: String,
    success: bool,
    delay: Duration,
}

impl StubTool {
    fn read_only(name: &str, plugin_id: &str, output: &str) -> (Self, Arc<AtomicUsize>) {
        let counter = Arc::new(AtomicUsize::new(0));
        let tool = Self {
            spec: AgentToolSpec {
                name: name.to_string(),
                description: format!("Read tool {name}"),
                parameters: json!({"type": "object"}),
                risk_level: AgentToolRiskLevel::ReadOnly,
                plugin_id: Some(plugin_id.to_string()),
                required_capabilities: vec![],
            },
            invocations: Arc::clone(&counter),
            output: output.to_string(),
            success: true,
            delay: Duration::ZERO,
        };
        (tool, counter)
    }

    fn write_tool(name: &str, plugin_id: &str, output: &str) -> (Self, Arc<AtomicUsize>) {
        let counter = Arc::new(AtomicUsize::new(0));
        let tool = Self {
            spec: AgentToolSpec {
                name: name.to_string(),
                description: format!("Write tool {name}"),
                parameters: json!({"type": "object"}),
                risk_level: AgentToolRiskLevel::WriteRequiresApproval,
                plugin_id: Some(plugin_id.to_string()),
                required_capabilities: vec![],
            },
            invocations: Arc::clone(&counter),
            output: output.to_string(),
            success: true,
            delay: Duration::ZERO,
        };
        (tool, counter)
    }
}

impl AgentTool for StubTool {
    fn spec(&self) -> AgentToolSpec {
        self.spec.clone()
    }

    fn execute<'a>(
        &'a self,
        call_id: String,
        _arguments: Value,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>> {
        let counter = Arc::clone(&self.invocations);
        let name = self.spec.name.clone();
        let output = self.output.clone();
        let success = self.success;
        let delay = self.delay;
        Box::pin(async move {
            if !delay.is_zero() {
                tokio::time::sleep(delay).await;
            }
            counter.fetch_add(1, Ordering::SeqCst);
            Ok(AgentToolResult {
                call_id,
                tool_name: name,
                output,
                success,
                metadata: None,
            })
        })
    }
}

struct StubMemory {
    opening: Option<MemoryOpening>,
    patch: Option<MemoryWarmPatch>,
}

impl AgentMemoryProvider for StubMemory {
    fn opening_memory<'a>(
        &'a self,
        _session_id: &'a str,
    ) -> AgentBoxFuture<'a, AgentResult<Option<MemoryOpening>>> {
        let opening = self.opening.clone();
        Box::pin(async move { Ok(opening) })
    }

    fn warm_patch<'a>(
        &'a self,
        _session_id: &'a str,
        _after_revision: u64,
    ) -> AgentBoxFuture<'a, AgentResult<Option<MemoryWarmPatch>>> {
        let patch = self.patch.clone();
        Box::pin(async move { Ok(patch) })
    }
}

struct StaticDecisionApprover(ApprovalDecision);

impl AgentApprovalHandler for StaticDecisionApprover {
    fn request_approval<'a>(
        &'a self,
        _request: ApprovalRequest,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ApprovalDecision>> {
        let dec = self.0.clone();
        Box::pin(async move { Ok(dec) })
    }
}

fn turn_usage(prompt: u64, completion: u64) -> AgentUsage {
    AgentUsage {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        latency_ms: 10,
        model: "mock-neon".to_string(),
        context_window: None,
    }
}

#[tokio::test]
async fn multi_step_parallel_tools_and_event_stream() {
    let model = Arc::new(ScriptedModel::new(vec![
        ModelTurnResponse {
            text: "<think>Need both KB and tables.</think>".to_string(),
            thinking: None,
            tool_calls: vec![
                AgentToolCall {
                    id: "c1".into(),
                    name: "kb_search".into(),
                    arguments: json!({"q": "adr"}),
                },
                AgentToolCall {
                    id: "c2".into(),
                    name: "tables_list".into(),
                    arguments: json!({}),
                },
            ],
            usage: turn_usage(100, 30),
            finish_reason: "tool_calls".into(),
        },
        ModelTurnResponse {
            text: "Found ADR-0007 and 2 tables.<|eom|>".to_string(),
            thinking: Some("Synthesizing answer".into()),
            tool_calls: vec![],
            usage: turn_usage(140, 25),
            finish_reason: "stop".into(),
        },
    ]));

    let mut reg = StaticToolRegistry::new();
    let (kb_tool, kb_hits) = StubTool::read_only("kb_search", "core.workspace", "ADR-0007 summary");
    let (tbl_tool, tbl_hits) = StubTool::read_only("tables_list", "core.tables", "tasks, roadmap");
    reg.register(kb_tool).register(tbl_tool);

    let engine = FdbZeroClawEngine::new(model, Arc::new(reg));
    let (tx, mut rx) = mpsc::channel(64);
    let events: Arc<dyn AgentEventSink> = Arc::new(ChannelEventSink::new(tx));

    let outcome = engine
        .run_turn(
            Some("Summarize my workspace".into()),
            AgentRunConfig::default(),
            events,
            CancellationToken::new(),
        )
        .await;

    let outcome = match outcome {
        Ok(o) => o,
        Err(e) => panic!("turn failed: {e}"),
    };
    match outcome {
        AgentTurnOutcome::Completed {
            text,
            finish_reason,
            tool_trace,
            usage,
            steps_executed,
            ..
        } => {
            assert_eq!(text, "Found ADR-0007 and 2 tables.");
            assert_eq!(finish_reason, AgentFinishReason::Completed);
            assert_eq!(tool_trace.len(), 2);
            assert_eq!(usage.prompt_tokens, 240);
            assert_eq!(usage.completion_tokens, 55);
            assert_eq!(usage.total_tokens, 295);
            assert_eq!(steps_executed, 2);
        }
        other => panic!("expected Completed, got {other:?}"),
    }
    assert_eq!(kb_hits.load(Ordering::SeqCst), 1);
    assert_eq!(tbl_hits.load(Ordering::SeqCst), 1);

    let mut seen_text = String::new();
    let mut saw_finished = false;
    while let Ok(ev) = rx.try_recv() {
        match ev {
            AgentEvent::TextDelta { text } => seen_text.push_str(&text),
            AgentEvent::Finished { finish_reason, .. } => {
                assert_eq!(finish_reason, AgentFinishReason::Completed);
                saw_finished = true;
            }
            _ => {}
        }
    }
    assert_eq!(seen_text, "Found ADR-0007 and 2 tables.");
    assert!(saw_finished);
}

#[tokio::test]
async fn malformed_xml_tool_call_triggers_self_repair_retry_and_succeeds() {
    let model = Arc::new(ScriptedModel::new(vec![
        // Step 1: completely malformed XML envelope mentioning known tool
        ModelTurnResponse {
            text: "<tool_call>kb_search broken {{{".into(),
            thinking: None,
            tool_calls: vec![],
            usage: turn_usage(50, 10),
            finish_reason: "stop".into(),
        },
        // Step 2: repaired XML tool call (with trailing comma repaired by parser)
        ModelTurnResponse {
            text: "<tool_call>{\"name\": \"kb_search\", \"arguments\": {\"q\": \"fixed\",}}</tool_call>"
                .into(),
            thinking: None,
            tool_calls: vec![],
            usage: turn_usage(70, 15),
            finish_reason: "stop".into(),
        },
        // Step 3: final answer
        ModelTurnResponse {
            text: "Recovered and found result.".into(),
            thinking: None,
            tool_calls: vec![],
            usage: turn_usage(90, 12),
            finish_reason: "stop".into(),
        },
    ]));

    let mut reg = StaticToolRegistry::new();
    let (kb_tool, kb_hits) = StubTool::read_only("kb_search", "core.workspace", "doc #42");
    reg.register(kb_tool);

    let engine = FdbZeroClawEngine::new(model, Arc::new(reg));
    let outcome = engine
        .run_turn(
            Some("Search docs".into()),
            AgentRunConfig::default(),
            Arc::new(NoopEventSink),
            CancellationToken::new(),
        )
        .await;

    let outcome = match outcome {
        Ok(o) => o,
        Err(e) => panic!("unexpected error: {e}"),
    };
    match outcome {
        AgentTurnOutcome::Completed {
            text, tool_trace, ..
        } => {
            assert_eq!(text, "Recovered and found result.");
            assert_eq!(tool_trace.len(), 1);
            assert_eq!(tool_trace[0].tool_name, "kb_search");
        }
        other => panic!("expected Completed, got {other:?}"),
    }
    assert_eq!(kb_hits.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn adr0006_frozen_system_prefix_preserved_across_warm_patch_and_compaction() {
    let frozen_system =
        "<system nonce=\"abc123frozen\">Core instructions + frozen opening memory</system>";
    let model = Arc::new(
        ScriptedModel::new(vec![ModelTurnResponse {
            text: "Acknowledged warm patch without touching system prefix.".into(),
            thinking: None,
            tool_calls: vec![],
            usage: turn_usage(120, 20),
            finish_reason: "stop".into(),
        }])
        .with_summary("## Goal\nEarlier turns summarized cleanly."),
    );

    let memory = Arc::new(StubMemory {
        opening: Some(MemoryOpening {
            content: "SHOULD NOT REPLACE EXISTING SYSTEM".into(),
            revision: 1,
        }),
        patch: Some(MemoryWarmPatch {
            content: "topic=decisions/adr0007 updated".into(),
            revision: 2,
        }),
    });

    let mut initial = vec![AgentMessage::system(frozen_system)];
    for i in 0..6 {
        initial.push(AgentMessage::user(format!(
            "older user message {i}: {}",
            "alpha ".repeat(40)
        )));
        initial.push(AgentMessage::assistant(format!(
            "older assistant reply {i}: {}",
            "beta ".repeat(40)
        )));
    }

    let engine =
        FdbZeroClawEngine::new(Arc::clone(&model) as _, Arc::new(StaticToolRegistry::new()))
            .with_memory(memory);

    let (tx, mut rx) = mpsc::channel(32);
    let config = AgentRunConfig {
        session_id: Some("sess-adr0006".into()),
        system_prompt: Some("MUST NOT OVERWRITE FROZEN SYSTEM".into()),
        initial_messages: initial,
        opening_memory_revision: 1,
        compaction: CompactionConfig {
            max_context_tokens: 250,
            trigger_ratio: 0.70,
            keep_recent_turns: 2,
            enable_llm_summary: true,
            tool_result_max_chars: 200,
        },
        ..AgentRunConfig::default()
    };

    let outcome = engine
        .run_turn(
            Some("Latest question".into()),
            config,
            Arc::new(ChannelEventSink::new(tx)),
            CancellationToken::new(),
        )
        .await;
    assert!(outcome.is_ok());

    let reqs = model.recorded_requests().await;
    assert_eq!(reqs.len(), 1);
    let sent = &reqs[0].messages;
    // Index 0 MUST stay byte-for-byte identical to the frozen `<system>` prefix!
    assert_eq!(sent[0].role, AgentRole::System);
    assert_eq!(sent[0].content, frozen_system);
    // Only ONE system message exists; summary crumb & warm_patch live outside `<system>`!
    assert_eq!(
        sent.iter().filter(|m| m.role == AgentRole::System).count(),
        1
    );
    assert!(
        sent.iter()
            .any(|m| m.role == AgentRole::User && m.content.contains("<warm_patch"))
    );
    assert!(
        sent.iter()
            .any(|m| m.role == AgentRole::User && m.content.contains("<summary>"))
    );

    let mut saw_compaction = false;
    while let Ok(ev) = rx.try_recv() {
        if let AgentEvent::CompactionNotice { summarized, .. } = ev {
            assert!(summarized);
            saw_compaction = true;
        }
    }
    assert!(saw_compaction);
}

#[tokio::test]
async fn loop_detector_breaks_stuck_agent_with_graceful_closeout() {
    let repeat_call = || ModelTurnResponse {
        text: String::new(),
        thinking: None,
        tool_calls: vec![AgentToolCall {
            id: String::new(),
            name: "kb_search".into(),
            arguments: json!({"q": "same"}),
        }],
        usage: turn_usage(20, 10),
        finish_reason: "tool_calls".into(),
    };
    let model = Arc::new(ScriptedModel::new(vec![
        repeat_call(),
        repeat_call(),
        repeat_call(),
        repeat_call(),
        // Close-out summary reply when loop breaker fires
        ModelTurnResponse {
            text: "Stopped repeating and summarized findings.".into(),
            thinking: None,
            tool_calls: vec![],
            usage: turn_usage(30, 15),
            finish_reason: "stop".into(),
        },
    ]));

    let mut reg = StaticToolRegistry::new();
    let (kb_tool, _) = StubTool::read_only("kb_search", "core.workspace", "empty");
    reg.register(kb_tool);

    let engine = FdbZeroClawEngine::new(model, Arc::new(reg));
    let config = AgentRunConfig {
        max_steps: 10,
        loop_detector: LoopDetectorConfig {
            enabled: true,
            window_size: 10,
            max_repeats: 2,
            no_progress_min_calls: 5,
            ping_pong_min_cycles: 5,
        },
        ..AgentRunConfig::default()
    };

    let outcome = engine
        .run_turn(
            Some("Find missing doc".into()),
            config,
            Arc::new(NoopEventSink),
            CancellationToken::new(),
        )
        .await;

    match outcome {
        Ok(AgentTurnOutcome::Completed {
            text,
            finish_reason,
            ..
        }) => {
            assert_eq!(finish_reason, AgentFinishReason::LoopBroken);
            assert_eq!(text, "Stopped repeating and summarized findings.");
        }
        other => panic!("expected LoopBroken completion, got {other:?}"),
    }
}

#[tokio::test]
async fn hitl_approval_supports_allow_deny_and_suspend_plus_rbac_filter() {
    let write_turn = || ModelTurnResponse {
        text: "Updating record".into(),
        thinking: None,
        tool_calls: vec![AgentToolCall {
            id: "w1".into(),
            name: "kb_write".into(),
            arguments: json!({"title": "Spec", "body": "v2"}),
        }],
        usage: turn_usage(30, 15),
        finish_reason: "tool_calls".into(),
    };

    // Case 1: Allow -> write tool executes
    {
        let model = Arc::new(ScriptedModel::new(vec![
            write_turn(),
            ModelTurnResponse {
                text: "Write completed.".into(),
                thinking: None,
                tool_calls: vec![],
                usage: turn_usage(40, 10),
                finish_reason: "stop".into(),
            },
        ]));
        let mut reg = StaticToolRegistry::new();
        let (tool, hits) = StubTool::write_tool("kb_write", "core.workspace", "saved v2");
        reg.register(tool);
        let engine = FdbZeroClawEngine::new(model, Arc::new(reg))
            .with_approvals(Arc::new(AllowAllApprovalHandler));
        let res = engine
            .run_turn(
                Some("Save spec".into()),
                AgentRunConfig::default(),
                Arc::new(NoopEventSink),
                CancellationToken::new(),
            )
            .await;
        match res {
            Ok(AgentTurnOutcome::Completed {
                text, tool_trace, ..
            }) => {
                assert_eq!(text, "Write completed.");
                assert_eq!(tool_trace.len(), 1);
                assert!(tool_trace[0].approved);
                assert!(tool_trace[0].success);
            }
            other => panic!("expected Completed, got {other:?}"),
        }
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    // Case 2: Deny -> write tool MUST NOT execute; model receives denial message
    {
        let model = Arc::new(ScriptedModel::new(vec![
            write_turn(),
            ModelTurnResponse {
                text: "Understood, skipping write.".into(),
                thinking: None,
                tool_calls: vec![],
                usage: turn_usage(40, 10),
                finish_reason: "stop".into(),
            },
        ]));
        let mut reg = StaticToolRegistry::new();
        let (tool, hits) = StubTool::write_tool("kb_write", "core.workspace", "saved v2");
        reg.register(tool);
        let engine = FdbZeroClawEngine::new(model, Arc::new(reg)).with_approvals(Arc::new(
            StaticDecisionApprover(ApprovalDecision::Deny {
                reason: "user rejected".into(),
            }),
        ));
        let res = engine
            .run_turn(
                Some("Save spec".into()),
                AgentRunConfig::default(),
                Arc::new(NoopEventSink),
                CancellationToken::new(),
            )
            .await;
        match res {
            Ok(AgentTurnOutcome::Completed {
                text, tool_trace, ..
            }) => {
                assert_eq!(text, "Understood, skipping write.");
                assert_eq!(tool_trace.len(), 1);
                assert!(!tool_trace[0].approved);
                assert!(!tool_trace[0].success);
                assert!(tool_trace[0].output.contains("user rejected"));
            }
            other => panic!("expected Completed, got {other:?}"),
        }
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    // Case 3: Suspend -> turn suspends immediately without executing write tool
    {
        let model = Arc::new(ScriptedModel::new(vec![write_turn()]));
        let mut reg = StaticToolRegistry::new();
        let (tool, hits) = StubTool::write_tool("kb_write", "core.workspace", "saved v2");
        reg.register(tool);
        let engine = FdbZeroClawEngine::new(model, Arc::new(reg))
            .with_approvals(Arc::new(SuspendOnWriteApprovalHandler));
        let res = engine
            .run_turn(
                Some("Save spec".into()),
                AgentRunConfig {
                    session_id: Some("conv-99".into()),
                    ..AgentRunConfig::default()
                },
                Arc::new(NoopEventSink),
                CancellationToken::new(),
            )
            .await;
        match res {
            Ok(AgentTurnOutcome::SuspendedForApproval(susp)) => {
                assert_eq!(susp.request.tool_name, "kb_write");
                assert_eq!(susp.request.call_id, "w1");
                assert_eq!(susp.request.session_id.as_deref(), Some("conv-99"));
            }
            other => panic!("expected SuspendedForApproval, got {other:?}"),
        }
        assert_eq!(hits.load(Ordering::SeqCst), 0);
    }

    // Case 4: RBAC plugin allowlist excludes unauthorized tool
    {
        let model = Arc::new(ScriptedModel::new(vec![
            write_turn(),
            ModelTurnResponse {
                text: "Not permitted.".into(),
                thinking: None,
                tool_calls: vec![],
                usage: turn_usage(20, 5),
                finish_reason: "stop".into(),
            },
        ]));
        let mut reg = StaticToolRegistry::new();
        let (tool, hits) = StubTool::write_tool("kb_write", "core.workspace", "saved");
        let (tbl, _) = StubTool::read_only("tables_list", "core.tables", "ok");
        reg.register(tool).register(tbl);
        let engine = FdbZeroClawEngine::new(Arc::clone(&model) as _, Arc::new(reg))
            .with_approvals(Arc::new(AllowAllApprovalHandler));
        let res = engine
            .run_turn(
                Some("Try writing".into()),
                AgentRunConfig {
                    allowed_plugins: Some(vec!["core.tables".into()]),
                    ..AgentRunConfig::default()
                },
                Arc::new(NoopEventSink),
                CancellationToken::new(),
            )
            .await;
        assert!(res.is_ok());
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        let reqs = model.recorded_requests().await;
        assert_eq!(reqs[0].tools.len(), 1);
        assert_eq!(reqs[0].tools[0].name, "tables_list");
    }
}

#[tokio::test]
async fn cancellation_stops_turn_cleanly() {
    let model = Arc::new(
        ScriptedModel::new(vec![ModelTurnResponse {
            text: "slow response".into(),
            thinking: None,
            tool_calls: vec![],
            usage: turn_usage(10, 10),
            finish_reason: "stop".into(),
        }])
        .with_delay(Duration::from_secs(5)),
    );
    let engine = FdbZeroClawEngine::new(model, Arc::new(StaticToolRegistry::new()));
    let cancel = CancellationToken::new();
    let cancel_trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(30)).await;
        cancel_trigger.cancel();
    });

    let res = engine
        .run_turn(
            Some("Long request".into()),
            AgentRunConfig::default(),
            Arc::new(NoopEventSink),
            cancel,
        )
        .await;
    assert!(matches!(res, Ok(AgentTurnOutcome::Cancelled { .. })));
}

#[tokio::test]
async fn sop_graph_executes_steps_in_order_and_emits_step_events() {
    let sop = SopGraph {
        nodes: vec![
            GraphNode {
                step: 1,
                title: "Gather context".into(),
                kind: NodeKind::Step,
                subtitle: Some("Collect metrics".into()),
                trigger_index: None,
                inputs: vec![],
                outputs: vec![],
            },
            GraphNode {
                step: 2,
                title: "Draft report".into(),
                kind: NodeKind::Step,
                subtitle: None,
                trigger_index: None,
                inputs: vec![],
                outputs: vec![],
            },
        ],
        wires: vec![GraphWire {
            class: PinClass::Flow,
            from_step: 1,
            to_step: 2,
            flow_role: Some(FlowRole::Sequence),
            from_pin: None,
            to_pin: None,
        }],
        ..SopGraph::default()
    };

    let model = Arc::new(ScriptedModel::new(vec![
        ModelTurnResponse {
            text: "Metrics collected: 99.9% uptime".into(),
            thinking: None,
            tool_calls: vec![],
            usage: turn_usage(30, 10),
            finish_reason: "stop".into(),
        },
        ModelTurnResponse {
            text: "Final report ready with 99.9% uptime.".into(),
            thinking: None,
            tool_calls: vec![],
            usage: turn_usage(50, 15),
            finish_reason: "stop".into(),
        },
    ]));

    let engine = FdbZeroClawEngine::new(model, Arc::new(StaticToolRegistry::new()));
    let (tx, mut rx) = mpsc::channel(32);
    let res = engine
        .run_turn(
            Some("Run weekly review SOP".into()),
            AgentRunConfig {
                sop_graph: Some(sop),
                ..AgentRunConfig::default()
            },
            Arc::new(ChannelEventSink::new(tx)),
            CancellationToken::new(),
        )
        .await;

    match res {
        Ok(AgentTurnOutcome::Completed {
            text,
            steps_executed,
            ..
        }) => {
            assert_eq!(text, "Final report ready with 99.9% uptime.");
            assert_eq!(steps_executed, 2);
        }
        other => panic!("expected Completed, got {other:?}"),
    }

    let mut sop_transitions = Vec::new();
    while let Ok(ev) = rx.try_recv() {
        if let AgentEvent::SopStepChanged { step, state, .. } = ev {
            sop_transitions.push((step, state));
        }
    }
    assert_eq!(
        sop_transitions,
        vec![
            (1, NodeRunState::Active),
            (1, NodeRunState::Completed),
            (2, NodeRunState::Active),
            (2, NodeRunState::Completed),
        ]
    );
}

struct FailingOrSlowSummaryModel {
    reply: String,
    fail: bool,
    summary_delay: Duration,
    seen_requests: Arc<Mutex<Vec<ModelTurnRequest>>>,
}

impl AgentModelProvider for FailingOrSlowSummaryModel {
    fn stream_turn<'a>(
        &'a self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ModelTurnResponse>> {
        let seen = Arc::clone(&self.seen_requests);
        let reply = self.reply.clone();
        Box::pin(async move {
            seen.lock().await.push(request);
            let _ = chunk_tx
                .send(ModelStreamChunk::TextDelta(reply.clone()))
                .await;
            Ok(ModelTurnResponse {
                text: reply,
                thinking: None,
                tool_calls: Vec::new(),
                usage: turn_usage(30, 10),
                finish_reason: "stop".into(),
            })
        })
    }

    fn summarize<'a>(
        &'a self,
        _system_prompt: String,
        _transcript: String,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<String>> {
        let fail = self.fail;
        let delay = self.summary_delay;
        Box::pin(async move {
            if !delay.is_zero() {
                tokio::select! {
                    () = cancel.cancelled() => return Err(fdbase_agent_zeroclaw::AgentError::Cancelled),
                    () = tokio::time::sleep(delay) => {}
                }
            }
            if fail {
                Err(fdbase_agent_zeroclaw::AgentError::Model(
                    "summary model unavailable".into(),
                ))
            } else {
                Ok("## Goal\nCompacted summary".into())
            }
        })
    }
}

#[tokio::test]
async fn compaction_protects_frozen_system_and_trailing_active_tool_pair_on_summary_and_fallback() {
    let frozen_system = "<system nonce=\"z05-freeze\">Immutable system prompt</system>";
    let build_history = || {
        let mut msgs = vec![AgentMessage::system(frozen_system)];
        for i in 0..5 {
            msgs.push(AgentMessage::user(format!(
                "older turn {i}: {}",
                "history payload ".repeat(30)
            )));
            msgs.push(AgentMessage::assistant(format!(
                "older reply {i}: {}",
                "assistant payload ".repeat(30)
            )));
        }
        msgs.push(AgentMessage::user("Run kb_search now"));
        msgs.push(AgentMessage::assistant_tool_calls(
            "Searching",
            None,
            vec![AgentToolCall {
                id: "pair_call_1".into(),
                name: "kb_search".into(),
                arguments: json!({"q": "status"}),
            }],
        ));
        msgs.push(AgentMessage::tool_result(
            "pair_call_1",
            "kb_search",
            "{\"ok\":true}",
        ));
        msgs
    };

    for (fail, delay, step_timeout) in [
        (true, Duration::ZERO, None),
        (
            false,
            Duration::from_secs(5),
            Some(Duration::from_millis(50)),
        ),
    ] {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let model = Arc::new(FailingOrSlowSummaryModel {
            reply: "Recovered after summary fallback.".into(),
            fail,
            summary_delay: delay,
            seen_requests: Arc::clone(&seen),
        });
        let engine = FdbZeroClawEngine::new(model, Arc::new(StaticToolRegistry::new()));
        let (tx, mut rx) = mpsc::channel(32);
        let res = engine
            .run_turn(
                Some("Continue".into()),
                AgentRunConfig {
                    initial_messages: build_history(),
                    step_timeout,
                    compaction: CompactionConfig {
                        max_context_tokens: 400,
                        trigger_ratio: 0.6,
                        keep_recent_turns: 2,
                        enable_llm_summary: true,
                        tool_result_max_chars: 200,
                    },
                    ..AgentRunConfig::default()
                },
                Arc::new(ChannelEventSink::new(tx)),
                CancellationToken::new(),
            )
            .await;
        assert!(matches!(res, Ok(AgentTurnOutcome::Completed { .. })));

        let mut notice = None;
        while let Ok(ev) = rx.try_recv() {
            if let AgentEvent::CompactionNotice { summarized, .. } = ev {
                notice = Some(summarized);
            }
        }
        assert_eq!(notice, Some(false));

        let reqs = seen.lock().await;
        let sent = &reqs[0].messages;
        assert_eq!(sent[0].content, frozen_system);
        assert!(sent.iter().any(|m| {
            m.role == AgentRole::Assistant && m.tool_calls.iter().any(|c| c.id == "pair_call_1")
        }));
        assert!(sent.iter().any(|m| {
            m.role == AgentRole::Tool && m.tool_call_id.as_deref() == Some("pair_call_1")
        }));
    }
}
