use std::collections::HashMap;
use std::sync::Mutex;

use fdbase_proto::dto::approvals::StoredActionStatus as S;
use fdbase_proto::sync::LockExt;

use super::*;

struct RowState {
    id: ApprovalId,
    status: S,
    rev: i64,
    dis_always: bool,
    replayed: bool,
    expires_at: Option<DateTime<Utc>>,
}

#[derive(Default)]
struct MockStore(Mutex<HashMap<String, RowState>>);

impl MockStore {
    fn submit(
        &self,
        call_id: &str,
        trust: TrustLevel,
        exp: Option<DateTime<Utc>>,
    ) -> (ApprovalId, bool) {
        let mut g = self.0.locked();
        let p = evaluate_effective_ceiling(
            PermissionCeiling::Full,
            trust,
            PermissionCeiling::Auto,
            None,
        );
        let e = g.entry(call_id.into()).or_insert_with(|| RowState {
            id: ApprovalId::new(),
            status: S::Pending,
            rev: 0,
            dis_always: p.disable_allow_always,
            replayed: false,
            expires_at: exp,
        });
        (e.id, e.dis_always)
    }

    fn cas(
        &self,
        call_id: &str,
        from: S,
        to: S,
        rev: i64,
        allow_always: bool,
    ) -> Result<(S, i64), AppError> {
        let mut g = self.0.locked();
        let e = g
            .get_mut(call_id)
            .ok_or_else(|| AppError::NotFound(call_id.into()))?;
        if e.status != from || e.rev != rev || (allow_always && e.dis_always) {
            return Err(AppError::Conflict("CAS conflict".into()));
        }
        e.status = to;
        e.rev += 1;
        Ok((e.status, e.rev))
    }

    fn reap(&self, now: DateTime<Utc>) -> usize {
        let mut g = self.0.locked();
        g.values_mut()
            .filter(|e| e.status == S::Pending && e.expires_at.is_some_and(|x| x <= now))
            .map(|e| {
                e.status = S::Expired;
                e.rev += 1;
            })
            .count()
    }

    fn rebind_after_restart(&self) -> Vec<(ApprovalId, bool)> {
        let mut g = self.0.locked();
        g.values_mut()
            .filter(|e| matches!(e.status, S::Pending | S::Approved))
            .map(|e| {
                e.replayed = true;
                (e.id, e.replayed)
            })
            .collect()
    }
}

#[test]
fn stored_action_idempotency_cas_execution_and_expiry_lifecycle() {
    let s = MockStore::default();
    let (first_id, dis) = s.submit("call-001", TrustLevel::Low, None);
    assert_eq!(first_id, s.submit("call-001", TrustLevel::Low, None).0);
    assert!(dis);
    assert!(matches!(
        s.cas("call-001", S::Pending, S::Approved, 0, true),
        Err(AppError::Conflict(_))
    ));
    assert_eq!(
        s.cas("call-001", S::Pending, S::Approved, 0, false).ok(),
        Some((S::Approved, 1))
    );
    assert!(matches!(
        s.cas("call-001", S::Pending, S::Approved, 0, false),
        Err(AppError::Conflict(_))
    ));
    assert_eq!(
        s.cas("call-001", S::Approved, S::Executing, 1, false).ok(),
        Some((S::Executing, 2))
    );
    assert!(matches!(
        s.cas("call-001", S::Approved, S::Executing, 1, false),
        Err(AppError::Conflict(_))
    ));
    assert!(s.rebind_after_restart().is_empty());
    assert_eq!(
        s.cas("call-001", S::Executing, S::Done, 2, false).ok(),
        Some((S::Done, 3))
    );
    let now = Utc::now();
    let _ = s.submit("call-exp", TrustLevel::Owner, Some(now));
    assert_eq!(s.reap(now), 1);
    assert!(matches!(
        s.cas("call-exp", S::Pending, S::Approved, 0, false),
        Err(AppError::Conflict(_))
    ));
}

#[test]
fn restart_replay_takes_precedence_over_auto_approve_and_propagates_taint() {
    let s = MockStore::default();
    let auto = evaluate_effective_ceiling(
        PermissionCeiling::Full,
        TrustLevel::Owner,
        PermissionCeiling::Auto,
        None,
    );
    assert!(can_auto_approve_action(&auto, false));
    let (id, _) = s.submit("call-restart-001", TrustLevel::Owner, None);
    let rebound = s.rebind_after_restart();
    assert_eq!(rebound, vec![(id, true)]);
    assert!(!can_auto_approve_action(&auto, rebound[0].1));

    let tainted = evaluate_effective_ceiling(
        PermissionCeiling::Full,
        TrustLevel::Low,
        PermissionCeiling::Auto,
        None,
    );
    let downstream = propagate_bot_taint(&tainted, PermissionCeiling::Full);
    assert_eq!(downstream.effective_ceiling, PermissionCeiling::Ask);
    assert!(downstream.disable_allow_always && downstream.taint_propagated);
    let ro = evaluate_effective_ceiling(
        PermissionCeiling::Full,
        TrustLevel::Untrusted,
        PermissionCeiling::Full,
        None,
    );
    assert_eq!(
        filter_tools_for_ceiling(&ro, &[("kb_search", true), ("table_create", false)]),
        vec!["kb_search"]
    );
}

fn sample_dream_payload(count: usize) -> MemoryDreamBatchPayload {
    let space_id = SpaceId::new();
    let proposals = (0..count)
        .map(|idx| DreamBatchProposalItem {
            proposal_id: Uuid::new_v4(),
            action: "add".to_string(),
            kind: "decision".to_string(),
            tier: "hot_index".to_string(),
            topic_path: format!("decisions/item-{idx}"),
            summary_line: format!("Summary {idx}"),
            content: format!("Decision content {idx}"),
            source_uri: format!("fdb://{space_id}/chat/message/{}", Uuid::new_v4()),
            verbatim_quote: format!("Decision content {idx}"),
            target_entry_id: None,
            selected: true,
        })
        .collect();
    MemoryDreamBatchPayload {
        run_id: Uuid::new_v4(),
        space_id,
        strategy_skill_slug: "memory-enterprise-strict".to_string(),
        proposals,
    }
}

#[test]
fn dream_batch_selection_supports_partial_select_all_and_reject()
-> Result<(), Box<dyn std::error::Error>> {
    let payload = sample_dream_payload(3);
    let p0 = payload.proposals[0].proposal_id;
    let p1 = payload.proposals[1].proposal_id;
    let p2 = payload.proposals[2].proposal_id;

    let (approved, rejected) = resolve_dream_batch_selection(
        &payload,
        &MemoryDreamBatchSelectionRequest {
            decision: ApprovalDecision::Approve,
            selected_proposal_ids: vec![p0, p2],
            select_all: false,
            note: Some("Merge p0 and p2".to_string()),
        },
    )?;
    assert_eq!(approved, vec![p0, p2]);
    assert_eq!(rejected, vec![p1]);

    let (all_approved, all_rejected) = resolve_dream_batch_selection(
        &payload,
        &MemoryDreamBatchSelectionRequest {
            decision: ApprovalDecision::Approve,
            selected_proposal_ids: Vec::new(),
            select_all: true,
            note: None,
        },
    )?;
    assert_eq!(all_approved, vec![p0, p1, p2]);
    assert!(all_rejected.is_empty());

    let (rej_approved, rej_rejected) = resolve_dream_batch_selection(
        &payload,
        &MemoryDreamBatchSelectionRequest {
            decision: ApprovalDecision::Reject,
            selected_proposal_ids: vec![p0],
            select_all: true,
            note: Some("Discard run".to_string()),
        },
    )?;
    assert!(rej_approved.is_empty());
    assert_eq!(rej_rejected, vec![p0, p1, p2]);

    let unknown = resolve_dream_batch_selection(
        &payload,
        &MemoryDreamBatchSelectionRequest {
            decision: ApprovalDecision::Approve,
            selected_proposal_ids: vec![Uuid::new_v4()],
            select_all: false,
            note: None,
        },
    );
    assert!(matches!(unknown, Err(AppError::BadRequest(_))));

    let empty = resolve_dream_batch_selection(
        &payload,
        &MemoryDreamBatchSelectionRequest {
            decision: ApprovalDecision::Approve,
            selected_proposal_ids: Vec::new(),
            select_all: false,
            note: None,
        },
    );
    assert!(matches!(empty, Err(AppError::BadRequest(_))));
    Ok(())
}
