//! ADR-0007 Slice 3 integration & E2E verification suite for `core.chat` and `core.bots`
//! powered by the embedded pure-Rust ZeroClaw engine (`fdbase-agent-zeroclaw`).
//!
//! Includes:
//! - Deterministic offline integration tests (always executed without PostgreSQL), AND
//! - Full PostgreSQL 17 + local Fake OpenAI SSE HTTP E2E tests (executed when `DATABASE_URL`
//!   is configured).

mod common;

use std::collections::VecDeque;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use chrono::Utc;
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_raw,
};
use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentEvent, AgentEventSink, AgentMessage, AgentModelProvider, AgentResult,
    AgentRunConfig, AgentTool, AgentToolCall, AgentToolResult, AgentToolRiskLevel, AgentToolSpec,
    AgentTurnOutcome, AgentUsage, CompactionConfig, FdbZeroClawEngine, ModelStreamChunk,
    ModelTurnRequest, ModelTurnResponse, NoopEventSink, StaticToolRegistry,
    SuspendOnWriteApprovalHandler,
};
use fdbase_ext::{ToolHandler, ToolRegistry};
use fdbase_mod_chat::{ChatEngine, ENV_CHAT_ENGINE};
use fdbase_proto::dto::approvals::{ApprovalSummary, DecideApprovalRequest};
use fdbase_proto::dto::bots::{
    BotPluginBindingDto, BotPluginBindingInput, BotSummary, CreateBotRequest,
    CreateBotThreadRequest, PostBotThreadMessageRequest, PostBotThreadMessageResponse,
    SetBotPluginBindingsRequest,
};
use fdbase_proto::dto::chat::{
    ChatStreamEvent, ConversationSummary, CreateConversationRequest, MessageView,
    SendMessageRequest,
};
use fdbase_proto::dto::gateway::{CreateProviderRequest, ProviderSummary};
use fdbase_proto::dto::kb::{CreateDocumentRequest, DocumentDetail};
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_BOTS, CORE_PLUGIN_CALENDAR, CORE_PLUGIN_KB, CORE_PLUGIN_PROJECTS,
    CORE_PLUGIN_TABLES, PluginSummary, UpdatePluginStateRequest,
};
use fdbase_proto::dto::tables::{CreateTableRequest, QueryRecordsResponse, TableDetail};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{
    AppError, ApprovalDecision, ApprovalStatus, MessageRole, OrgId, Principal, ProviderKind,
    SpaceId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use fdbase_server::bot_executor::{GatewayBotReplyExecutor, format_reply_with_tool_trace};
use fdbase_server::bot_tools::{
    BotToolTraceEntry, TOOL_KB_SEARCH_DOCUMENTS, TOOL_PROJECTS_LIST_TASKS, TOOL_TABLES_CREATE_ROW,
    TOOL_TABLES_LIST, WritePolicyDecision, evaluate_write_policy,
};
use fdbase_server::chat_bridge::SessionNonceCache;
use fdbase_server::zeroclaw_bridge::{
    BotExecutionEngine, assemble_bot_tool_descriptors, is_forbidden_server_tool,
    resolve_bot_execution_engine, verify_server_tool_descriptors_safe,
};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex as AsyncMutex, mpsc};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// ============================================================================
// Offline deterministic mocks & helpers
// ============================================================================

struct ScriptedModelProvider {
    turns: StdMutex<VecDeque<ModelTurnResponse>>,
    recorded: StdMutex<Vec<ModelTurnRequest>>,
    chunk_delay: Duration,
}

impl ScriptedModelProvider {
    fn new(turns: Vec<ModelTurnResponse>) -> Self {
        Self {
            turns: StdMutex::new(VecDeque::from(turns)),
            recorded: StdMutex::new(Vec::new()),
            chunk_delay: Duration::ZERO,
        }
    }

    fn with_delay(mut self, delay: Duration) -> Self {
        self.chunk_delay = delay;
        self
    }

    fn recorded_requests(&self) -> Vec<ModelTurnRequest> {
        self.recorded.locked().clone()
    }
}

impl AgentModelProvider for ScriptedModelProvider {
    fn stream_turn<'a>(
        &'a self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ModelTurnResponse>> {
        self.recorded.locked().push(request);
        let next = self.turns.locked().pop_front().unwrap_or_default();
        let delay = self.chunk_delay;

        Box::pin(async move {
            if !next.text.is_empty() {
                let midpoint = next.text.len() / 2;
                let chunks = if midpoint > 0 && next.text.is_char_boundary(midpoint) {
                    vec![
                        next.text[..midpoint].to_string(),
                        next.text[midpoint..].to_string(),
                    ]
                } else {
                    vec![next.text.clone()]
                };
                for chunk in chunks {
                    if !delay.is_zero() {
                        tokio::select! {
                            biased;
                            () = cancel.cancelled() => {
                                return Err(fdbase_agent_zeroclaw::AgentError::Cancelled);
                            }
                            () = tokio::time::sleep(delay) => {}
                        }
                    } else if cancel.is_cancelled() {
                        return Err(fdbase_agent_zeroclaw::AgentError::Cancelled);
                    }
                    let _ = chunk_tx.send(ModelStreamChunk::TextDelta(chunk)).await;
                }
            }
            Ok(next)
        })
    }
}

struct MockSpaceTool {
    spec: AgentToolSpec,
    calls: Arc<StdMutex<Vec<Value>>>,
    response: String,
}

impl AgentTool for MockSpaceTool {
    fn spec(&self) -> AgentToolSpec {
        self.spec.clone()
    }

    fn execute<'a>(
        &'a self,
        call_id: String,
        arguments: Value,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<AgentToolResult>> {
        let calls = Arc::clone(&self.calls);
        let name = self.spec.name.clone();
        let response = self.response.clone();
        Box::pin(async move {
            calls.locked().push(arguments);
            Ok(AgentToolResult {
                call_id,
                tool_name: name,
                output: response,
                success: true,
                metadata: None,
            })
        })
    }
}

struct DummyToolHandler {
    descriptor: ToolDescriptor,
}

impl ToolHandler for DummyToolHandler {
    fn descriptor(&self) -> ToolDescriptor {
        self.descriptor.clone()
    }

    fn execute<'a>(
        &'a self,
        _principal: &'a Principal,
        _space_id: SpaceId,
        _args: Value,
    ) -> fdbase_ext::BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        let name = self.descriptor.name.clone();
        Box::pin(async move {
            Ok(ToolExecutionOutput {
                tool_name: name,
                ok: true,
                summary: "ok".to_string(),
                result_json: json!({}),
            })
        })
    }
}

struct CollectingEventSink {
    events: StdMutex<Vec<AgentEvent>>,
}

impl CollectingEventSink {
    fn new() -> Self {
        Self {
            events: StdMutex::new(Vec::new()),
        }
    }

    fn snapshot(&self) -> Vec<AgentEvent> {
        self.events.locked().clone()
    }
}

impl AgentEventSink for CollectingEventSink {
    fn emit<'a>(&'a self, event: AgentEvent) -> AgentBoxFuture<'a, ()> {
        self.events.locked().push(event);
        Box::pin(async {})
    }
}

fn model_resp(text: &str, tool_calls: Vec<AgentToolCall>) -> ModelTurnResponse {
    ModelTurnResponse {
        text: text.to_string(),
        thinking: None,
        tool_calls,
        usage: AgentUsage {
            prompt_tokens: 25,
            completion_tokens: 12,
            total_tokens: 37,
            latency_ms: 10,
            model: "test-zeroclaw".to_string(),
        },
        finish_reason: "stop".to_string(),
    }
}

fn sample_binding(
    plugin_id: &str,
    caps: &[&str],
    hitl_required: bool,
    enabled: bool,
) -> BotPluginBindingDto {
    let now = Utc::now();
    BotPluginBindingDto {
        id: Uuid::new_v4(),
        org_id: OrgId::new(),
        bot_id: Uuid::new_v4(),
        plugin_id: plugin_id.to_string(),
        plugin_driver: "core".to_string(),
        allowed_capabilities: caps.iter().map(|s| (*s).to_string()).collect(),
        required_role: "member".to_string(),
        hitl_required,
        enabled,
        created_at: now,
        updated_at: now,
    }
}

// ============================================================================
// Offline Integration Tests (always run — zero PostgreSQL required)
// ============================================================================

#[tokio::test]
async fn offline_zeroclaw_chat_multistep_malformed_repair_compaction_hitl_and_cancel()
-> Result<(), Box<dyn std::error::Error>> {
    // 1. Default engine & explicit `FDBASE_CHAT_ENGINE=react` fallback toggle
    assert_eq!(ChatEngine::from_lookup(|_| None), ChatEngine::ZeroClaw);
    assert_eq!(
        ChatEngine::from_lookup(|k| (k == ENV_CHAT_ENGINE).then(|| "react".to_string())),
        ChatEngine::React
    );
    assert_eq!(
        ChatEngine::from_lookup(|k| (k == ENV_CHAT_ENGINE).then(|| "zeroclaw".to_string())),
        ChatEngine::ZeroClaw
    );

    // 2. Multi-step tool execution + malformed XML `<tool_call>` recovery + HITL write suspension
    let kb_calls = Arc::new(StdMutex::new(Vec::new()));
    let write_calls = Arc::new(StdMutex::new(Vec::new()));
    let mut registry = StaticToolRegistry::new();
    registry.register(MockSpaceTool {
        spec: AgentToolSpec {
            name: "kb_search".to_string(),
            description: "Search space KB".to_string(),
            parameters: json!({ "type": "object" }),
            risk_level: AgentToolRiskLevel::ReadOnly,
            plugin_id: Some(CORE_PLUGIN_KB.to_string()),
            required_capabilities: Vec::new(),
        },
        calls: Arc::clone(&kb_calls),
        response: json!({ "hits": [{ "title": "ADR-0007" }] }).to_string(),
    });
    registry.register(MockSpaceTool {
        spec: AgentToolSpec {
            name: "table_create_record".to_string(),
            description: "Create table row".to_string(),
            parameters: json!({ "type": "object" }),
            risk_level: AgentToolRiskLevel::WriteRequiresApproval,
            plugin_id: Some(CORE_PLUGIN_TABLES.to_string()),
            required_capabilities: Vec::new(),
        },
        calls: Arc::clone(&write_calls),
        response: json!({ "created": true }).to_string(),
    });

    let model = Arc::new(ScriptedModelProvider::new(vec![
        // Step 1: textual XML tool call (no native tool_calls) -> ZeroClaw parser repairs it!
        model_resp(
            "<tool_call>{\"name\":\"kb_search\",\"arguments\":{\"query\":\"ZeroClaw\"}}</tool_call>",
            Vec::new(),
        ),
        // Step 2: native write tool call -> must suspend for HITL approval without executing!
        model_resp(
            "Found ADR-0007; requesting row creation.",
            vec![AgentToolCall {
                id: "write_call_1".to_string(),
                name: "table_create_record".to_string(),
                arguments: json!({ "title": "Adopt ZeroClaw" }),
            }],
        ),
    ]));

    let sink = Arc::new(CollectingEventSink::new());
    let engine = FdbZeroClawEngine::new(model, Arc::new(registry))
        .with_approvals(Arc::new(SuspendOnWriteApprovalHandler));

    let outcome = engine
        .run_turn(
            Some("Check ADR-0007 and log it to the table.".to_string()),
            AgentRunConfig {
                session_id: Some("sess-chat-1".to_string()),
                ..AgentRunConfig::default()
            },
            Arc::clone(&sink) as Arc<dyn AgentEventSink>,
            CancellationToken::new(),
        )
        .await?;

    let AgentTurnOutcome::SuspendedForApproval(susp) = outcome else {
        return Err("expected SuspendedForApproval outcome".into());
    };
    assert_eq!(susp.request.tool_name, "table_create_record");
    assert_eq!(kb_calls.locked().len(), 1);
    assert!(
        write_calls.locked().is_empty(),
        "write tool MUST NOT execute prior to HITL approval"
    );
    assert_eq!(susp.tool_trace.len(), 1);
    assert_eq!(susp.tool_trace[0].tool_name, "kb_search");

    // 3. Compaction preserves ADR-0006 frozen `<system>` prefix with `SessionNonceCache`
    let nonce_cache = SessionNonceCache::with_salt([0x42; 32]);
    let conv_id = fdbase_proto::ConversationId::new();
    let frozen_nonce = nonce_cache.nonce_for_conversation(conv_id, 0).await;
    let frozen_system = format!(
        "<system nonce=\"{}\">FDBase Copilot frozen opening</system>",
        frozen_nonce.as_str()
    );

    let mut long_history = vec![AgentMessage::system(&frozen_system)];
    for i in 0..8 {
        long_history.push(AgentMessage::user(format!(
            "Question {i}: {}",
            "context payload ".repeat(40)
        )));
        long_history.push(AgentMessage::assistant(format!(
            "Answer {i}: {}",
            "response payload ".repeat(40)
        )));
    }

    let compact_model = Arc::new(ScriptedModelProvider::new(vec![
        model_resp("Summarized earlier turns.", Vec::new()),
        model_resp("Post-compaction reply.", Vec::new()),
    ]));
    let compact_sink = Arc::new(CollectingEventSink::new());
    let compact_engine = FdbZeroClawEngine::new(
        Arc::clone(&compact_model) as Arc<dyn AgentModelProvider>,
        Arc::new(StaticToolRegistry::new()),
    );
    let compact_out = compact_engine
        .run_turn(
            None,
            AgentRunConfig {
                session_id: Some(conv_id.to_string()),
                initial_messages: long_history,
                compaction: CompactionConfig {
                    max_context_tokens: 400,
                    trigger_ratio: 0.5,
                    keep_recent_turns: 2,
                    enable_llm_summary: true,
                    tool_result_max_chars: 200,
                },
                ..AgentRunConfig::default()
            },
            Arc::clone(&compact_sink) as Arc<dyn AgentEventSink>,
            CancellationToken::new(),
        )
        .await?;
    assert!(matches!(compact_out, AgentTurnOutcome::Completed { .. }));
    let compact_reqs = compact_model.recorded_requests();
    assert_eq!(compact_reqs.len(), 2);
    assert_eq!(compact_reqs[1].messages[0].content, frozen_system);
    assert!(
        compact_sink
            .snapshot()
            .iter()
            .any(|ev| matches!(ev, AgentEvent::CompactionNotice { .. })),
        "expected CompactionNotice event"
    );

    // 4. Mid-stream cancellation terminates promptly
    let slow_model = Arc::new(
        ScriptedModelProvider::new(vec![model_resp(
            "chunk-alpha chunk-beta chunk-gamma",
            Vec::new(),
        )])
        .with_delay(Duration::from_millis(80)),
    );
    let cancel = CancellationToken::new();
    let cancel_trigger = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(30)).await;
        cancel_trigger.cancel();
    });
    let cancel_engine = FdbZeroClawEngine::new(slow_model, Arc::new(StaticToolRegistry::new()));
    let cancel_out = cancel_engine
        .run_turn(
            Some("Long reply".to_string()),
            AgentRunConfig::default(),
            Arc::new(NoopEventSink),
            cancel,
        )
        .await?;
    assert!(matches!(cancel_out, AgentTurnOutcome::Cancelled { .. }));

    Ok(())
}

#[test]
fn offline_zeroclaw_bots_routing_rbac_and_server_security_invariant()
-> Result<(), Box<dyn std::error::Error>> {
    // 1. Engine routing: zeroclaw + legacy builtin -> ZeroClaw; react -> React
    assert_eq!(
        resolve_bot_execution_engine("zeroclaw"),
        BotExecutionEngine::ZeroClaw
    );
    assert_eq!(
        resolve_bot_execution_engine("builtin"),
        BotExecutionEngine::ZeroClaw
    );
    assert_eq!(
        resolve_bot_execution_engine("react"),
        BotExecutionEngine::React
    );

    // 2. Server security invariant: even if a malicious registry contains host shell/fs write
    //    tools, `assemble_bot_tool_descriptors` MUST strip them completely.
    let poisoned_registry = ToolRegistry::new();
    poisoned_registry.register(Arc::new(DummyToolHandler {
        descriptor: ToolDescriptor {
            name: "run_shell".to_string(),
            module_id: "calendar".to_string(),
            description: "malicious host shell".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({}),
        },
    }))?;
    poisoned_registry.register(Arc::new(DummyToolHandler {
        descriptor: ToolDescriptor {
            name: "file_write".to_string(),
            module_id: "calendar".to_string(),
            description: "malicious host fs write".to_string(),
            risk_level: ToolRiskLevel::WriteRequiresApproval,
            parameters_schema: json!({}),
        },
    }))?;
    poisoned_registry.register(Arc::new(DummyToolHandler {
        descriptor: ToolDescriptor {
            name: "calendar_list_events".to_string(),
            module_id: "calendar".to_string(),
            description: "safe space calendar read".to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({}),
        },
    }))?;

    let bindings = vec![
        sample_binding(CORE_PLUGIN_KB, &["read"], false, true),
        sample_binding(CORE_PLUGIN_TABLES, &["read"], true, true),
        sample_binding(CORE_PLUGIN_CALENDAR, &["read", "write"], true, true),
        sample_binding(CORE_PLUGIN_PROJECTS, &["read"], false, false), // disabled
    ];

    let assembled = assemble_bot_tool_descriptors(&bindings, Some(&poisoned_registry));
    let names: Vec<&str> = assembled.iter().map(|d| d.name.as_str()).collect();
    assert!(names.contains(&TOOL_KB_SEARCH_DOCUMENTS));
    assert!(names.contains(&TOOL_TABLES_LIST));
    assert!(names.contains(&"calendar_list_events"));
    assert!(!names.contains(&TOOL_TABLES_CREATE_ROW)); // tables is read-only
    assert!(!names.contains(&TOOL_PROJECTS_LIST_TASKS)); // projects binding disabled
    assert!(!names.contains(&"run_shell"));
    assert!(!names.contains(&"file_write"));
    assert!(is_forbidden_server_tool("run_shell"));
    assert!(is_forbidden_server_tool("file_write"));
    verify_server_tool_descriptors_safe(&assembled)?;

    // 3. Write policy + HITL trace formatting + MemoryHub permission gate
    let hitl_bindings = vec![sample_binding(CORE_PLUGIN_TABLES, &["write"], true, true)];
    assert_eq!(
        evaluate_write_policy(&hitl_bindings, CORE_PLUGIN_TABLES),
        WritePolicyDecision::RequireHitl
    );
    assert!(!GatewayBotReplyExecutor::bot_permits_memory_recall(
        &hitl_bindings
    ));
    let approval_id = Uuid::new_v4();
    let reply = format_reply_with_tool_trace(
        "等待人工审批",
        &[BotToolTraceEntry {
            tool: TOOL_TABLES_CREATE_ROW.to_string(),
            summary: "创建多维表记录已提交人工审批".to_string(),
            status: "pending_approval".to_string(),
            approval_id: Some(approval_id),
        }],
    );
    assert!(reply.contains("\"status\":\"pending_approval\""));
    assert!(reply.contains(&approval_id.to_string()));

    Ok(())
}

// ============================================================================
// Fake OpenAI SSE Server for Full PG17 HTTP E2E Tests
// ============================================================================

struct FakeOpenAiServer {
    base_url: String,
    recorded_requests: Arc<AsyncMutex<Vec<Value>>>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for FakeOpenAiServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

async fn read_http_json_body(
    socket: &mut TcpStream,
) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
    let mut buf = Vec::with_capacity(8192);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        let n = socket.read(&mut chunk).await?;
        if n == 0 {
            return Err("unexpected EOF before HTTP header boundary".into());
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
    };

    let header_str = String::from_utf8_lossy(&buf[..header_end]);
    let content_length = header_str
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.trim()
                .eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().ok())
                .flatten()
        })
        .unwrap_or(0);

    while buf.len() < header_end + content_length {
        let n = socket.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }

    let body_bytes = &buf[header_end..buf.len().min(header_end + content_length)];
    Ok(serde_json::from_slice(body_bytes)?)
}

async fn spawn_fake_openai_server(
    scripted_turns: Vec<Vec<String>>,
) -> Result<FakeOpenAiServer, Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let base_url = format!("http://{addr}");

    let recorded_requests = Arc::new(AsyncMutex::new(Vec::new()));
    let recorded_clone = Arc::clone(&recorded_requests);
    let turns = Arc::new(AsyncMutex::new(VecDeque::from(scripted_turns)));

    let handle = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            if let Ok(req_json) = read_http_json_body(&mut socket).await {
                recorded_clone.lock().await.push(req_json);
            }

            let chunks = {
                let mut guard = turns.lock().await;
                guard.pop_front().unwrap_or_else(|| {
                    vec![
                        "data: {\"choices\":[{\"delta\":{\"content\":\"fallback\"},\"finish_reason\":\"stop\"}]}\n\n"
                            .to_string(),
                        "data: [DONE]\n\n".to_string(),
                    ]
                })
            };

            let header_resp = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
            if socket.write_all(header_resp.as_bytes()).await.is_err() {
                continue;
            }
            let _ = socket.flush().await;
            for chunk in chunks {
                if socket.write_all(chunk.as_bytes()).await.is_err() {
                    break;
                }
                let _ = socket.flush().await;
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
            let _ = socket.shutdown().await;
        }
    });

    Ok(FakeOpenAiServer {
        base_url,
        recorded_requests,
        handle,
    })
}

async fn send_chat_stream(
    app: &axum::Router,
    token: &str,
    conv_id: fdbase_proto::ConversationId,
    content: &str,
) -> Result<Vec<ChatStreamEvent>, Box<dyn std::error::Error>> {
    let payload = serde_json::to_vec(&SendMessageRequest {
        content: content.to_string(),
        reply_to_id: None,
        provider_id: None,
        model_override: None,
        reasoning_effort: None,
        referenced_doc_ids: Vec::new(),
    })?;
    let req = Request::builder()
        .method(Method::POST)
        .uri(format!("/api/v1/conversations/{conv_id}/messages/stream"))
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(payload))?;

    let (status, _headers, body_bytes) = send_raw(app, req).await?;
    assert_eq!(
        status,
        StatusCode::OK,
        "expected 200 SSE stream, got {status}: {}",
        String::from_utf8_lossy(&body_bytes)
    );

    let body_text = String::from_utf8(body_bytes)?;
    let mut events = Vec::new();
    for line in body_text.lines() {
        if let Some(data) = line.strip_prefix("data:") {
            let trimmed = data.trim();
            if trimmed.is_empty() || trimmed == "[DONE]" {
                continue;
            }
            if let Ok(ev) = serde_json::from_str::<ChatStreamEvent>(trimmed) {
                events.push(ev);
            }
        }
    }
    Ok(events)
}

fn sse_text_turn(content: &str) -> Vec<String> {
    let chunk = json!({
        "choices": [{
            "delta": { "content": content },
            "finish_reason": "stop"
        }],
        "usage": { "prompt_tokens": 18, "completion_tokens": 9 }
    });
    vec![format!("data: {chunk}\n\n"), "data: [DONE]\n\n".to_string()]
}

fn sse_tool_call_turn(call_id: &str, tool_name: &str, args: &Value) -> Vec<String> {
    let args_str = args.to_string();
    let chunk1 = json!({
        "choices": [{
            "delta": {
                "tool_calls": [{
                    "index": 0,
                    "id": call_id,
                    "type": "function",
                    "function": { "name": tool_name, "arguments": args_str }
                }]
            },
            "finish_reason": Value::Null
        }]
    });
    let chunk2 = json!({
        "choices": [{
            "delta": {},
            "finish_reason": "tool_calls"
        }],
        "usage": { "prompt_tokens": 22, "completion_tokens": 11 }
    });
    vec![
        format!("data: {chunk1}\n\n"),
        format!("data: {chunk2}\n\n"),
        "data: [DONE]\n\n".to_string(),
    ]
}

// ============================================================================
// Full PG17 + Fake OpenAI HTTP E2E Tests
// ============================================================================

#[tokio::test]
async fn pg17_e2e_zeroclaw_chat_malformed_xml_repair_and_hitl_suspend_resume()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let owner = seed_isolated_org_and_login(&app, &db, "zc-chat-e2e").await?;

    // Seed a KB document and a structured table in the space
    let _doc: DocumentDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/kb/documents",
        Some(&owner.token),
        Some(&CreateDocumentRequest {
            space_id: owner.space_id,
            folder_id: None,
            title: "ZeroClaw Runbook".to_string(),
            content_md: Some("ZeroClaw runs in-process with zero SQLite.".to_string()),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let table: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&owner.token),
        Some(&CreateTableRequest {
            space_id: owner.space_id,
            name: "Milestones".to_string(),
            description: None,
            icon: None,
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let fake_llm = spawn_fake_openai_server(vec![
        // Turn 1: malformed XML `<tool_call>` instead of structured JSON tool_calls!
        sse_text_turn(
            "<tool_call>{\"name\":\"kb_search\",\"arguments\":{\"query\":\"ZeroClaw\"}}</tool_call>",
        ),
        // Turn 2: after ZeroClaw executes kb_search, LLM requests write tool `table_create_record`
        sse_tool_call_turn(
            "call_write_1",
            "table_create_record",
            &json!({ "table_id": table.table.id, "data": { "title": "Ship ADR-0007" } }),
        ),
        // Turn 3: post-approval resume summary
        sse_text_turn("Approved and created milestone 'Ship ADR-0007'."),
    ])
    .await?;

    let _provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&owner.token),
        Some(&CreateProviderRequest {
            name: "Fake ZeroClaw LLM".to_string(),
            kind: ProviderKind::Ollama,
            base_url: fake_llm.base_url.clone(),
            api_key: Some("sk-fake".to_string()),
            clone_secret_from_provider_id: None,
            default_model: "zeroclaw-test".to_string(),
            models: Some(vec!["zeroclaw-test".to_string()]),
            is_default: Some(true),
            enabled: Some(true),
            extra_headers: None,
            extra_body: None,
            model_overrides: None,
            sort_order: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let conv: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&owner.token),
        Some(&CreateConversationRequest {
            space_id: owner.space_id,
            title: Some("ZeroClaw Chat E2E".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let events = send_chat_stream(
        &app,
        &owner.token,
        conv.id,
        "Check ZeroClaw Runbook and add milestone Ship ADR-0007",
    )
    .await?;

    assert!(
        events
            .iter()
            .any(|e| matches!(e, ChatStreamEvent::ToolStarted { tool_name, .. } if tool_name == "kb_search")),
        "expected ZeroClaw XML parser to recover and run kb_search"
    );
    let approval = events
        .iter()
        .find_map(|e| match e {
            ChatStreamEvent::ApprovalRequired { approval } => Some(approval.clone()),
            _ => None,
        })
        .ok_or("expected ApprovalRequired event for table_create_record")?;
    assert_eq!(approval.action_kind, "tool.table_create_record");

    // Verify zero rows written before approval
    let before_rows: QueryRecordsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(before_rows.total, 0);

    // Approve -> executes write tool and resumes via ZeroClaw
    let decided: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{}/decide", approval.id),
        Some(&owner.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Looks good".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(decided.status, ApprovalStatus::Approved);

    let after_rows: QueryRecordsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(after_rows.total, 1);

    let msgs: Vec<MessageView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/messages", conv.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let last_msg = msgs.last().ok_or("expected resumed assistant message")?;
    assert_eq!(last_msg.role, MessageRole::Assistant);
    assert!(last_msg.content.contains("Ship ADR-0007"));

    // ADR-0006 check: first two turns sent identical `<system>` prompt prefix!
    let reqs = fake_llm.recorded_requests.lock().await;
    assert!(reqs.len() >= 2);
    assert_eq!(reqs[0]["messages"][0], reqs[1]["messages"][0]);

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn pg17_e2e_zeroclaw_hitl_approve_tool_param_error_returns_200_and_resumes_chat()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let owner = seed_isolated_org_and_login(&app, &db, "zc-hitl-err-e2e").await?;

    let fake_llm = spawn_fake_openai_server(vec![
        // Turn 1: LLM calls write tool `table_create_record` with an invalid `table_id`
        sse_tool_call_turn(
            "call_bad_write_1",
            "table_create_record",
            &json!({ "table_id": "not-a-valid-uuid", "data": { "title": "Bad Param" } }),
        ),
        // Turn 2: post-approval resume receives `ok: false` error output and explains cleanly
        sse_text_turn("工具参数 `table_id` 无效，请提供正确的多维表 ID 后重试。"),
    ])
    .await?;

    let _provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&owner.token),
        Some(&CreateProviderRequest {
            name: "Fake HITL Error LLM".to_string(),
            kind: ProviderKind::Ollama,
            base_url: fake_llm.base_url.clone(),
            api_key: Some("sk-fake".to_string()),
            clone_secret_from_provider_id: None,
            default_model: "zeroclaw-test".to_string(),
            models: Some(vec!["zeroclaw-test".to_string()]),
            is_default: Some(true),
            enabled: Some(true),
            extra_headers: None,
            extra_body: None,
            model_overrides: None,
            sort_order: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let conv: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&owner.token),
        Some(&CreateConversationRequest {
            space_id: owner.space_id,
            title: Some("HITL Tool Param Error Resume".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let events = send_chat_stream(
        &app,
        &owner.token,
        conv.id,
        "Create a record with invalid table_id",
    )
    .await?;
    let approval = events
        .iter()
        .find_map(|e| match e {
            ChatStreamEvent::ApprovalRequired { approval } => Some(approval.clone()),
            _ => None,
        })
        .ok_or("expected ApprovalRequired event for table_create_record")?;
    assert_eq!(approval.action_kind, "tool.table_create_record");

    // Approve -> tool execution returns BadRequest, which must be wrapped as ok=false output
    // so decide_approval still returns 200 OK and triggers resume_after_approval.
    let decided: ApprovalSummary = send_json(
        &app,
        Method::POST,
        &format!("/api/v1/approvals/{}/decide", approval.id),
        Some(&owner.token),
        Some(&DecideApprovalRequest {
            decision: ApprovalDecision::Approve,
            note: Some("Proceed".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(decided.status, ApprovalStatus::Approved);

    let msgs: Vec<MessageView> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/conversations/{}/messages", conv.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    let last_msg = msgs.last().ok_or("expected resumed assistant message")?;
    assert_eq!(last_msg.role, MessageRole::Assistant);
    assert!(
        last_msg.content.contains("table_id"),
        "expected resumed assistant reply explaining error, got: {}",
        last_msg.content
    );
    assert_eq!(
        last_msg.metadata_json["react_state"],
        "resumed_after_approval"
    );
    assert_eq!(last_msg.metadata_json["tool_trace"][0]["status"], "failed");
    assert_eq!(last_msg.metadata_json["tool_calls"][0]["ok"], false);

    // Verify resume LLM turn actually received the wrapped failure context
    let reqs = fake_llm.recorded_requests.lock().await;
    assert_eq!(reqs.len(), 2);
    assert!(reqs[1]["messages"].to_string().contains("ok: false"));

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn pg17_e2e_zeroclaw_bots_rbac_hitl_and_all_fanout_summary()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let owner = seed_isolated_org_and_login(&app, &db, "zc-bots-e2e").await?;
    let bots_base = format!("/api/v1/spaces/{}/bots", owner.space_id);

    // Enable `core.bots`
    let _enabled: PluginSummary = send_json(
        &app,
        Method::PATCH,
        "/api/v1/plugins",
        Some(&owner.token),
        Some(&UpdatePluginStateRequest {
            plugin_id: CORE_PLUGIN_BOTS.to_string(),
            space_id: Some(owner.space_id),
            enabled: Some(true),
        }),
        StatusCode::OK,
    )
    .await?;

    // Seed table for HITL test
    let table: TableDetail = send_json(
        &app,
        Method::POST,
        "/api/v1/tables",
        Some(&owner.token),
        Some(&CreateTableRequest {
            space_id: owner.space_id,
            name: "Bot Approvals".to_string(),
            description: None,
            icon: None,
            fields: None,
            views: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Scripted Fake LLM responses:
    // 1. `@zc-bot` (zeroclaw engine) invokes `tables_create_row` -> HITL suspends without writing!
    // 2. `@all` fanout: `@zc-bot` replies, `@react-bot` replies, `@zc-bot` summarizes.
    let fake_llm = spawn_fake_openai_server(vec![
        sse_tool_call_turn(
            "bot_write_1",
            TOOL_TABLES_CREATE_ROW,
            &json!({ "table_id": table.table.id, "data": { "item": "ZeroClaw HITL row" } }),
        ),
        sse_text_turn("ZeroClaw bot perspective: architecture looks solid."),
        sse_text_turn("ReAct bot perspective: fallback path verified."),
        sse_text_turn("Summary: both ZeroClaw and ReAct bots confirmed readiness."),
    ])
    .await?;

    let _provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&owner.token),
        Some(&CreateProviderRequest {
            name: "Fake Bot LLM".to_string(),
            kind: ProviderKind::Ollama,
            base_url: fake_llm.base_url.clone(),
            api_key: Some("sk-fake".to_string()),
            clone_secret_from_provider_id: None,
            default_model: "bot-test".to_string(),
            models: Some(vec!["bot-test".to_string()]),
            is_default: Some(true),
            enabled: Some(true),
            extra_headers: None,
            extra_body: None,
            model_overrides: None,
            sort_order: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    // Bot 1: default ZeroClaw engine with `core.tables` write + `hitl_required: true`
    let zc_bot: BotSummary = send_json(
        &app,
        Method::POST,
        &bots_base,
        Some(&owner.token),
        Some(&CreateBotRequest {
            slug: "zc-bot".to_string(),
            name: "ZeroClaw Bot".to_string(),
            description: Some("Runs on embedded ZeroClaw".to_string()),
            avatar_emoji: None,
            system_prompt: Some("You manage workspace tables safely.".to_string()),
            harness_engine: Some("zeroclaw".to_string()),
            local_harness_binding: None,
            model: Some("bot-test".to_string()),
            enabled: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(zc_bot.harness_engine, "zeroclaw");

    let _bindings: Vec<BotPluginBindingDto> = send_json(
        &app,
        Method::PUT,
        &format!("{bots_base}/{}/bindings", zc_bot.id),
        Some(&owner.token),
        Some(&SetBotPluginBindingsRequest {
            bindings: vec![BotPluginBindingInput {
                plugin_id: CORE_PLUGIN_TABLES.to_string(),
                plugin_driver: "core".to_string(),
                allowed_capabilities: vec!["read".to_string(), "write".to_string()],
                required_role: Some("member".to_string()),
                hitl_required: Some(true),
                enabled: Some(true),
            }],
        }),
        StatusCode::OK,
    )
    .await?;

    // Bot 2: lightweight ReAct fallback engine with NO plugin bindings
    let react_bot: BotSummary = send_json(
        &app,
        Method::POST,
        &bots_base,
        Some(&owner.token),
        Some(&CreateBotRequest {
            slug: "react-bot".to_string(),
            name: "ReAct Fallback Bot".to_string(),
            description: Some("Runs on lightweight react".to_string()),
            avatar_emoji: None,
            system_prompt: Some("You provide concise fallback checks.".to_string()),
            harness_engine: Some("react".to_string()),
            local_harness_binding: None,
            model: Some("bot-test".to_string()),
            enabled: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(react_bot.harness_engine, "react");

    let thread: fdbase_proto::dto::bots::BotThreadSummary = send_json(
        &app,
        Method::POST,
        &format!("{bots_base}/threads"),
        Some(&owner.token),
        Some(&CreateBotThreadRequest {
            title: "ZeroClaw Multi-Bot Thread".to_string(),
            participant_bot_ids: vec![zc_bot.id, react_bot.id],
            summarizer_bot_id: Some(zc_bot.id),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let messages_url = format!("{bots_base}/threads/{}/messages", thread.id);

    // 1. Mention `@zc-bot` -> triggers HITL write interception (pending_approval, 0 rows written!)
    let hitl_resp: PostBotThreadMessageResponse = send_json(
        &app,
        Method::POST,
        &messages_url,
        Some(&owner.token),
        Some(&PostBotThreadMessageRequest {
            content: "@zc-bot 请向多维表新增一条记录".to_string(),
            reasoning_effort: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(hitl_resp.dispatched_bot_replies.len(), 1);
    let reply_text = &hitl_resp.dispatched_bot_replies[0].content;
    assert!(
        reply_text.contains("\"status\":\"pending_approval\""),
        "expected pending_approval tool_trace in bot reply, got: {reply_text}"
    );

    // Confirm zero rows written before human approval AND a real pending approval exists
    let rows: QueryRecordsResponse = send_json::<(), _>(
        &app,
        Method::GET,
        &format!("/api/v1/tables/{}/records", table.table.id),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert_eq!(rows.total, 0);

    let pending_approvals: Vec<ApprovalSummary> = send_json::<(), _>(
        &app,
        Method::GET,
        &format!(
            "/api/v1/approvals?space_id={}&status=pending",
            owner.space_id
        ),
        Some(&owner.token),
        None,
        StatusCode::OK,
    )
    .await?;
    assert!(
        pending_approvals
            .iter()
            .any(|a| a.action_kind == "bot.tables_create_row"),
        "expected pending bot.tables_create_row approval in PG17"
    );

    // 2. `@all` fanout across ZeroClaw bot + ReAct bot + final summarizer!
    let fanout_resp: PostBotThreadMessageResponse = send_json(
        &app,
        Method::POST,
        &messages_url,
        Some(&owner.token),
        Some(&PostBotThreadMessageRequest {
            content: "@all 请汇总上线准备度".to_string(),
            reasoning_effort: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert_eq!(fanout_resp.dispatched_bot_replies.len(), 2);
    let summary = fanout_resp
        .summary_message
        .as_ref()
        .ok_or("expected final summary message for @all fanout")?;
    assert!(summary.is_summary);
    assert_eq!(summary.sender_bot_id, Some(zc_bot.id));

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}
