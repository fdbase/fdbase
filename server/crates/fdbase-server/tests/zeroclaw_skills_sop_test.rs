//! ADR-0007 Phase 2 (Z-01) verification suite:
//! 1. Space `SKILL.md` injection in both `core.chat` and `core.bots` ZeroClaw runtimes
//!    with 100% byte-identical `<system>` prefix across 3 consecutive turns (ADR-0006).
//! 2. `core.bots` `SopGraph` validation (rejecting cycles, isolated nodes, forbidden host tools,
//!    and unauthorized tools with HTTP 400) and DAG topological execution + `FlowRole::Failure`
//!    recovery edge + `AgentEvent::SopStepChanged` SSE/audit trail.

mod common;

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, header};
use chrono::Utc;
use common::{
    PG_TEST_LOCK, build_pg_app, cleanup_tenant, seed_isolated_org_and_login, send_json, send_raw,
    send_status,
};
use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentEvent, AgentEventSink, AgentMessage, AgentModelProvider, AgentResult,
    AgentRunConfig, AgentTurnOutcome, AgentUsage, FdbZeroClawEngine, FlowRole, GraphLayout,
    GraphNode, GraphWire, ModelStreamChunk, ModelTurnRequest, ModelTurnResponse, NodeKind,
    NodeRunState, PinClass, SopGraph, StaticToolRegistry, TRIGGER_NODE_BASE,
};
use fdbase_ext::SkillStore;
use fdbase_mod_bots::validate_sop_graph_json;
use fdbase_mod_chat::LlmTurnMessage;
use fdbase_proto::dto::bots::{
    BotPluginBindingDto, BotPluginBindingInput, BotSummary, BotThreadSummary, BotTriggerDto,
    CreateBotRequest, CreateBotThreadRequest, CreateBotTriggerRequest, PostBotThreadMessageRequest,
    PostBotThreadMessageResponse, RunBotTriggerRequest, RunBotTriggerResponse,
    SetBotPluginBindingsRequest,
};
use fdbase_proto::dto::chat::{
    ChatStreamEvent, ConversationSummary, CreateConversationRequest, SendMessageRequest,
};
use fdbase_proto::dto::gateway::{CreateProviderRequest, ProviderSummary};
use fdbase_proto::dto::plugins::{
    CORE_PLUGIN_BOTS, CORE_PLUGIN_TABLES, CORE_PLUGIN_WORKSPACE, PluginSummary,
    UpdatePluginStateRequest,
};
use fdbase_proto::dto::skills::{CreateSkillRequest, SkillSummary};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, MessageRole, OrgId, ProviderKind, SpaceId};
use fdbase_server::chat_bridge::{
    SessionNonceCache, assemble_gateway_turn_messages, format_space_skills_prompt,
};
use fdbase_server::zeroclaw_bridge::run_sop_graph_with_engine;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex as AsyncMutex, mpsc};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// ============================================================================
// Offline deterministic mocks & SOP graph builders
// ============================================================================

struct ScriptedModelProvider {
    turns: StdMutex<VecDeque<ModelTurnResponse>>,
    recorded: StdMutex<Vec<ModelTurnRequest>>,
}

impl ScriptedModelProvider {
    fn new(turns: Vec<ModelTurnResponse>) -> Self {
        Self {
            turns: StdMutex::new(VecDeque::from(turns)),
            recorded: StdMutex::new(Vec::new()),
        }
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
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ModelTurnResponse>> {
        self.recorded.locked().push(request);
        let next = self.turns.locked().pop_front().unwrap_or_default();
        Box::pin(async move {
            if !next.text.is_empty() {
                let _ = chunk_tx
                    .send(ModelStreamChunk::TextDelta(next.text.clone()))
                    .await;
            }
            Ok(next)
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

    fn sop_transitions(&self) -> Vec<(u32, NodeRunState)> {
        self.events
            .locked()
            .iter()
            .filter_map(|ev| match ev {
                AgentEvent::SopStepChanged { step, state, .. } => Some((*step, *state)),
                _ => None,
            })
            .collect()
    }
}

impl AgentEventSink for CollectingEventSink {
    fn emit<'a>(&'a self, event: AgentEvent) -> AgentBoxFuture<'a, ()> {
        self.events.locked().push(event);
        Box::pin(async {})
    }
}

fn model_resp(text: &str) -> ModelTurnResponse {
    ModelTurnResponse {
        text: text.to_string(),
        thinking: None,
        tool_calls: Vec::new(),
        usage: AgentUsage {
            prompt_tokens: 20,
            completion_tokens: 10,
            total_tokens: 30,
            latency_ms: 8,
            model: "test-zeroclaw".to_string(),
            context_window: None,
        },
        finish_reason: "stop".to_string(),
    }
}

fn make_skill(slug: &str, content_md: &str, enabled: bool, scan_status: &str) -> SkillSummary {
    let now = Utc::now();
    SkillSummary {
        id: Uuid::new_v4(),
        org_id: OrgId::new(),
        space_id: SpaceId::new(),
        slug: slug.to_string(),
        name: format!("Skill {slug}"),
        description: format!("Description for {slug}"),
        content_md: content_md.to_string(),
        triggers: vec!["incident".to_string(), "triage".to_string()],
        enabled,
        scan_status: scan_status.to_string(),
        created_by: None,
        created_at: now,
        updated_at: now,
    }
}

fn build_three_step_recovery_sop_graph() -> SopGraph {
    SopGraph {
        nodes: vec![
            GraphNode {
                step: TRIGGER_NODE_BASE,
                title: "Manual Trigger".to_string(),
                kind: NodeKind::Trigger,
                subtitle: None,
                trigger_index: Some(0),
                inputs: Vec::new(),
                outputs: Vec::new(),
            },
            GraphNode {
                step: 1,
                title: "Search Runbook".to_string(),
                kind: NodeKind::Step,
                subtitle: Some("Query KB runbook using `kb_search_documents`".to_string()),
                trigger_index: None,
                inputs: Vec::new(),
                outputs: Vec::new(),
            },
            GraphNode {
                step: 2,
                title: "Inspect Status Table".to_string(),
                kind: NodeKind::Step,
                subtitle: Some("List workspace tables using `tables_list`".to_string()),
                trigger_index: None,
                inputs: Vec::new(),
                outputs: Vec::new(),
            },
            GraphNode {
                step: 3,
                title: "Fallback Escalation".to_string(),
                kind: NodeKind::Step,
                subtitle: Some("Escalate incident if KB lookup fails".to_string()),
                trigger_index: None,
                inputs: Vec::new(),
                outputs: Vec::new(),
            },
        ],
        wires: vec![
            GraphWire {
                class: PinClass::Flow,
                from_step: TRIGGER_NODE_BASE,
                to_step: 1,
                flow_role: Some(FlowRole::Trigger),
                from_pin: Some("out".to_string()),
                to_pin: Some("in".to_string()),
            },
            GraphWire {
                class: PinClass::Flow,
                from_step: 1,
                to_step: 2,
                flow_role: Some(FlowRole::Sequence),
                from_pin: Some("out".to_string()),
                to_pin: Some("in".to_string()),
            },
            GraphWire {
                class: PinClass::Flow,
                from_step: 1,
                to_step: 3,
                flow_role: Some(FlowRole::Failure),
                from_pin: Some("failure".to_string()),
                to_pin: Some("in".to_string()),
            },
        ],
        diagnostics: Vec::new(),
        layout: GraphLayout::default(),
    }
}

// ============================================================================
// Offline Deterministic Tests (always run — zero PostgreSQL required)
// ============================================================================

#[tokio::test]
async fn space_skill_md_injects_outside_frozen_system_with_byte_identical_prefix_across_3_turns()
-> Result<(), Box<dyn std::error::Error>> {
    // 1. Only enabled + security-passed Space SKILL.md entries are formatted.
    let skills = vec![
        make_skill(
            "incident-triage",
            "Always cite ticket ID and severity P0-P3.",
            true,
            "safe",
        ),
        make_skill(
            "disabled-skill",
            "SECRET_DISABLED_SHOULD_NOT_APPEAR",
            false,
            "safe",
        ),
        make_skill(
            "flagged-skill",
            "SECRET_FLAGGED_SHOULD_NOT_APPEAR",
            true,
            "flagged",
        ),
    ];
    let formatted = format_space_skills_prompt(&skills, Some("Please triage incident #42"))
        .ok_or("expected formatted space skills prompt")?;
    assert!(formatted.contains("incident-triage"));
    assert!(formatted.contains("Always cite ticket ID"));
    assert!(!formatted.contains("SECRET_DISABLED_SHOULD_NOT_APPEAR"));
    assert!(!formatted.contains("SECRET_FLAGGED_SHOULD_NOT_APPEAR"));

    // 2. `assemble_gateway_turn_messages` keeps `<system>` byte-identical across 3 consecutive
    //    turns even when Space skills / dynamic context change between turns.
    let nonce_cache = SessionNonceCache::with_salt([0x77; 32]);
    let conv_id = fdbase_proto::ConversationId::new();
    let space_id = SpaceId::new();
    let nonce = nonce_cache.nonce_for_conversation(conv_id, 0).await;

    let mut gateway_systems = Vec::new();
    for turn in 1..=3 {
        let msgs = vec![
            LlmTurnMessage::text(
                MessageRole::System,
                format!("<space_skills>\n{formatted}\n</space_skills>"),
            ),
            LlmTurnMessage::text(MessageRole::User, format!("Turn {turn}: triage incident")),
        ];
        let assembled = assemble_gateway_turn_messages(&nonce, space_id, None, None, None, msgs);
        assert_eq!(assembled[0].role, "system");
        assert!(
            !assembled[0].content.contains("incident-triage"),
            "dynamic <space_skills> MUST stay outside frozen <system>"
        );
        assert!(
            assembled
                .iter()
                .skip(1)
                .any(|m| m.content.contains("incident-triage")),
            "Space SKILL.md MUST be injected in non-system context message"
        );
        gateway_systems.push(assembled[0].content.clone());
    }
    assert_eq!(gateway_systems[0].as_bytes(), gateway_systems[1].as_bytes());
    assert_eq!(gateway_systems[1].as_bytes(), gateway_systems[2].as_bytes());

    // 3. ZeroClaw engine across 3 consecutive turns with `<warm_patch kind="skills">` keeps
    //    `messages[0]` (frozen `<system>`) 100% byte-identical while delivering Space SKILL.md.
    let frozen_system = format!(
        "<system nonce=\"{}\">Frozen ZeroClaw Copilot Opening</system>",
        nonce.as_str()
    );
    let model = Arc::new(ScriptedModelProvider::new(vec![
        model_resp("Turn 1 ack [INC-101]"),
        model_resp("Turn 2 ack [INC-102]"),
        model_resp("Turn 3 ack [INC-103]"),
    ]));
    let engine = FdbZeroClawEngine::new(
        Arc::clone(&model) as Arc<dyn AgentModelProvider>,
        Arc::new(StaticToolRegistry::new()),
    );

    let mut history = vec![AgentMessage::system(&frozen_system)];
    for turn in 1..=3 {
        let user_msg = format!("Turn {turn}: triage incident INC-10{turn}");
        history.push(AgentMessage::user(&user_msg));
        let warm_patch = format!("<warm_patch kind=\"skills\">\n{formatted}\n</warm_patch>");
        let out = engine
            .run_turn(
                None,
                AgentRunConfig {
                    session_id: Some(conv_id.to_string()),
                    system_prompt: None,
                    skills_prompt: Some(formatted.clone()),
                    warm_patch: Some(warm_patch),
                    initial_messages: history.clone(),
                    ..AgentRunConfig::default()
                },
                Arc::new(CollectingEventSink::new()),
                CancellationToken::new(),
            )
            .await?;
        let AgentTurnOutcome::Completed { text, .. } = out else {
            return Err("expected Completed outcome".into());
        };
        history.push(AgentMessage::assistant(text));
    }

    let reqs = model.recorded_requests();
    assert_eq!(reqs.len(), 3);
    assert_eq!(
        reqs[0].messages[0].content.as_bytes(),
        reqs[1].messages[0].content.as_bytes()
    );
    assert_eq!(
        reqs[1].messages[0].content.as_bytes(),
        reqs[2].messages[0].content.as_bytes()
    );
    for (idx, req) in reqs.iter().enumerate() {
        assert_eq!(req.messages[0].content, frozen_system);
        assert!(
            req.messages
                .iter()
                .skip(1)
                .any(|m| m.content.contains("incident-triage")),
            "turn {} must deliver Space SKILL.md outside frozen <system>",
            idx + 1
        );
    }

    Ok(())
}

#[test]
fn sop_graph_validation_rejects_cycles_isolated_nodes_forbidden_and_unauthorized_tools_with_400()
-> Result<(), Box<dyn std::error::Error>> {
    let allowed: HashSet<String> = ["kb_search_documents", "tables_list"]
        .into_iter()
        .map(str::to_string)
        .collect();

    // 1. Valid 3-step recovery DAG passes validation.
    let valid_json = serde_json::to_value(build_three_step_recovery_sop_graph())?;
    validate_sop_graph_json(&valid_json, Some(&allowed))?;

    // 2. Cycle (1 -> 2 -> 1) returns AppError::BadRequest (HTTP 400).
    let cyclic = json!({
        "sop_name": "Cyclic SOP",
        "nodes": [
            { "step": 1, "title": "A", "kind": "step", "suggested_tools": ["kb_search_documents"] },
            { "step": 2, "title": "B", "kind": "step", "suggested_tools": ["tables_list"] }
        ],
        "wires": [
            { "from_step": 1, "from_pin": "out", "to_step": 2, "to_pin": "in", "class": "flow" },
            { "from_step": 2, "from_pin": "out", "to_step": 1, "to_pin": "in", "class": "flow" }
        ]
    });
    let err = validate_sop_graph_json(&cyclic, Some(&allowed))
        .err()
        .ok_or("expected cycle rejection")?;
    assert!(matches!(err, AppError::BadRequest(_)));
    assert_eq!(err.http_status(), 400);

    // 3. Isolated node (step 3 disconnected from 1 -> 2) returns 400.
    let isolated = json!({
        "sop_name": "Isolated SOP",
        "nodes": [
            { "step": 1, "title": "A", "kind": "step", "suggested_tools": ["kb_search_documents"] },
            { "step": 2, "title": "B", "kind": "step", "suggested_tools": ["tables_list"] },
            { "step": 3, "title": "Orphan", "kind": "step", "suggested_tools": [] }
        ],
        "wires": [
            { "from_step": 1, "from_pin": "out", "to_step": 2, "to_pin": "in", "class": "flow" }
        ]
    });
    let err = validate_sop_graph_json(&isolated, Some(&allowed))
        .err()
        .ok_or("expected isolated node rejection")?;
    assert_eq!(err.http_status(), 400);

    // 4. Forbidden host shell tool (`run_shell`) returns 400.
    let forbidden = json!({
        "sop_name": "Forbidden Tool SOP",
        "nodes": [
            { "step": 1, "title": "Exec", "kind": "step", "suggested_tools": ["run_shell"] }
        ],
        "wires": []
    });
    let err = validate_sop_graph_json(&forbidden, Some(&allowed))
        .err()
        .ok_or("expected forbidden tool rejection")?;
    assert_eq!(err.http_status(), 400);

    // 5. Unauthorized tool (`tables_create_row` not in allowed set) returns 400.
    let unauthorized = json!({
        "sop_name": "Unauthorized Tool SOP",
        "nodes": [
            { "step": 1, "title": "Write", "kind": "step", "suggested_tools": ["tables_create_row"] }
        ],
        "wires": []
    });
    let err = validate_sop_graph_json(&unauthorized, Some(&allowed))
        .err()
        .ok_or("expected unauthorized tool rejection")?;
    assert_eq!(err.http_status(), 400);

    // 6. Using `edges` instead of `wires` returns a clear 400 message.
    let edges_instead_of_wires = json!({
        "sop_name": "Wrong Edges Field",
        "nodes": [
            { "step": 1, "title": "A", "kind": "step", "suggested_tools": ["kb_search_documents"] },
            { "step": 2, "title": "B", "kind": "step", "suggested_tools": ["tables_list"] }
        ],
        "edges": [
            { "from_step": 1, "to_step": 2 }
        ]
    });
    let err = validate_sop_graph_json(&edges_instead_of_wires, Some(&allowed))
        .err()
        .ok_or("expected edges-instead-of-wires rejection")?;
    assert_eq!(err.http_status(), 400);
    assert!(
        err.to_string()
            .contains("sop_graph_json uses 'wires' instead of 'edges'"),
        "unexpected error message: {err}"
    );

    Ok(())
}

#[tokio::test]
async fn sop_graph_executes_in_dag_topological_order_and_skips_unused_failure_branch()
-> Result<(), Box<dyn std::error::Error>> {
    let graph = build_three_step_recovery_sop_graph();
    let frozen_system = "<system nonce=\"sop-dag-happy\">Frozen Bot System</system>";

    let model = Arc::new(ScriptedModelProvider::new(vec![
        model_resp("Found runbook RB-01 for latency spike."),
        model_resp("Status table confirms 2 healthy nodes."),
    ]));
    let engine = FdbZeroClawEngine::new(
        Arc::clone(&model) as Arc<dyn AgentModelProvider>,
        Arc::new(StaticToolRegistry::new()),
    );
    let sink = Arc::new(CollectingEventSink::new());

    let outcome = run_sop_graph_with_engine(
        &engine,
        &graph,
        AgentRunConfig {
            session_id: Some("sop-happy-1".to_string()),
            system_prompt: None,
            initial_messages: vec![AgentMessage::system(frozen_system)],
            ..AgentRunConfig::default()
        },
        Arc::clone(&sink) as Arc<dyn AgentEventSink>,
        CancellationToken::new(),
    )
    .await?;

    assert_eq!(outcome.executed_steps, vec![1, 2]);
    assert!(outcome.failed_steps.is_empty());
    assert!(outcome.recovery_steps.is_empty());
    assert!(outcome.final_text.contains("RB-01"));
    assert!(outcome.final_text.contains("2 healthy nodes"));
    assert_eq!(
        sink.sop_transitions(),
        vec![
            (1, NodeRunState::Active),
            (1, NodeRunState::Completed),
            (2, NodeRunState::Active),
            (2, NodeRunState::Completed),
        ]
    );

    let reqs = model.recorded_requests();
    assert_eq!(reqs.len(), 2);
    assert_eq!(
        reqs[0].messages[0].content.as_bytes(),
        reqs[1].messages[0].content.as_bytes()
    );
    assert_eq!(reqs[0].messages[0].content, frozen_system);

    Ok(())
}

#[tokio::test]
async fn sop_graph_recovers_along_failure_edge_when_step_fails()
-> Result<(), Box<dyn std::error::Error>> {
    let graph = build_three_step_recovery_sop_graph();
    let frozen_system = "<system nonce=\"sop-dag-fail\">Frozen Bot System</system>";

    let model = Arc::new(ScriptedModelProvider::new(vec![
        model_resp("[SOP_STEP_FAILED] KB index timeout"),
        model_resp("Escalated to on-call responder via fallback path."),
    ]));
    let engine = FdbZeroClawEngine::new(
        Arc::clone(&model) as Arc<dyn AgentModelProvider>,
        Arc::new(StaticToolRegistry::new()),
    );
    let sink = Arc::new(CollectingEventSink::new());

    let outcome = run_sop_graph_with_engine(
        &engine,
        &graph,
        AgentRunConfig {
            session_id: Some("sop-fail-1".to_string()),
            system_prompt: None,
            initial_messages: vec![AgentMessage::system(frozen_system)],
            ..AgentRunConfig::default()
        },
        Arc::clone(&sink) as Arc<dyn AgentEventSink>,
        CancellationToken::new(),
    )
    .await?;

    assert_eq!(outcome.executed_steps, vec![1, 3]);
    assert_eq!(outcome.failed_steps, vec![1]);
    assert_eq!(outcome.recovery_steps, vec![3]);
    assert!(outcome.final_text.contains("KB index timeout"));
    assert!(
        outcome
            .final_text
            .contains("Escalated to on-call responder")
    );
    assert_eq!(
        sink.sop_transitions(),
        vec![
            (1, NodeRunState::Active),
            (1, NodeRunState::Failed),
            (3, NodeRunState::Active),
            (3, NodeRunState::Completed),
        ]
    );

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
                guard.pop_front().unwrap_or_else(|| sse_text_turn("ok"))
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

// ============================================================================
// Full PG17 + Fake OpenAI HTTP E2E Tests
// ============================================================================

#[tokio::test]
async fn pg17_e2e_space_skill_md_active_in_chat_and_bots_with_frozen_system_across_3_turns()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let owner = seed_isolated_org_and_login(&app, &db, "z01-skills-e2e").await?;

    // 1. Create an enabled Space SKILL.md that passes the security scanner.
    let skill_store = SkillStore::new(db.clone());
    let created_skill = skill_store
        .create_skill(
            owner.org_id,
            owner.user_id,
            CreateSkillRequest {
                space_id: owner.space_id,
                slug: "incident-triage-sop".to_string(),
                name: "Incident Triage SOP".to_string(),
                description: Some("Standard incident triage checklist".to_string()),
                content_md:
                    "# Incident Triage\nAlways include severity tag SEV-1..SEV-4 and owner."
                        .to_string(),
                triggers: vec!["incident".to_string(), "triage".to_string()],
                enabled: Some(true),
            },
        )
        .await?;
    assert!(created_skill.enabled);
    assert_eq!(created_skill.scan_status, "safe");

    let fake_llm = spawn_fake_openai_server(vec![
        sse_text_turn("Chat turn 1 acknowledged [SEV-2]."),
        sse_text_turn("Chat turn 2 acknowledged [SEV-2]."),
        sse_text_turn("Chat turn 3 acknowledged [SEV-2]."),
        sse_text_turn("Bot turn 1 acknowledged [SEV-1]."),
        sse_text_turn("Bot turn 2 acknowledged [SEV-1]."),
        sse_text_turn("Bot turn 3 acknowledged [SEV-1]."),
    ])
    .await?;

    let _provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&owner.token),
        Some(&CreateProviderRequest {
            name: "Fake Z01 Skills LLM".to_string(),
            kind: ProviderKind::Ollama,
            base_url: fake_llm.base_url.clone(),
            api_key: Some("sk-fake".to_string()),
            clone_secret_from_provider_id: None,
            default_model: "z01-test".to_string(),
            models: Some(vec!["z01-test".to_string()]),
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

    // 2. Run 3 consecutive `core.chat` turns and verify Space SKILL.md + byte-identical `<system>`.
    let conv: ConversationSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/conversations",
        Some(&owner.token),
        Some(&CreateConversationRequest {
            space_id: owner.space_id,
            title: Some("Z01 Skills Chat".to_string()),
            agent_name: None,
            agent_color: None,
            provider_id: None,
            model_override: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    for turn in 1..=3 {
        let _events = send_chat_stream(
            &app,
            &owner.token,
            conv.id,
            &format!("Turn {turn}: please triage incident #{turn}"),
        )
        .await?;
    }

    // 3. Enable `core.bots`, create a ZeroClaw bot, and run 3 consecutive bot turns.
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

    let bots_base = format!("/api/v1/spaces/{}/bots", owner.space_id);
    let bot: BotSummary = send_json(
        &app,
        Method::POST,
        &bots_base,
        Some(&owner.token),
        Some(&CreateBotRequest {
            slug: "triage-bot".to_string(),
            name: "Triage Bot".to_string(),
            description: Some("Handles incident triage".to_string()),
            avatar_emoji: None,
            system_prompt: Some("You are the space incident triage bot.".to_string()),
            harness_engine: Some("zeroclaw".to_string()),
            local_harness_binding: None,
            model: Some("z01-test".to_string()),
            enabled: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let thread: BotThreadSummary = send_json(
        &app,
        Method::POST,
        &format!("{bots_base}/threads"),
        Some(&owner.token),
        Some(&CreateBotThreadRequest {
            title: "Z01 Skills Bot Thread".to_string(),
            participant_bot_ids: vec![bot.id],
            summarizer_bot_id: None,
        }),
        StatusCode::CREATED,
    )
    .await?;

    let messages_url = format!("{bots_base}/threads/{}/messages", thread.id);
    for turn in 1..=3 {
        let resp: PostBotThreadMessageResponse = send_json(
            &app,
            Method::POST,
            &messages_url,
            Some(&owner.token),
            Some(&PostBotThreadMessageRequest {
                content: format!("@triage-bot Turn {turn}: triage incident #{turn}"),
                ..Default::default()
            }),
            StatusCode::CREATED,
        )
        .await?;
        assert_eq!(resp.dispatched_bot_replies.len(), 1);
    }

    let reqs = fake_llm.recorded_requests.lock().await;
    assert_eq!(reqs.len(), 6, "expected 3 chat turns + 3 bot turns");

    // Chat: 3 consecutive turns have 100% byte-identical `<system>` AND carry Space SKILL.md.
    let chat_sys_0 = reqs[0]["messages"][0]["content"]
        .as_str()
        .ok_or("missing chat system turn 0")?;
    let chat_sys_1 = reqs[1]["messages"][0]["content"]
        .as_str()
        .ok_or("missing chat system turn 1")?;
    let chat_sys_2 = reqs[2]["messages"][0]["content"]
        .as_str()
        .ok_or("missing chat system turn 2")?;
    assert_eq!(chat_sys_0.as_bytes(), chat_sys_1.as_bytes());
    assert_eq!(chat_sys_1.as_bytes(), chat_sys_2.as_bytes());
    for (idx, req) in reqs[0..3].iter().enumerate() {
        let serialized = req["messages"].to_string();
        assert!(
            serialized.contains("incident-triage-sop") && serialized.contains("SEV-1..SEV-4"),
            "chat turn {} must inject Space SKILL.md",
            idx + 1
        );
    }

    // Bots: 3 consecutive turns have 100% byte-identical `<system>` AND carry Space SKILL.md.
    let bot_sys_0 = reqs[3]["messages"][0]["content"]
        .as_str()
        .ok_or("missing bot system turn 0")?;
    let bot_sys_1 = reqs[4]["messages"][0]["content"]
        .as_str()
        .ok_or("missing bot system turn 1")?;
    let bot_sys_2 = reqs[5]["messages"][0]["content"]
        .as_str()
        .ok_or("missing bot system turn 2")?;
    assert_eq!(bot_sys_0.as_bytes(), bot_sys_1.as_bytes());
    assert_eq!(bot_sys_1.as_bytes(), bot_sys_2.as_bytes());
    for (idx, req) in reqs[3..6].iter().enumerate() {
        let serialized = req["messages"].to_string();
        assert!(
            serialized.contains("incident-triage-sop") && serialized.contains("SEV-1..SEV-4"),
            "bot turn {} must inject Space SKILL.md",
            idx + 1
        );
    }

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}

#[tokio::test]
async fn pg17_e2e_bot_trigger_sop_graph_rejects_invalid_400_and_runs_dag_with_failure_fallback_and_audit()
-> Result<(), Box<dyn std::error::Error>> {
    let _guard = PG_TEST_LOCK.lock().await;
    let Some((state, app, db, tmp_dir)) = build_pg_app().await? else {
        return Ok(());
    };
    let owner = seed_isolated_org_and_login(&app, &db, "z01-sop-e2e").await?;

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

    let fake_llm = spawn_fake_openai_server(vec![
        sse_text_turn("[SOP_STEP_FAILED] KB index temporarily unavailable"),
        sse_text_turn("Escalated via fallback channel and notified SRE."),
    ])
    .await?;

    let _provider: ProviderSummary = send_json(
        &app,
        Method::POST,
        "/api/v1/providers",
        Some(&owner.token),
        Some(&CreateProviderRequest {
            name: "Fake Z01 SOP LLM".to_string(),
            kind: ProviderKind::Ollama,
            base_url: fake_llm.base_url.clone(),
            api_key: Some("sk-fake".to_string()),
            clone_secret_from_provider_id: None,
            default_model: "z01-sop-test".to_string(),
            models: Some(vec!["z01-sop-test".to_string()]),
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

    let bots_base = format!("/api/v1/spaces/{}/bots", owner.space_id);
    let bot: BotSummary = send_json(
        &app,
        Method::POST,
        &bots_base,
        Some(&owner.token),
        Some(&CreateBotRequest {
            slug: "sop-bot".to_string(),
            name: "SOP Orchestrator Bot".to_string(),
            description: Some("Executes deterministic SOP DAGs".to_string()),
            avatar_emoji: None,
            system_prompt: Some("Execute SOP steps accurately.".to_string()),
            harness_engine: Some("zeroclaw".to_string()),
            local_harness_binding: None,
            model: Some("z01-sop-test".to_string()),
            enabled: Some(true),
        }),
        StatusCode::CREATED,
    )
    .await?;

    let _bindings: Vec<BotPluginBindingDto> = send_json(
        &app,
        Method::PUT,
        &format!("{bots_base}/{}/bindings", bot.id),
        Some(&owner.token),
        Some(&SetBotPluginBindingsRequest {
            bindings: vec![
                BotPluginBindingInput {
                    plugin_id: CORE_PLUGIN_WORKSPACE.to_string(),
                    plugin_driver: "core".to_string(),
                    allowed_capabilities: vec!["read".to_string()],
                    required_role: Some("member".to_string()),
                    hitl_required: Some(false),
                    enabled: Some(true),
                },
                BotPluginBindingInput {
                    plugin_id: CORE_PLUGIN_TABLES.to_string(),
                    plugin_driver: "core".to_string(),
                    allowed_capabilities: vec!["read".to_string()],
                    required_role: Some("member".to_string()),
                    hitl_required: Some(false),
                    enabled: Some(true),
                },
            ],
        }),
        StatusCode::OK,
    )
    .await?;

    let create_trigger_url = format!("{bots_base}/{}/triggers", bot.id);

    // 1. Invalid SopGraphs must return HTTP 400 Bad Request.
    for (label, bad_sop) in [
        (
            "cycle",
            json!({
                "sop_name": "Cyclic",
                "nodes": [
                    { "step": 1, "title": "A", "kind": "step", "suggested_tools": ["kb_search_documents"] },
                    { "step": 2, "title": "B", "kind": "step", "suggested_tools": ["tables_list"] }
                ],
                "wires": [
                    { "from_step": 1, "from_pin": "out", "to_step": 2, "to_pin": "in", "class": "flow" },
                    { "from_step": 2, "from_pin": "out", "to_step": 1, "to_pin": "in", "class": "flow" }
                ]
            }),
        ),
        (
            "isolated_node",
            json!({
                "sop_name": "Isolated",
                "nodes": [
                    { "step": 1, "title": "A", "kind": "step", "suggested_tools": ["kb_search_documents"] },
                    { "step": 2, "title": "B", "kind": "step", "suggested_tools": ["tables_list"] },
                    { "step": 3, "title": "Orphan", "kind": "step", "suggested_tools": [] }
                ],
                "wires": [
                    { "from_step": 1, "from_pin": "out", "to_step": 2, "to_pin": "in", "class": "flow" }
                ]
            }),
        ),
        (
            "forbidden_host_tool",
            json!({
                "sop_name": "HostShell",
                "nodes": [
                    { "step": 1, "title": "Shell", "kind": "step", "suggested_tools": ["run_shell"] }
                ],
                "wires": []
            }),
        ),
        (
            "unauthorized_tool",
            json!({
                "sop_name": "UnauthorizedWrite",
                "nodes": [
                    { "step": 1, "title": "WriteRow", "kind": "step", "suggested_tools": ["tables_create_row"] }
                ],
                "wires": []
            }),
        ),
        (
            "edges_instead_of_wires",
            json!({
                "sop_name": "WrongEdgesKey",
                "nodes": [
                    { "step": 1, "title": "A", "kind": "step", "suggested_tools": ["kb_search_documents"] },
                    { "step": 2, "title": "B", "kind": "step", "suggested_tools": ["tables_list"] }
                ],
                "edges": [
                    { "from_step": 1, "to_step": 2 }
                ]
            }),
        ),
    ] {
        let (status, body) = send_status(
            &app,
            Method::POST,
            &create_trigger_url,
            Some(&owner.token),
            Some(&CreateBotTriggerRequest {
                name: format!("Invalid SOP ({label})"),
                kind: "manual".to_string(),
                cron_expr: None,
                time_zone: None,
                event_type: None,
                thread_id: None,
                prompt_template: "Run SOP".to_string(),
                sop_graph_json: Some(bad_sop),
                enabled: Some(true),
                require_hitl: Some(false),
                quiet_pass_enabled: None,
                progress_note: None,
            }),
        )
        .await?;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "invalid SOP '{label}' must return 400, got {status}: {}",
            String::from_utf8_lossy(&body)
        );
    }

    // 2. Valid 3-step DAG trigger is accepted (201 Created) and executes failure recovery edge.
    let valid_sop = serde_json::to_value(build_three_step_recovery_sop_graph())?;
    let trigger: BotTriggerDto = send_json(
        &app,
        Method::POST,
        &create_trigger_url,
        Some(&owner.token),
        Some(&CreateBotTriggerRequest {
            name: "Incident Recovery SOP".to_string(),
            kind: "manual".to_string(),
            cron_expr: None,
            time_zone: None,
            event_type: None,
            thread_id: None,
            prompt_template: "Execute incident recovery SOP for {{input_context}}".to_string(),
            sop_graph_json: Some(valid_sop),
            enabled: Some(true),
            require_hitl: Some(false),
            quiet_pass_enabled: None,
            progress_note: None,
        }),
        StatusCode::CREATED,
    )
    .await?;
    assert!(trigger.sop_graph_json.is_some());

    let run_resp: RunBotTriggerResponse = send_json(
        &app,
        Method::POST,
        &format!("{bots_base}/triggers/{}/run", trigger.id),
        Some(&owner.token),
        Some(&RunBotTriggerRequest {
            input_context: Some("checkout latency spike".to_string()),
            source: Some("manual".to_string()),
        }),
        StatusCode::OK,
    )
    .await?;
    assert_eq!(run_resp.run.status, "succeeded");
    let bot_reply = run_resp
        .posted_messages
        .iter()
        .find(|m| m.sender_type == "bot")
        .ok_or("expected bot reply message from SOP run")?;
    assert!(
        bot_reply.content.contains("Escalated via fallback channel"),
        "expected failure recovery output in bot reply, got: {}",
        bot_reply.content
    );

    // 3. Verify `bots.sop.step_changed` audit entries were recorded in PostgreSQL.
    let audit_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_logs WHERE org_id = $1 AND action = 'bots.sop.step_changed'",
    )
    .bind(owner.org_id.as_uuid())
    .fetch_one(db.pool())
    .await?;
    assert!(
        audit_count >= 4,
        "expected at least 4 bots.sop.step_changed audit rows (step 1 active/failed, step 3 active/succeeded), got {audit_count}"
    );

    state.shutdown.cancel();
    cleanup_tenant(&db, &owner, &tmp_dir).await;
    Ok(())
}
