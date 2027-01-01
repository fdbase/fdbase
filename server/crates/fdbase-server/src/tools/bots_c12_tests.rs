use std::path::PathBuf;
use std::sync::Arc;

use fdbase_proto::{OrgId, Role, SessionId, UserId};

use super::*;

#[test]
fn rewind_single_transaction_marks_target_and_exempts_earlier_turn_async_steps() {
    assert!(REWIND_MESSAGES_SQL.contains("rewound_at = NOW()"));
    assert!(REWIND_MESSAGES_SQL.contains("turn_seq"));
    assert_eq!(compute_rewind_recap_max_bytes(None), REWIND_RECAP_MAX_BYTES);
    assert!(compute_rewind_recap_max_bytes(Some(8_000)) < REWIND_RECAP_MAX_BYTES);

    let (old_recap, t1_u, t2_u, t1_async, t2_r) = (
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    );
    let msgs = vec![
        RewindMessageRecord {
            id: old_recap,
            turn_seq: 0,
            seq_pos: 0,
            is_async_step: false,
            is_recap: true,
            role: "system".into(),
            content: "stale ghost recap".into(),
        },
        RewindMessageRecord {
            id: t1_u,
            turn_seq: 1,
            seq_pos: 1,
            is_async_step: false,
            is_recap: false,
            role: "user".into(),
            content: "A".repeat(REWIND_RECAP_MAX_BYTES + 256),
        },
        RewindMessageRecord {
            id: t2_u,
            turn_seq: 2,
            seq_pos: 2,
            is_async_step: false,
            is_recap: false,
            role: "user".into(),
            content: "refactor module".into(),
        },
        RewindMessageRecord {
            id: t1_async,
            turn_seq: 1,
            seq_pos: 3,
            is_async_step: true,
            is_recap: false,
            role: "tool".into(),
            content: "earlier turn async result".into(),
        },
        RewindMessageRecord {
            id: t2_r,
            turn_seq: 2,
            seq_pos: 4,
            is_async_step: false,
            is_recap: false,
            role: "assistant".into(),
            content: "draft reply".into(),
        },
    ];

    let Ok(plan) = plan_conversation_rewind(&msgs, t2_u, "keep this note") else {
        panic!("rewind plan should succeed");
    };
    assert_eq!(plan.rewound_ids, vec![t2_u, t2_r]);
    assert_eq!(plan.exempted_async_ids, vec![t1_async]);
    assert!(!plan.recap.contains("stale ghost recap"));
    assert!(plan.recap.len() <= REWIND_RECAP_MAX_BYTES);
    assert_eq!(plan.restored_draft, "refactor module\n\nkeep this note");

    let guard = RewindSessionGuard::default();
    let conv_id = Uuid::new_v4();
    let g1 = guard.begin(conv_id);
    assert!(!guard.is_superseded(conv_id, g1));
    let g2 = guard.begin(conv_id);
    assert!(guard.is_superseded(conv_id, g1));
    assert!(!guard.is_superseded(conv_id, g2));

    let main_dir = PathBuf::from("/workspace/repo");
    let wt_dir = PathBuf::from("/workspace/repo-wt-1");
    assert!(validate_worktree_rollback(false, true, &main_dir, &main_dir).is_err());
    assert!(validate_worktree_rollback(true, true, &main_dir, &main_dir).is_err());
    assert!(validate_worktree_rollback(true, false, &wt_dir, &main_dir).is_err());
    assert!(validate_worktree_rollback(true, true, &wt_dir, &main_dir).is_ok());
}

#[test]
fn decision_card_stays_awaiting_user_even_under_auto_approve() {
    let mut card = DecisionCard {
        id: Uuid::new_v4(),
        question: "Deploy canary or full rollout?".into(),
        options: vec!["Canary 10%".into(), "Full 100%".into()],
        suggested_index: Some(0),
        status: DecisionCardStatus::AwaitingUser,
        selected_answer: None,
    };
    let outcome = evaluate_decision_card_with_auto_approve(&card, true);
    assert_eq!(outcome.status, DecisionCardStatus::AwaitingUser);
    assert!(!outcome.auto_answered);

    card.invalidate_on_rewind();
    assert_eq!(card.status, DecisionCardStatus::Invalidated);
    assert!(matches!(
        card.submit_user_answer("Canary 10%".into()),
        Err(AppError::Conflict(_))
    ));
}

#[tokio::test]
async fn chat_request_decision_tool_returns_async_card_and_validates_options() {
    let tool = ChatRequestDecisionTool::new();
    let principal = Principal {
        user_id: UserId::new(),
        org_id: OrgId::new(),
        role: Role::Member,
        email: "user@example.com".into(),
        display_name: "Tester".into(),
        session_id: SessionId::new(),
    };
    let space_id = SpaceId::new();

    let bad = tool
        .execute(
            &principal,
            space_id,
            json!({ "question": "Only one?", "options": ["A"] }),
        )
        .await;
    assert!(matches!(bad, Err(AppError::BadRequest(_))));

    let Ok(out) = tool
        .execute(
            &principal,
            space_id,
            json!({
                "question": "Choose rollout strategy",
                "options": ["Canary 10%", "Blue-Green"],
                "suggested_index": 0
            }),
        )
        .await
    else {
        panic!("chat.request_decision should succeed with >= 2 options");
    };
    assert!(out.ok);
    assert_eq!(out.tool_name, "chat.request_decision");
    assert_eq!(
        out.result_json
            .get("never_auto_answer")
            .and_then(Value::as_bool),
        Some(true)
    );
    assert_eq!(
        out.result_json
            .get("decision_card")
            .and_then(|c| c.get("status"))
            .and_then(Value::as_str),
        Some("awaiting_user")
    );
}

#[test]
fn quote_reply_routes_bot_a_parallel_and_b_summarizer_with_dreaming_isolation() {
    let q = build_quote_reply(
        Uuid::new_v4(),
        "bot-a",
        &"中".repeat(300),
        Some(&"选".repeat(2000)),
    );
    assert!(q.quoted_text.len() <= QUOTE_TEXT_MAX_BYTES);
    assert!(q.reply_part.as_deref().map_or(0, str::len) <= REPLY_PART_MAX_BYTES);
    assert!(q.dreaming_isolated);
    assert!(format_replying_to_host_block(&q).contains("<replying_to bot=\"bot-a\""));
    assert_eq!(extract_dreaming_input("user only", Some(&q)), "user only");

    let plan = resolve_quote_reply_dispatch(Some("bot-a"), &["bot-b".to_string()]);
    assert_eq!(plan.parallel, vec!["bot-a".to_string()]);
    assert_eq!(plan.summarizer, Some("bot-b".to_string()));

    let single = resolve_quote_reply_dispatch(Some("bot-a"), &[]);
    assert!(single.parallel.is_empty());
    assert_eq!(single.summarizer, Some("bot-a".to_string()));

    let dedup =
        resolve_quote_reply_dispatch(Some("bot-a"), &["BOT-A".to_string(), "bot-b".to_string()]);
    assert_eq!(dedup.parallel, vec!["bot-a".to_string()]);
    assert_eq!(dedup.summarizer, Some("bot-b".to_string()));
}

#[test]
fn concurrent_continue_chain_double_click_allows_one_winner_and_returns_409_conflict() {
    assert!(CONTINUE_CHAIN_SQL.contains("paused_reason IS NOT NULL RETURNING id"));
    assert_eq!(
        evaluate_usage_brake(5, Some(95), UsageBrakeConfig::default()),
        UsageBrakeDecision::Proceed
    );
    assert_eq!(
        evaluate_usage_brake(
            0,
            Some(99),
            UsageBrakeConfig {
                max_conversation_rounds: Some(1),
                pause_near_usage_pct: Some(50),
            },
        ),
        UsageBrakeDecision::Proceed
    );
    let paused = evaluate_usage_brake(
        3,
        Some(50),
        UsageBrakeConfig {
            max_conversation_rounds: Some(3),
            pause_near_usage_pct: None,
        },
    );
    assert!(matches!(paused, UsageBrakeDecision::Paused { .. }));

    let coordinator = Arc::new(ContinueChainCoordinator::default());
    let task_id = Uuid::new_v4();
    coordinator.mark_paused(task_id);
    let (c1, c2) = (Arc::clone(&coordinator), Arc::clone(&coordinator));
    let t1 = std::thread::spawn(move || c1.try_continue(task_id));
    let t2 = std::thread::spawn(move || c2.try_continue(task_id));
    let (Ok(r1), Ok(r2)) = (t1.join(), t2.join()) else {
        panic!("continue_chain worker thread panicked");
    };
    assert_eq!([&r1, &r2].iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        [&r1, &r2]
            .iter()
            .filter(|r| matches!(r, Err(AppError::Conflict(_))))
            .count(),
        1
    );
}
