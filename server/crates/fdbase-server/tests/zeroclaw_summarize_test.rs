//! ADR-0007 Phase 2 (Z-05) integration tests for ZeroClaw LLM summary compaction,
//! ADR-0006 frozen `<system>` preservation, active tool-call pair protection, and
//! graceful fallback to deterministic trimming on summary errors or timeouts.

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use fdbase_agent_zeroclaw::{
    AgentBoxFuture, AgentError, AgentEvent, AgentEventSink, AgentFinishReason, AgentMessage,
    AgentModelProvider, AgentResult, AgentRole, AgentRunConfig, AgentToolCall, AgentTurnOutcome,
    AgentUsage, CompactionConfig, FdbZeroClawEngine, ModelStreamChunk, ModelTurnRequest,
    ModelTurnResponse, SUMMARY_CRUMB_PREFIX, SUMMARY_SYSTEM_PROMPT, StaticToolRegistry,
    prune_orphaned_tool_messages,
};
use fdbase_proto::sync::LockExt;
use fdbase_server::chat_bridge::SessionNonceCache;
use serde_json::json;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
enum SummaryBehavior {
    ReturnText(String),
    Fail(String),
    Hang(Duration),
    Empty,
}

struct SummaryTestModelProvider {
    turns: StdMutex<VecDeque<ModelTurnResponse>>,
    recorded_turns: StdMutex<Vec<ModelTurnRequest>>,
    recorded_summaries: StdMutex<Vec<(String, String)>>,
    summary_calls: AtomicUsize,
    summary_behavior: SummaryBehavior,
}

impl SummaryTestModelProvider {
    fn new(turns: Vec<ModelTurnResponse>, summary_behavior: SummaryBehavior) -> Self {
        Self {
            turns: StdMutex::new(VecDeque::from(turns)),
            recorded_turns: StdMutex::new(Vec::new()),
            recorded_summaries: StdMutex::new(Vec::new()),
            summary_calls: AtomicUsize::new(0),
            summary_behavior,
        }
    }

    fn recorded_turns(&self) -> Vec<ModelTurnRequest> {
        self.recorded_turns.locked().clone()
    }

    fn recorded_summaries(&self) -> Vec<(String, String)> {
        self.recorded_summaries.locked().clone()
    }

    fn summary_call_count(&self) -> usize {
        self.summary_calls.load(Ordering::SeqCst)
    }
}

impl AgentModelProvider for SummaryTestModelProvider {
    fn stream_turn<'a>(
        &'a self,
        request: ModelTurnRequest,
        chunk_tx: mpsc::Sender<ModelStreamChunk>,
        _cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<ModelTurnResponse>> {
        self.recorded_turns.locked().push(request);
        let resp = self.turns.locked().pop_front().unwrap_or_default();
        Box::pin(async move {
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
        system_prompt: String,
        transcript: String,
        cancel: CancellationToken,
    ) -> AgentBoxFuture<'a, AgentResult<String>> {
        self.summary_calls.fetch_add(1, Ordering::SeqCst);
        self.recorded_summaries
            .locked()
            .push((system_prompt, transcript));
        let behavior = self.summary_behavior.clone();
        Box::pin(async move {
            match behavior {
                SummaryBehavior::ReturnText(s) => Ok(s),
                SummaryBehavior::Empty => Ok("   \n\t  ".to_string()),
                SummaryBehavior::Fail(msg) => Err(AgentError::Model(msg)),
                SummaryBehavior::Hang(delay) => {
                    tokio::select! {
                        () = cancel.cancelled() => Err(AgentError::Cancelled),
                        () = tokio::time::sleep(delay) => Ok("too late summary".to_string()),
                    }
                }
            }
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

fn ok_turn_response(text: &str) -> ModelTurnResponse {
    ModelTurnResponse {
        text: text.to_string(),
        thinking: None,
        tool_calls: Vec::new(),
        usage: AgentUsage {
            prompt_tokens: 40,
            completion_tokens: 18,
            total_tokens: 58,
            latency_ms: 8,
            model: "test-z05".to_string(),
            context_window: None,
        },
        finish_reason: "stop".to_string(),
    }
}

/// Builds an over-threshold conversation containing:
/// - Leading frozen `<system>` message (with ADR-0006 `SessionNonceCache` nonce)
/// - 6 older turns of substantial payload
/// - A trailing recent active turn containing an `Assistant(tool_calls)` + `Tool(result)` pair
async fn build_over_threshold_history_with_active_tool_pair() -> (String, Vec<AgentMessage>) {
    let nonce_cache = SessionNonceCache::with_salt([0x5A; 32]);
    let conv_id = fdbase_proto::ConversationId::new();
    let nonce = nonce_cache.nonce_for_conversation(conv_id, 0).await;
    let frozen_system = format!(
        "<system nonce=\"{}\">FDBase frozen system instructions for ADR-0006</system>",
        nonce.as_str()
    );

    let mut messages = vec![AgentMessage::system(&frozen_system)];
    for i in 0..6 {
        messages.push(AgentMessage::user(format!(
            "Historical question #{i}: {}",
            "detailed domain context ".repeat(28)
        )));
        messages.push(AgentMessage::assistant(format!(
            "Historical answer #{i}: {}",
            "detailed assistant analysis ".repeat(28)
        )));
    }

    // Recent active turn with a live assistant tool_call + matching tool_result pair.
    messages.push(AgentMessage::user(
        "Check the latest deployment status in kb_search.",
    ));
    messages.push(AgentMessage::assistant_tool_calls(
        "Looking up deployment status.",
        None,
        vec![AgentToolCall {
            id: "active_call_42".to_string(),
            name: "kb_search".to_string(),
            arguments: json!({ "query": "deployment status" }),
        }],
    ));
    messages.push(AgentMessage::tool_result(
        "active_call_42",
        "kb_search",
        "{\"hits\":[{\"title\":\"Deploy v1.2\",\"status\":\"green\"}]}",
    ));

    (frozen_system, messages)
}

fn assert_system_and_active_tool_pair_intact(
    sent: &[AgentMessage],
    frozen_system: &str,
) -> Result<(), Box<dyn std::error::Error>> {
    // 1. Leading `<system>` MUST be 100% byte-for-byte unchanged (ADR-0006).
    let first = sent.first().ok_or("expected non-empty message list")?;
    assert_eq!(first.role, AgentRole::System);
    assert_eq!(first.content, frozen_system);
    assert_eq!(
        sent.iter().filter(|m| m.role == AgentRole::System).count(),
        1,
        "only the original frozen <system> message may exist"
    );

    // 2. Active trailing tool_call + tool_result pair MUST remain paired and intact.
    let assistant_idx = sent
        .iter()
        .position(|m| {
            m.role == AgentRole::Assistant
                && m.tool_calls.iter().any(|tc| tc.id == "active_call_42")
        })
        .ok_or("expected active assistant tool_call 'active_call_42' to be preserved")?;
    let tool_idx = sent
        .iter()
        .position(|m| {
            m.role == AgentRole::Tool && m.tool_call_id.as_deref() == Some("active_call_42")
        })
        .ok_or("expected active tool_result 'active_call_42' to be preserved")?;
    assert!(
        assistant_idx < tool_idx,
        "assistant tool_call must precede matching tool_result"
    );

    // 3. Zero orphaned tool messages anywhere in the compacted history.
    let mut clone_check = sent.to_vec();
    let pruned = prune_orphaned_tool_messages(&mut clone_check);
    assert!(
        pruned.is_empty(),
        "compacted history must contain zero orphaned tool messages, found: {pruned:?}"
    );
    let call_ids: HashSet<&str> = sent
        .iter()
        .flat_map(|m| m.tool_calls.iter().map(|tc| tc.id.as_str()))
        .collect();
    assert!(call_ids.contains("active_call_42"));
    Ok(())
}

#[tokio::test]
async fn summarize_compaction_invokes_provider_emits_summarized_true_and_protects_system_and_tool_pair()
-> Result<(), Box<dyn std::error::Error>> {
    let (frozen_system, history) = build_over_threshold_history_with_active_tool_pair().await;
    let model = Arc::new(SummaryTestModelProvider::new(
        vec![ok_turn_response(
            "Deployment v1.2 is green based on kb_search.",
        )],
        SummaryBehavior::ReturnText(
            "## Goal\nTrack deployment readiness.\n## Progress\nReviewed 6 historical turns."
                .to_string(),
        ),
    ));
    let sink = Arc::new(CollectingEventSink::new());
    let engine = FdbZeroClawEngine::new(
        Arc::clone(&model) as Arc<dyn AgentModelProvider>,
        Arc::new(StaticToolRegistry::new()),
    );

    let outcome = engine
        .run_turn(
            Some("Summarize current deployment health.".to_string()),
            AgentRunConfig {
                initial_messages: history,
                compaction: CompactionConfig {
                    max_context_tokens: 450,
                    trigger_ratio: 0.6,
                    keep_recent_turns: 2,
                    enable_llm_summary: true,
                    tool_result_max_chars: 300,
                },
                ..AgentRunConfig::default()
            },
            Arc::clone(&sink) as Arc<dyn AgentEventSink>,
            CancellationToken::new(),
        )
        .await?;

    match outcome {
        AgentTurnOutcome::Completed {
            text,
            finish_reason,
            ..
        } => {
            assert_eq!(finish_reason, AgentFinishReason::Completed);
            assert!(text.contains("Deployment v1.2 is green"));
        }
        other => return Err(format!("expected Completed, got {other:?}").into()),
    }

    // Verify summarize() was actually invoked with SUMMARY_SYSTEM_PROMPT.
    assert_eq!(model.summary_call_count(), 1);
    let summaries = model.recorded_summaries();
    assert_eq!(summaries[0].0, SUMMARY_SYSTEM_PROMPT);
    assert!(summaries[0].1.contains("Historical question #0"));

    // Verify CompactionNotice { summarized: true } was emitted.
    let notice = sink
        .snapshot()
        .into_iter()
        .find_map(|ev| match ev {
            AgentEvent::CompactionNotice {
                dropped_messages,
                dropped_turns,
                tokens_before,
                tokens_after,
                summarized,
            } => Some((
                dropped_messages,
                dropped_turns,
                tokens_before,
                tokens_after,
                summarized,
            )),
            _ => None,
        })
        .ok_or("expected AgentEvent::CompactionNotice")?;
    assert!(notice.4, "expected summarized=true");
    assert!(notice.0 > 0, "expected dropped_messages > 0");
    assert!(notice.1 > 0, "expected dropped_turns > 0");
    assert!(notice.3 < notice.2, "expected tokens_after < tokens_before");

    // Verify frozen `<system>`, summary crumb, and active trailing tool pair.
    let reqs = model.recorded_turns();
    assert_eq!(reqs.len(), 1);
    let sent = &reqs[0].messages;
    assert_system_and_active_tool_pair_intact(sent, &frozen_system)?;
    assert_eq!(sent[1].role, AgentRole::User);
    assert!(sent[1].content.starts_with(SUMMARY_CRUMB_PREFIX));
    assert!(sent[1].content.contains("Track deployment readiness."));

    Ok(())
}

#[tokio::test]
async fn summarize_error_and_empty_fall_back_to_deterministic_trim_without_500()
-> Result<(), Box<dyn std::error::Error>> {
    for behavior in [
        SummaryBehavior::Fail("upstream 502 bad gateway".to_string()),
        SummaryBehavior::Empty,
    ] {
        let (frozen_system, history) = build_over_threshold_history_with_active_tool_pair().await;
        let model = Arc::new(SummaryTestModelProvider::new(
            vec![ok_turn_response("Completed after deterministic fallback.")],
            behavior,
        ));
        let sink = Arc::new(CollectingEventSink::new());
        let engine = FdbZeroClawEngine::new(
            Arc::clone(&model) as Arc<dyn AgentModelProvider>,
            Arc::new(StaticToolRegistry::new()),
        );

        let outcome = engine
            .run_turn(
                Some("Proceed despite summary failure.".to_string()),
                AgentRunConfig {
                    initial_messages: history,
                    compaction: CompactionConfig {
                        max_context_tokens: 450,
                        trigger_ratio: 0.6,
                        keep_recent_turns: 2,
                        enable_llm_summary: true,
                        tool_result_max_chars: 300,
                    },
                    ..AgentRunConfig::default()
                },
                Arc::clone(&sink) as Arc<dyn AgentEventSink>,
                CancellationToken::new(),
            )
            .await?;

        assert!(matches!(
            outcome,
            AgentTurnOutcome::Completed {
                finish_reason: AgentFinishReason::Completed,
                ..
            }
        ));
        assert_eq!(model.summary_call_count(), 1);

        let summarized_flag = sink
            .snapshot()
            .into_iter()
            .find_map(|ev| match ev {
                AgentEvent::CompactionNotice { summarized, .. } => Some(summarized),
                _ => None,
            })
            .ok_or("expected CompactionNotice on fallback")?;
        assert!(
            !summarized_flag,
            "expected summarized=false when summarize() errors or returns empty"
        );

        let reqs = model.recorded_turns();
        assert_eq!(reqs.len(), 1);
        assert_system_and_active_tool_pair_intact(&reqs[0].messages, &frozen_system)?;
    }
    Ok(())
}

#[tokio::test]
async fn summarize_timeout_falls_back_promptly_to_deterministic_trim_without_500()
-> Result<(), Box<dyn std::error::Error>> {
    let (frozen_system, history) = build_over_threshold_history_with_active_tool_pair().await;
    let model = Arc::new(SummaryTestModelProvider::new(
        vec![ok_turn_response("Completed after timeout fallback.")],
        SummaryBehavior::Hang(Duration::from_secs(10)),
    ));
    let sink = Arc::new(CollectingEventSink::new());
    let engine = FdbZeroClawEngine::new(
        Arc::clone(&model) as Arc<dyn AgentModelProvider>,
        Arc::new(StaticToolRegistry::new()),
    );

    let started = std::time::Instant::now();
    let outcome = engine
        .run_turn(
            Some("Proceed after summary timeout.".to_string()),
            AgentRunConfig {
                initial_messages: history,
                step_timeout: Some(Duration::from_millis(60)),
                compaction: CompactionConfig {
                    max_context_tokens: 450,
                    trigger_ratio: 0.6,
                    keep_recent_turns: 2,
                    enable_llm_summary: true,
                    tool_result_max_chars: 300,
                },
                ..AgentRunConfig::default()
            },
            Arc::clone(&sink) as Arc<dyn AgentEventSink>,
            CancellationToken::new(),
        )
        .await?;

    assert!(
        started.elapsed() < Duration::from_secs(2),
        "timeout fallback should abort promptly rather than waiting 10s"
    );
    assert!(matches!(
        outcome,
        AgentTurnOutcome::Completed {
            finish_reason: AgentFinishReason::Completed,
            ..
        }
    ));
    assert_eq!(model.summary_call_count(), 1);

    let summarized_flag = sink
        .snapshot()
        .into_iter()
        .find_map(|ev| match ev {
            AgentEvent::CompactionNotice { summarized, .. } => Some(summarized),
            _ => None,
        })
        .ok_or("expected CompactionNotice on timeout fallback")?;
    assert!(
        !summarized_flag,
        "expected summarized=false when summarize() times out"
    );

    let reqs = model.recorded_turns();
    assert_eq!(reqs.len(), 1);
    assert_system_and_active_tool_pair_intact(&reqs[0].messages, &frozen_system)?;
    Ok(())
}
