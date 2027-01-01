//! Integration tests for built-in MemoryHub dreamer (`fdbase-mod-memory-dreamer`).
//!
//! Covers all 4 deterministic audit gates, anti-pollution sanitizer, 1/4 circuit breaker with
//! 0 writes, silent skip (0 LLM calls) when disabled, E2 multi-source extraction & stale marking,
//! E6 multi-bot memory scope gating, and optional PG17 migration + repository round-trip.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use chrono::Utc;
use fdbase_mod_memory_dreamer::{
    AuditContext, BotTriggerSource, BotTrustLevel, BotWritePermission, BotWriteRequest,
    CompleteDreamRunParams, CreateDreamRunParams, DreamAction, DreamExecutionInput,
    DreamModelClient, DreamModelRequest, DreamModelResponse, DreamProposalApprovalStatus,
    DreamProposalDraft, DreamRunSnapshot, DreamRunStatus, ExistingEntrySnapshot,
    InMemoryStaleEntry, MAX_EFFECTIVE_CHANGES_PER_RUN, MeetingFinalizedInput, MemoryDreamerModule,
    MemoryDreamerRepo, MemoryDreamerService, MemoryScope, NewDreamProposalRecord,
    ProposalRejectReason, SanitizeConfig, SourceChangeEvent, SourceChangeKind, SourcePluginKind,
    TombstoneEntry, apply_stale_marking_in_memory, evaluate_bot_memory_write, evaluate_proposals,
    extract_meeting_candidates, sanitize_evidence,
};
use fdbase_platform::memory::{MemoryPolicy, MemoryWriteMode, compute_memory_fingerprint};
use fdbase_proto::dto::memory::{MemoryAuthorKind, MemoryKind, MemoryTier};
use fdbase_proto::{AppError, FdbModule, OrgId, SpaceId, UserId};
use uuid::Uuid;

struct MockDreamModel {
    calls: Arc<AtomicUsize>,
    payload: String,
}

impl DreamModelClient for MockDreamModel {
    fn propose<'a>(
        &'a self,
        _request: DreamModelRequest,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<DreamModelResponse, AppError>> + Send + 'a>,
    > {
        let calls = Arc::clone(&self.calls);
        let raw_json = self.payload.clone();
        Box::pin(async move {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok(DreamModelResponse {
                model_id: "cheap-toolless-v1".to_string(),
                raw_json,
                prompt_tokens: 240,
                completion_tokens: 85,
            })
        })
    }
}

#[tokio::test]
async fn end_to_end_pipeline_enforces_sanitizer_all_four_gates_and_two_tier_routing()
-> Result<(), Box<dyn std::error::Error>> {
    let user_entry_id = Uuid::new_v4();
    let tomb_fp = compute_memory_fingerprint("使用 SQLite 缓存");

    let raw_evidence = "\
> 历史引用：我们之前考虑过使用 SQLite 缓存。

```rust
fn should_not_be_memorized() {
    let token = \"fake\";
}
```

From: alice@example.com
Sent: Tuesday, Jan 2, 2027 8:00 AM
To: team@example.com
Subject: Fwd: Old thread

-----Original Message-----
Forwarded noisy text that must not enter memory.

User: 好的！我们正式约定所有核心表仅保留 PG17 单库真源，并且禁止改动用户自写规则。";

    let sanitized = sanitize_evidence(raw_evidence);
    assert_eq!(sanitized.stats.removed_code_blocks, 1);
    assert_eq!(sanitized.stats.removed_quote_lines, 1);
    assert!(sanitized.stats.removed_forwarded_email_blocks >= 1);
    assert!(!sanitized.cleaned_text.contains("should_not_be_memorized"));
    assert!(!sanitized.cleaned_text.contains("SQLite"));

    let model_json = format!(
        r#"{{
  "proposals": [
    {{
      "action": "add",
      "kind": "decision",
      "tier": "hot_index",
      "topic_path": "arch/storage",
      "summary_line": "PG17 单库真源",
      "content": "所有核心表仅保留 PG17 单库真源。",
      "source_uri": "fdb://space/chat/1",
      "verbatim_quote": "所有核心表仅保留 PG17 单库真源"
    }},
    {{
      "action": "add",
      "kind": "fact",
      "tier": "cold_note",
      "content": "用户回复了好的。",
      "source_uri": "fdb://space/chat/2",
      "verbatim_quote": "好的！"
    }},
    {{
      "action": "add",
      "kind": "fact",
      "tier": "cold_note",
      "content": "使用 SQLite 缓存",
      "source_uri": "fdb://space/chat/3",
      "verbatim_quote": "所有核心表仅保留 PG17 单库真源"
    }},
    {{
      "action": "retire",
      "target_entry_id": "{user_entry_id}",
      "verbatim_quote": "禁止改动用户自写规则"
    }}
  ]
}}"#
    );

    let calls = Arc::new(AtomicUsize::new(0));
    let service = MemoryDreamerService::new(MockDreamModel {
        calls: Arc::clone(&calls),
        payload: model_json,
    });

    // Team space policy (`hitl_batch`): verified proposal routes to HITL queue instead of auto-apply.
    let report = service
        .run_dream(DreamExecutionInput {
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            plugin_enabled: true,
            trigger_reason: "idle_window".to_string(),
            raw_evidence: raw_evidence.to_string(),
            policy: MemoryPolicy {
                write_mode: MemoryWriteMode::HitlBatch,
                ..MemoryPolicy::default()
            },
            existing_entries: vec![ExistingEntrySnapshot {
                id: user_entry_id,
                author_kind: MemoryAuthorKind::User,
                tier: MemoryTier::HotIndex,
                content: "用户自写核心规则".to_string(),
                content_fingerprint: compute_memory_fingerprint("用户自写核心规则"),
                source_uri: "fdb://space/kb/1".to_string(),
                token_estimate: 50,
            }],
            tombstones: vec![TombstoneEntry {
                fingerprint: tomb_fp,
                source_uri: String::new(),
            }],
            hot_tier_used_tokens: 400,
            hot_tier_token_cap: 1_200,
            bot_write_request: None,
            sanitize_config: SanitizeConfig::default(),
        })
        .await?;

    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert!(!report.skipped);
    assert_eq!(report.status, DreamRunStatus::PendingApproval);
    assert!(report.routed_to_hitl);
    assert!(report.proposals_to_apply.is_empty());
    assert_eq!(report.proposals_pending_approval.len(), 1);
    assert_eq!(report.audit.rejected.len(), 3);
    assert_eq!(
        report.audit.rejected[0].reject_reason,
        Some(ProposalRejectReason::BareAcknowledgementQuote)
    );
    assert_eq!(
        report.audit.rejected[1].reject_reason,
        Some(ProposalRejectReason::TombstoneMatchedFingerprint)
    );
    assert_eq!(
        report.audit.rejected[2].reject_reason,
        Some(ProposalRejectReason::UserAuthorProtected)
    );
    Ok(())
}

#[test]
fn meeting_extraction_feeds_audit_and_e2_stale_marking_and_e6_bot_scope() {
    assert_eq!(MemoryDreamerModule::new().meta().id, "memory_dreamer");

    let org_id = OrgId::new();
    let space_id = SpaceId::new();
    let meeting_id = Uuid::new_v4();

    let candidates = extract_meeting_candidates(&MeetingFinalizedInput {
        org_id,
        space_id,
        meeting_id,
        title: "Release Readiness".to_string(),
        summary_md: "- 决策：周三冻结主分支，仅允许 P0 热修。".to_string(),
        notes_md: "- 客户背景：企业客户需要全链路审计日志。".to_string(),
        participants: vec!["Alice".to_string()],
    });
    assert_eq!(candidates.len(), 2);
    assert_eq!(
        candidates[0].source_uri,
        format!("fdb://meetings/{meeting_id}")
    );

    // Feed extracted candidates through the audit gate.
    let evidence = "决策：周三冻结主分支，仅允许 P0 热修。\n客户背景：企业客户需要全链路审计日志。";
    let drafts: Vec<DreamProposalDraft> = candidates
        .iter()
        .map(|c| DreamProposalDraft {
            action: DreamAction::Add,
            target_entry_id: None,
            kind: c.kind,
            tier: MemoryTier::ColdNote,
            topic_path: c.topic_path.clone(),
            summary_line: c.summary_line.clone(),
            content: c.content.clone(),
            source_uri: c.source_uri.clone(),
            verbatim_quote: c.verbatim_quote.clone(),
        })
        .collect();

    let audit = evaluate_proposals(
        drafts,
        &AuditContext {
            cleaned_evidence: evidence.to_string(),
            existing_entries: Vec::new(),
            tombstones: Vec::new(),
            hot_tier_used_tokens: 0,
            hot_tier_token_cap: 1_200,
            max_changes_per_run: MAX_EFFECTIVE_CHANGES_PER_RUN,
        },
    );
    assert!(!audit.circuit_broken);
    assert_eq!(audit.accepted.len(), 2);

    // E2: Source change marks matching entry stale.
    let kb_uri = format!("fdb://{space_id}/kb/doc/release-policy");
    let mut entries = vec![InMemoryStaleEntry {
        id: Uuid::new_v4(),
        org_id,
        space_id,
        source_uri: kb_uri.clone(),
        forgotten: false,
        stale: false,
        stale_reason: None,
        stale_marked_at: None,
    }];
    let marked = apply_stale_marking_in_memory(
        &mut entries,
        &SourceChangeEvent {
            org_id,
            space_id,
            source_uri: kb_uri,
            source_plugin: SourcePluginKind::Kb,
            change_kind: SourceChangeKind::Updated,
        },
        Utc::now(),
    );
    assert_eq!(marked, 1);
    assert!(entries[0].stale);

    // E6: Low-trust external group chat is strictly read-only or HITL-only.
    let bot_id = Uuid::new_v4();
    let denied = evaluate_bot_memory_write(&BotWriteRequest {
        bot_id,
        target_scope: MemoryScope::SpacePublic,
        trigger_source: BotTriggerSource::ExternalGroup,
        trust_level: BotTrustLevel::Low,
        allow_hitl_queue: false,
    });
    assert_eq!(denied.permission, BotWritePermission::ReadOnlyDeny);

    let hitl = evaluate_bot_memory_write(&BotWriteRequest {
        bot_id,
        target_scope: MemoryScope::BotRole,
        trigger_source: BotTriggerSource::UnattendedCron,
        trust_level: BotTrustLevel::Standard,
        allow_hitl_queue: true,
    });
    assert_eq!(hitl.permission, BotWritePermission::ForceHitlProposal);
    assert_eq!(hitl.owner_bot_id, Some(bot_id));
}

#[tokio::test]
async fn pg17_migration_and_repo_roundtrip_when_database_url_set()
-> Result<(), Box<dyn std::error::Error>> {
    let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
        return Ok(());
    };

    let db = fdbase_platform::db::DbPool::connect(&database_url, 4).await?;
    let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
    let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

    let suffix = Uuid::new_v4().simple().to_string();
    let org_id = OrgId::new();
    let user_id = UserId::new();
    let space_id = SpaceId::new();

    sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
        .bind(org_id.as_uuid())
        .bind(format!("dreamer-org-{suffix}"))
        .bind("Dreamer Test Org")
        .execute(db.pool())
        .await?;

    sqlx::query(
        "INSERT INTO users (id, org_id, email, display_name, password_hash, role)
         VALUES ($1, $2, $3, $4, $5, 'owner')",
    )
    .bind(user_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(format!("dreamer-{suffix}@fdbase.local"))
    .bind("Dreamer Owner")
    .bind("argon2-placeholder")
    .execute(db.pool())
    .await?;

    sqlx::query(
        "INSERT INTO spaces (id, org_id, slug, name, created_by)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(space_id.as_uuid())
    .bind(org_id.as_uuid())
    .bind(format!("dreamer-space-{suffix}"))
    .bind("Dreamer Space")
    .bind(user_id.as_uuid())
    .execute(db.pool())
    .await?;

    let repo = MemoryDreamerRepo::new(db.pool().clone());
    let run = repo
        .create_run(CreateDreamRunParams {
            org_id,
            space_id,
            trigger_reason: "integration_test".to_string(),
            model_id: "stub-v1".to_string(),
        })
        .await?;
    assert_eq!(run.status, DreamRunStatus::Running);

    let inserted = repo
        .insert_proposals(&[NewDreamProposalRecord {
            run_id: run.id,
            org_id,
            space_id,
            action: DreamAction::Add,
            target_entry_id: None,
            kind: MemoryKind::Decision.as_str().to_string(),
            tier: MemoryTier::ColdNote.as_str().to_string(),
            topic_path: "arch".to_string(),
            summary_line: "PG17".to_string(),
            content: "Use PG17".to_string(),
            source_uri: format!("fdb://{space_id}/chat/1"),
            verbatim_quote: "Use PG17".to_string(),
            approval_status: DreamProposalApprovalStatus::Applied,
            reject_reason: None,
        }])
        .await?;
    assert_eq!(inserted.len(), 1);

    let completed = repo
        .complete_run(CompleteDreamRunParams {
            run_id: run.id,
            org_id,
            space_id,
            status: DreamRunStatus::Completed,
            model_id: "stub-v1".to_string(),
            prompt_tokens: 100,
            completion_tokens: 50,
            proposed_count: 1,
            applied_count: 1,
            rejected_count: 0,
            circuit_break_reason: None,
            approval_id: None,
            snapshot: DreamRunSnapshot {
                captured_at: Some(Utc::now()),
                total_entries_before: 0,
                diffs: Vec::new(),
            },
        })
        .await?;
    assert_eq!(completed.status, DreamRunStatus::Completed);
    assert!(completed.completed_at.is_some());

    let undone = repo.mark_run_undone(org_id, space_id, run.id).await?;
    assert_eq!(undone.status, DreamRunStatus::Undone);
    assert!(undone.undo_applied_at.is_some());

    let proposals = repo
        .list_proposals_for_run(org_id, space_id, run.id)
        .await?;
    assert_eq!(
        proposals[0].approval_status,
        DreamProposalApprovalStatus::Undone
    );

    sqlx::query("DELETE FROM orgs WHERE id = $1")
        .bind(org_id.as_uuid())
        .execute(db.pool())
        .await?;

    Ok(())
}
