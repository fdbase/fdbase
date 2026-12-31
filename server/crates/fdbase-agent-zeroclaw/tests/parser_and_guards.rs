use std::collections::HashSet;

use fdbase_agent_zeroclaw::{
    AgentMessage, ExecutionTreeBudget, ExecutionTreeReservation, FlowRole, GraphNode, GraphWire,
    LoopDetectionResult, LoopDetector, LoopDetectorConfig, NodeKind, NodeRunState, PinClass,
    RepetitionGuard, SopGraph, SopGraphRunner, StreamTerminalMarkerStripper, StreamTextGuard,
    StreamThinkTagStripper, ThinkingLevel, ToolRoundEvidence, detect_tool_call_parse_issue,
    extract_thinking_blocks, parse_thinking_directive, parse_tool_calls,
    prune_orphaned_tool_messages, strip_trailing_terminal_markers, trim_to_recent_turns,
    validate_sop_graph,
};
use serde_json::json;

#[test]
fn parses_xml_json_markdown_minimax_glm_qwen_and_repaired_tool_calls() {
    // 1. XML <tool_call> with trailing comma + invalid `\_` escape + <think> prefix
    let xml_malformed = r#"<think>Let me look up the docs.</think>
Checking the knowledge base now.
<tool_call>
{"name": "kb\_search", "arguments": {"query": "ADR-0007", "limit": 5,}}
</tool_call>"#;
    let (text, calls) = parse_tool_calls(xml_malformed);
    assert_eq!(text, "Checking the knowledge base now.");
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].name, "kb_search");
    assert_eq!(calls[0].arguments, json!({"query": "ADR-0007", "limit": 5}));

    // 2. MiniMax / Anthropic XML <invoke name="..."><parameter>
    let invoke_xml = r#"Running query:
<minimax:tool_call>
<invoke name="tables_query">
  <parameter name="table">tasks</parameter>
  <parameter name="limit">10</parameter>
  <parameter name="include_archived">false</parameter>
</invoke>
</minimax:tool_call>"#;
    let (text, calls) = parse_tool_calls(invoke_xml);
    assert_eq!(text, "Running query:");
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].name, "tables_query");
    assert_eq!(
        calls[0].arguments,
        json!({"table": "tasks", "limit": 10, "include_archived": false})
    );

    // 3. Markdown fenced ```tool <name>
    let md_call = "Let me read the file.\n```tool file_read\n{\"path\": \"src/lib.rs\"}\n```";
    let (text, calls) = parse_tool_calls(md_call);
    assert_eq!(text, "Let me read the file.");
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].name, "file_read");
    assert_eq!(calls[0].arguments, json!({"path": "src/lib.rs"}));

    // 4. Qwen special token <|tool_call_start|>...<|tool_call_end|>
    let qwen_call = r#"<|tool_call_start|>{"name":"memory_recall","arguments":{"query":"cache freeze"}}<|tool_call_end|>"#;
    let (_, calls) = parse_tool_calls(qwen_call);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].name, "memory_recall");
    assert_eq!(calls[0].arguments, json!({"query": "cache freeze"}));

    // 5. GLM shortened body inside unclosed <tool_call>
    let glm_call = "<tool_call>kb_search\nquery: rust zero sqlite\nlimit: 3";
    let (_, calls) = parse_tool_calls(glm_call);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].name, "kb_search");
    assert_eq!(
        calls[0].arguments,
        json!({"query": "rust zero sqlite", "limit": 3})
    );

    // 6. Truncated JSON inside XML recovers closing braces
    let truncated_json = r#"<tool_call>{"name": "kb_search", "arguments": {"query": "hello""#;
    let (_, calls) = parse_tool_calls(truncated_json);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].name, "kb_search");
    assert_eq!(calls[0].arguments, json!({"query": "hello"}));

    // 7. OpenAI JSON envelope with content
    let openai_json = r#"{"content": "Looking it up", "tool_calls": [{"id": "call_1", "function": {"name": "kb_search", "arguments": "{\"q\":\"test\"}"}}]}"#;
    let (text, calls) = parse_tool_calls(openai_json);
    assert_eq!(text, "Looking it up");
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].tool_call_id.as_deref(), Some("call_1"));
    assert_eq!(calls[0].arguments, json!({"q": "test"}));

    // 8. Perl-style quirk
    let perl_call = r#"Calling tool => "kb_search", args => { query => "meetings" }"#;
    let (_, calls) = parse_tool_calls(perl_call);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].name, "kb_search");
    assert_eq!(calls[0].arguments, json!({"query": "meetings"}));
}

#[test]
fn detects_unparseable_tool_envelope_for_retry_feedback() {
    let known: HashSet<String> = ["kb_search".to_string()].into_iter().collect();
    let broken = "<tool_call>kb_search totally broken {{{";
    let (_, calls) = parse_tool_calls(broken);
    assert!(calls.is_empty());
    let issue = detect_tool_call_parse_issue(broken, &known);
    assert!(issue.is_some());
}

#[test]
fn stream_guards_split_thinking_strip_eom_and_suppress_tool_markup() {
    let mut think = StreamThinkTagStripper::new();
    let mut visible = String::new();
    let mut thoughts = String::new();
    for chunk in ["<thi", "nk>step 1", " step 2</th", "ink>Hello ", "world"] {
        let out = think.push(chunk);
        visible.push_str(&out.visible);
        thoughts.push_str(&out.thinking);
    }
    let tail = think.finish();
    visible.push_str(&tail.visible);
    thoughts.push_str(&tail.thinking);
    assert_eq!(thoughts, "step 1 step 2");
    assert_eq!(visible, "Hello world");

    let mut eom = StreamTerminalMarkerStripper::new();
    let mut clean = String::new();
    for chunk in ["Answer", "<|eo", "m|>  \n"] {
        clean.push_str(&eom.push(chunk));
    }
    clean.push_str(&eom.finish());
    assert_eq!(clean, "Answer");
    assert_eq!(strip_trailing_terminal_markers("Done<eom><|eom|>"), "Done");

    let mut guard = StreamTextGuard::new();
    let mut streamed = String::new();
    for chunk in [
        "Sure, checking ",
        "now.<tool_",
        "call>{\"name\":\"kb_search\"}</tool_call>",
    ] {
        streamed.push_str(&guard.push(chunk));
    }
    streamed.push_str(&guard.finish());
    assert_eq!(streamed, "Sure, checking now.");
    assert!(guard.suppressed_protocol);
}

#[test]
fn loop_detector_catches_exact_repeat_ping_pong_and_no_progress() {
    let mut detector = LoopDetector::new(LoopDetectorConfig {
        enabled: true,
        window_size: 20,
        max_repeats: 2,
        no_progress_min_calls: 3,
        ping_pong_min_cycles: 2,
    });

    // Key-order invariant exact repeats: 1 -> Ok, 2 -> Warning, 3 -> Block, 4 -> Break
    assert_eq!(
        detector.record("kb_search", &json!({"a": 1, "b": 2}), "res"),
        LoopDetectionResult::Ok
    );
    assert!(matches!(
        detector.record("kb_search", &json!({"b": 2, "a": 1}), "res"),
        LoopDetectionResult::Warning(_)
    ));
    assert!(matches!(
        detector.check_before_call("kb_search", &json!({"a": 1, "b": 2})),
        LoopDetectionResult::Block(_)
    ));
    assert!(matches!(
        detector.record("kb_search", &json!({"a": 1, "b": 2}), "res"),
        LoopDetectionResult::Block(_)
    ));
    assert!(matches!(
        detector.record("kb_search", &json!({"a": 1, "b": 2}), "res"),
        LoopDetectionResult::Break(_)
    ));

    // Ping-pong A <-> B detection
    let mut pp = LoopDetector::new(LoopDetectorConfig {
        enabled: true,
        window_size: 20,
        max_repeats: 5,
        no_progress_min_calls: 10,
        ping_pong_min_cycles: 2,
    });
    assert_eq!(
        pp.record("a", &json!({"i": 1}), "1"),
        LoopDetectionResult::Ok
    );
    assert_eq!(
        pp.record("b", &json!({"i": 2}), "2"),
        LoopDetectionResult::Ok
    );
    assert_eq!(
        pp.record("a", &json!({"i": 3}), "3"),
        LoopDetectionResult::Ok
    );
    assert!(matches!(
        pp.record("b", &json!({"i": 4}), "4"),
        LoopDetectionResult::Warning(_)
    ));
    assert!(matches!(
        pp.record("a", &json!({"i": 5}), "5"),
        LoopDetectionResult::Warning(_)
    ));
    assert!(matches!(
        pp.record("b", &json!({"i": 6}), "6"),
        LoopDetectionResult::Block(_)
    ));
    assert!(matches!(
        pp.record("a", &json!({"i": 7}), "7"),
        LoopDetectionResult::Block(_)
    ));
    assert!(matches!(
        pp.record("b", &json!({"i": 8}), "8"),
        LoopDetectionResult::Break(_)
    ));

    // No-progress detection: different arguments, same tool, identical output
    let mut np = LoopDetector::new(LoopDetectorConfig {
        enabled: true,
        window_size: 20,
        max_repeats: 5,
        no_progress_min_calls: 3,
        ping_pong_min_cycles: 8,
    });
    assert_eq!(
        np.record("grep", &json!({"q": "a"}), "no matches"),
        LoopDetectionResult::Ok
    );
    assert_eq!(
        np.record("grep", &json!({"q": "b"}), "no matches"),
        LoopDetectionResult::Ok
    );
    assert!(matches!(
        np.record("grep", &json!({"q": "c"}), "no matches"),
        LoopDetectionResult::Warning(_)
    ));
    assert!(matches!(
        np.record("grep", &json!({"q": "d"}), "no matches"),
        LoopDetectionResult::Block(_)
    ));
}

#[test]
fn repetition_guard_warns_then_closes_on_persistent_failure() {
    let mut guard = RepetitionGuard::default();
    let args = json!({"path": "missing.rs"});
    let ev = [ToolRoundEvidence {
        tool_name: "file_read",
        arguments: &args,
        output: "not found",
        success: false,
    }];
    let ignored = HashSet::new();

    let d1 = guard.observe_round(&ev, &ignored, 2);
    assert!(!d1.close);
    assert!(d1.advice.is_none());

    let d2 = guard.observe_round(&ev, &ignored, 2);
    assert!(!d2.close);
    assert!(d2.advice.is_some());
    assert!(guard.undelivered_advice().is_some());
    guard.mark_advice_delivered();

    let d3 = guard.observe_round(&ev, &ignored, 2);
    assert!(d3.close);
    assert!(guard.is_exhausted());
}

#[test]
fn sop_graph_validates_cycles_and_routes_topologically_with_failure_edge() {
    // Cycle must be rejected
    let cyclic = SopGraph {
        nodes: vec![
            GraphNode {
                step: 1,
                title: "A".into(),
                kind: NodeKind::Step,
                subtitle: None,
                trigger_index: None,
                inputs: vec![],
                outputs: vec![],
            },
            GraphNode {
                step: 2,
                title: "B".into(),
                kind: NodeKind::Step,
                subtitle: None,
                trigger_index: None,
                inputs: vec![],
                outputs: vec![],
            },
        ],
        wires: vec![
            GraphWire {
                class: PinClass::Flow,
                from_step: 1,
                to_step: 2,
                flow_role: Some(FlowRole::Sequence),
                from_pin: None,
                to_pin: None,
            },
            GraphWire {
                class: PinClass::Flow,
                from_step: 2,
                to_step: 1,
                flow_role: Some(FlowRole::Sequence),
                from_pin: None,
                to_pin: None,
            },
        ],
        ..SopGraph::default()
    };
    assert!(!validate_sop_graph(&cyclic).is_empty());

    // Valid DAG with failure recovery edge
    let valid = SopGraph {
        nodes: vec![
            GraphNode {
                step: 2,
                title: "Second".into(),
                kind: NodeKind::Step,
                subtitle: None,
                trigger_index: None,
                inputs: vec![],
                outputs: vec![],
            },
            GraphNode {
                step: 1,
                title: "First".into(),
                kind: NodeKind::Step,
                subtitle: None,
                trigger_index: None,
                inputs: vec![],
                outputs: vec![],
            },
            GraphNode {
                step: 3,
                title: "Recover".into(),
                kind: NodeKind::Step,
                subtitle: None,
                trigger_index: None,
                inputs: vec![],
                outputs: vec![],
            },
        ],
        wires: vec![
            GraphWire {
                class: PinClass::Flow,
                from_step: 1,
                to_step: 2,
                flow_role: Some(FlowRole::Sequence),
                from_pin: None,
                to_pin: None,
            },
            GraphWire {
                class: PinClass::Flow,
                from_step: 1,
                to_step: 3,
                flow_role: Some(FlowRole::Failure),
                from_pin: None,
                to_pin: None,
            },
        ],
        ..SopGraph::default()
    };
    let mut runner = match SopGraphRunner::try_new(&valid) {
        Ok(r) => r,
        Err(diags) => panic!("expected valid SOP graph, got diagnostics: {diags:?}"),
    };
    let first = runner.next_step();
    assert_eq!(first.as_ref().map(|n| n.step), Some(1));
    assert_eq!(runner.mark_failed(1, "boom".into()), Some(3));
    assert_eq!(runner.states().get(&1), Some(&NodeRunState::Failed));
    let recovery = runner.next_step();
    assert_eq!(recovery.as_ref().map(|n| n.step), Some(3));
}

#[test]
fn history_orphan_pruner_trimmer_budget_and_thinking_directives() {
    // Thinking directives + extraction
    assert_eq!(
        parse_thinking_directive("/think:high explain rust"),
        Some((ThinkingLevel::High, "explain rust".to_string()))
    );
    let (vis, thk) = extract_thinking_blocks("<thinking>plan A</thinking>\nFinal reply");
    assert_eq!(vis, "Final reply");
    assert_eq!(thk.as_deref(), Some("plan A"));

    // Orphan pruner removes dangling tool result
    let mut msgs = vec![
        AgentMessage::system("frozen system prompt"),
        AgentMessage::user("hi"),
        AgentMessage::tool_result("orphan_1", "kb_search", "stale"),
        AgentMessage::assistant("ok"),
    ];
    let report = prune_orphaned_tool_messages(&mut msgs);
    assert_eq!(report.removed_tool_results, 1);
    assert_eq!(msgs.len(), 3);

    // Whole-turn trim always preserves leading system prompt verbatim
    let mut long_history = vec![AgentMessage::system("FROZEN_SYSTEM_PREFIX_NONCE_12345")];
    for i in 0..8 {
        long_history.push(AgentMessage::user(format!("turn {i} {}", "x".repeat(200))));
        long_history.push(AgentMessage::assistant(format!(
            "reply {i} {}",
            "y".repeat(200)
        )));
    }
    let trimmed = trim_to_recent_turns(long_history, 150, 1);
    assert!(trimmed.trimmed);
    assert_eq!(
        trimmed.messages[0].content,
        "FROZEN_SYSTEM_PREFIX_NONCE_12345"
    );
    assert_eq!(trimmed.kept_turns, 1);

    // ExecutionTreeBudget reserves final completion slot for root only
    let root = ExecutionTreeBudget::root(2);
    let child = root.child();
    assert_eq!(child.reserve(), Ok(ExecutionTreeReservation::Iteration));
    assert!(child.reserve().is_err());
    assert_eq!(
        root.reserve(),
        Ok(ExecutionTreeReservation::FinalCompletion)
    );
    assert!(root.reserve().is_err());
}
