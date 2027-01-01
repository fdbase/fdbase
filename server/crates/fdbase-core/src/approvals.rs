//! Human-in-the-loop (HITL) approval gate with atomic idempotent decisions and realtime events.

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest, DecideApprovalRequest};
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::{
    AppError, ApprovalDecision, ApprovalId, ApprovalRiskLevel, ApprovalStatus, ConversationId,
    OrgId, Principal, Role, SpaceId, UserId,
};
use serde_json::json;
use sqlx::Row;
use uuid::Uuid;

use crate::audit::AuditService;
use crate::events::EventBus;

/// Maximum number of approvals returned by a single unbounded `list_approvals` query.
/// Prevents unbounded memory/serialization growth as historical decided approvals accumulate.
pub const MAX_APPROVALS_LIST_LIMIT: i64 = 200;

/// HITL approval workflow service with PostgreSQL atomic state transitions and `EventBus` broadcasts.
#[derive(Debug, Clone)]
pub struct ApprovalService {
    db: DbPool,
    audit: AuditService,
    events: EventBus,
}

impl ApprovalService {
    #[must_use]
    pub const fn new(db: DbPool, audit: AuditService, events: EventBus) -> Self {
        Self { db, audit, events }
    }

    /// Creates a new `pending` approval gate, records an audit log, and broadcasts `ApprovalCreated`.
    pub async fn create_approval(
        &self,
        principal: &Principal,
        req: CreateApprovalRequest,
    ) -> Result<ApprovalSummary, AppError> {
        let action_kind = req.action_kind.trim();
        if action_kind.is_empty() {
            return Err(AppError::BadRequest("action_kind must not be empty".into()));
        }
        let title = req.title.trim();
        if title.is_empty() {
            return Err(AppError::BadRequest("title must not be empty".into()));
        }
        let summary_text = req.summary.trim();
        if summary_text.is_empty() {
            return Err(AppError::BadRequest("summary must not be empty".into()));
        }

        let space_exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM spaces WHERE id = $1 AND org_id = $2)")
                .bind(req.space_id.as_uuid())
                .bind(principal.org_id.as_uuid())
                .fetch_one(self.db.pool())
                .await
                .map_err(|err| {
                    AppError::Internal(format!("failed verifying approval space: {err}"))
                })?;

        if !space_exists {
            return Err(AppError::NotFound(format!(
                "space '{}' not found",
                req.space_id
            )));
        }

        let risk_level = req.risk_level.unwrap_or(ApprovalRiskLevel::High);
        let payload_json = req.payload_json.unwrap_or_else(|| json!({}));

        let row = sqlx::query(
            r#"
            INSERT INTO approvals (
                org_id, space_id, conversation_id, requested_by, action_kind, title, summary,
                payload_json, risk_level, status, expires_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10)
            RETURNING
                id, org_id, space_id, conversation_id, requested_by, action_kind, title, summary,
                payload_json, risk_level, status, decided_by, decision_note, decided_at, expires_at, created_at
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(req.space_id.as_uuid())
        .bind(req.conversation_id.map(|c| c.as_uuid()))
        .bind(principal.user_id.as_uuid())
        .bind(action_kind)
        .bind(title)
        .bind(summary_text)
        .bind(&payload_json)
        .bind(risk_level.as_str())
        .bind(req.expires_at)
        .fetch_one(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to create approval: {err}")))?;

        let approval = row_to_approval_summary(row)?;

        self.audit
            .record(
                principal.org_id,
                Some(approval.space_id),
                Some(principal.user_id),
                "approval.created",
                "approval",
                Some(&approval.id.to_string()),
                json!({
                    "action_kind": approval.action_kind,
                    "title": approval.title,
                    "risk_level": approval.risk_level.as_str(),
                }),
                None,
            )
            .await?;

        self.events.publish(SystemEvent::ApprovalCreated {
            approval: approval.clone(),
            attention_dot: AttentionDot::PendingApproval,
        });

        Ok(approval)
    }

    /// Lists approvals in `principal.org_id`, optionally filtered by `space_id` and `status`.
    ///
    /// Non-admin members only see approvals belonging to spaces where they hold membership.
    pub async fn list_approvals(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        status: Option<ApprovalStatus>,
    ) -> Result<Vec<ApprovalSummary>, AppError> {
        let is_org_admin = matches!(principal.role, Role::Owner | Role::Admin);
        let rows = sqlx::query(
            r#"
            SELECT
                id, org_id, space_id, conversation_id, requested_by, action_kind, title, summary,
                payload_json, risk_level, status, decided_by, decision_note, decided_at, expires_at, created_at
            FROM approvals
            WHERE org_id = $1
              AND ($2::uuid IS NULL OR space_id = $2)
              AND ($3::text IS NULL OR status = $3)
              AND (
                  $4::boolean
                  OR EXISTS (
                      SELECT 1
                      FROM space_members sm
                      WHERE sm.space_id = approvals.space_id
                        AND sm.user_id = $5
                  )
              )
            ORDER BY created_at DESC
            LIMIT $6
            "#,
        )
        .bind(principal.org_id.as_uuid())
        .bind(space_id.map(|s| s.as_uuid()))
        .bind(status.map(|s| s.as_str()))
        .bind(is_org_admin)
        .bind(principal.user_id.as_uuid())
        .bind(MAX_APPROVALS_LIST_LIMIT)
        .fetch_all(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to list approvals: {err}")))?;

        rows.into_iter().map(row_to_approval_summary).collect()
    }

    /// Retrieves a single approval belonging to `principal.org_id`.
    pub async fn get_approval(
        &self,
        principal: &Principal,
        approval_id: ApprovalId,
    ) -> Result<ApprovalSummary, AppError> {
        let row = sqlx::query(
            r#"
            SELECT
                id, org_id, space_id, conversation_id, requested_by, action_kind, title, summary,
                payload_json, risk_level, status, decided_by, decision_note, decided_at, expires_at, created_at
            FROM approvals
            WHERE id = $1 AND org_id = $2
            "#,
        )
        .bind(approval_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to load approval: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("approval '{approval_id}' not found")))?;

        row_to_approval_summary(row)
    }

    /// Atomically transitions a `pending` approval to `approved` or `rejected`.
    ///
    /// Returns [`AppError::Conflict`] if the approval has already been decided or expired.
    pub async fn decide_approval(
        &self,
        principal: &Principal,
        approval_id: ApprovalId,
        req: DecideApprovalRequest,
    ) -> Result<ApprovalSummary, AppError> {
        let target_status = match req.decision {
            ApprovalDecision::Approve => ApprovalStatus::Approved,
            ApprovalDecision::Reject => ApprovalStatus::Rejected,
        };
        let decision_note = req
            .note
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let updated = sqlx::query(
            r#"
            UPDATE approvals
            SET status = $1,
                decided_by = $2,
                decision_note = $3,
                decided_at = now()
            WHERE id = $4
              AND org_id = $5
              AND status = 'pending'
            RETURNING
                id, org_id, space_id, conversation_id, requested_by, action_kind, title, summary,
                payload_json, risk_level, status, decided_by, decision_note, decided_at, expires_at, created_at
            "#,
        )
        .bind(target_status.as_str())
        .bind(principal.user_id.as_uuid())
        .bind(decision_note.as_deref())
        .bind(approval_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| AppError::Internal(format!("failed to decide approval: {err}")))?;

        let Some(row) = updated else {
            // Distinguish NotFound from Conflict (already decided / expired).
            let existing_status: Option<String> =
                sqlx::query_scalar("SELECT status FROM approvals WHERE id = $1 AND org_id = $2")
                    .bind(approval_id.as_uuid())
                    .bind(principal.org_id.as_uuid())
                    .fetch_optional(self.db.pool())
                    .await
                    .map_err(|err| {
                        AppError::Internal(format!("failed inspecting approval status: {err}"))
                    })?;

            return match existing_status {
                Some(status) => Err(AppError::Conflict(format!(
                    "approval '{approval_id}' cannot be decided because its status is '{status}'"
                ))),
                None => Err(AppError::NotFound(format!(
                    "approval '{approval_id}' not found"
                ))),
            };
        };

        let approval = row_to_approval_summary(row)?;
        let audit_action = match req.decision {
            ApprovalDecision::Approve => "approval.approved",
            ApprovalDecision::Reject => "approval.rejected",
        };

        self.audit
            .record(
                principal.org_id,
                Some(approval.space_id),
                Some(principal.user_id),
                audit_action,
                "approval",
                Some(&approval.id.to_string()),
                json!({
                    "status": approval.status.as_str(),
                    "decision_note": approval.decision_note,
                }),
                None,
            )
            .await?;

        self.events.publish(SystemEvent::ApprovalDecided {
            approval: approval.clone(),
            attention_dot: AttentionDot::None,
        });

        Ok(approval)
    }
}

fn row_to_approval_summary(row: sqlx::postgres::PgRow) -> Result<ApprovalSummary, AppError> {
    let id = ApprovalId::from_uuid(row.try_get::<Uuid, _>("id").map_err(map_col_err("id"))?);
    let org_id = OrgId::from_uuid(
        row.try_get::<Uuid, _>("org_id")
            .map_err(map_col_err("org_id"))?,
    );
    let space_id = SpaceId::from_uuid(
        row.try_get::<Uuid, _>("space_id")
            .map_err(map_col_err("space_id"))?,
    );
    let conversation_id = row
        .try_get::<Option<Uuid>, _>("conversation_id")
        .map_err(map_col_err("conversation_id"))?
        .map(ConversationId::from_uuid);
    let requested_by = row
        .try_get::<Option<Uuid>, _>("requested_by")
        .map_err(map_col_err("requested_by"))?
        .map(UserId::from_uuid);
    let action_kind: String = row
        .try_get("action_kind")
        .map_err(map_col_err("action_kind"))?;
    let title: String = row.try_get("title").map_err(map_col_err("title"))?;
    let summary: String = row.try_get("summary").map_err(map_col_err("summary"))?;
    let payload_json: serde_json::Value = row
        .try_get("payload_json")
        .map_err(map_col_err("payload_json"))?;
    let risk_level: ApprovalRiskLevel = row
        .try_get::<String, _>("risk_level")
        .map_err(map_col_err("risk_level"))?
        .parse()?;
    let status: ApprovalStatus = row
        .try_get::<String, _>("status")
        .map_err(map_col_err("status"))?
        .parse()?;
    let decided_by = row
        .try_get::<Option<Uuid>, _>("decided_by")
        .map_err(map_col_err("decided_by"))?
        .map(UserId::from_uuid);
    let decision_note: Option<String> = row
        .try_get("decision_note")
        .map_err(map_col_err("decision_note"))?;
    let decided_at: Option<DateTime<Utc>> = row
        .try_get("decided_at")
        .map_err(map_col_err("decided_at"))?;
    let expires_at: Option<DateTime<Utc>> = row
        .try_get("expires_at")
        .map_err(map_col_err("expires_at"))?;
    let created_at: DateTime<Utc> = row
        .try_get("created_at")
        .map_err(map_col_err("created_at"))?;

    Ok(ApprovalSummary {
        id,
        org_id,
        space_id,
        conversation_id,
        requested_by,
        action_kind,
        title,
        summary,
        payload_json,
        risk_level,
        status,
        decided_by,
        decision_note,
        decided_at,
        expires_at,
        created_at,
    })
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed reading approvals.{col}: {err}"))
}

/// Canonical approval `action_kind` for aggregated team-space memory dream batches (M3).
pub const APPROVAL_ACTION_MEMORY_DREAM_BATCH: &str = "memory_dream_batch";

/// Single proposal item embedded in a `memory_dream_batch` HITL approval card.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DreamBatchProposalItem {
    pub proposal_id: Uuid,
    pub action: String,
    pub kind: String,
    pub tier: String,
    pub topic_path: String,
    pub summary_line: String,
    pub content: String,
    pub source_uri: String,
    pub verbatim_quote: String,
    #[serde(default)]
    pub target_entry_id: Option<Uuid>,
    #[serde(default = "default_proposal_selected")]
    pub selected: bool,
}

const fn default_proposal_selected() -> bool {
    true
}

/// Structured payload stored in `approvals.payload_json` for `memory_dream_batch` cards.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MemoryDreamBatchPayload {
    pub run_id: Uuid,
    pub space_id: SpaceId,
    #[serde(default)]
    pub strategy_skill_slug: String,
    pub proposals: Vec<DreamBatchProposalItem>,
}

/// Reviewer selection payload when deciding a `memory_dream_batch` HITL card (per-item or select-all).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MemoryDreamBatchSelectionRequest {
    pub decision: ApprovalDecision,
    /// Explicit proposal IDs selected for merge when `select_all == false`.
    #[serde(default)]
    pub selected_proposal_ids: Vec<Uuid>,
    /// When `true` and `decision == Approve`, selects every proposal in the batch.
    #[serde(default)]
    pub select_all: bool,
    #[serde(default)]
    pub note: Option<String>,
}

/// Outcome of deciding a `memory_dream_batch` HITL approval card.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MemoryDreamBatchDecisionResult {
    pub approval: ApprovalSummary,
    pub approved_proposal_ids: Vec<Uuid>,
    pub rejected_proposal_ids: Vec<Uuid>,
}

/// Pure selection resolver mapping a reviewer's per-item or select-all choice onto
/// `(approved_proposal_ids, rejected_proposal_ids)`.
pub fn resolve_dream_batch_selection(
    payload: &MemoryDreamBatchPayload,
    req: &MemoryDreamBatchSelectionRequest,
) -> Result<(Vec<Uuid>, Vec<Uuid>), AppError> {
    if payload.proposals.is_empty() {
        return Err(AppError::BadRequest(
            "memory_dream_batch approval payload contains no proposals".into(),
        ));
    }

    if req.decision == ApprovalDecision::Reject {
        let rejected = payload.proposals.iter().map(|p| p.proposal_id).collect();
        return Ok((Vec::new(), rejected));
    }

    if req.select_all {
        let approved = payload.proposals.iter().map(|p| p.proposal_id).collect();
        return Ok((approved, Vec::new()));
    }

    let known_ids: std::collections::HashSet<Uuid> =
        payload.proposals.iter().map(|p| p.proposal_id).collect();
    for id in &req.selected_proposal_ids {
        if !known_ids.contains(id) {
            return Err(AppError::BadRequest(format!(
                "selected proposal_id '{id}' does not belong to this memory_dream_batch approval"
            )));
        }
    }

    let selected_set: std::collections::HashSet<Uuid> =
        req.selected_proposal_ids.iter().copied().collect();
    let mut approved = Vec::new();
    let mut rejected = Vec::new();
    for proposal in &payload.proposals {
        if selected_set.contains(&proposal.proposal_id) {
            approved.push(proposal.proposal_id);
        } else {
            rejected.push(proposal.proposal_id);
        }
    }

    if approved.is_empty() {
        return Err(AppError::BadRequest(
            "approving a memory_dream_batch requires at least one selected proposal (or select_all = true)"
                .into(),
        ));
    }

    Ok((approved, rejected))
}

impl ApprovalService {
    /// Creates a single L1 batch HITL approval card (`action_kind = "memory_dream_batch"`)
    /// aggregating all proposals from one team-space dream run.
    pub async fn create_memory_dream_batch_approval(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        conversation_id: Option<ConversationId>,
        payload: MemoryDreamBatchPayload,
        expires_at: Option<DateTime<Utc>>,
    ) -> Result<ApprovalSummary, AppError> {
        if payload.proposals.is_empty() {
            return Err(AppError::BadRequest(
                "memory_dream_batch requires at least one proposal".into(),
            ));
        }
        if payload.space_id != space_id {
            return Err(AppError::BadRequest(
                "memory_dream_batch payload space_id mismatch".into(),
            ));
        }
        for proposal in &payload.proposals {
            if proposal.source_uri.trim().is_empty() {
                return Err(AppError::BadRequest(format!(
                    "proposal '{}' is missing mandatory source_uri provenance",
                    proposal.proposal_id
                )));
            }
        }

        let count = payload.proposals.len();
        let payload_json = serde_json::to_value(&payload).map_err(|err| {
            AppError::Internal(format!(
                "failed serializing memory_dream_batch payload: {err}"
            ))
        })?;

        self.create_approval(
            principal,
            CreateApprovalRequest {
                space_id,
                conversation_id,
                action_kind: APPROVAL_ACTION_MEMORY_DREAM_BATCH.to_string(),
                title: format!("Memory Dream Batch ({count} proposals)"),
                summary: format!(
                    "Selectively approve or reject {count} memory proposal(s) from dream run {}.",
                    payload.run_id
                ),
                payload_json: Some(payload_json),
                risk_level: Some(ApprovalRiskLevel::Medium),
                expires_at,
            },
        )
        .await
    }

    /// Atomically decides a `memory_dream_batch` HITL approval card with per-item or select-all
    /// granularity, recording the exact selection in `payload_json` and the immutable audit log.
    pub async fn decide_memory_dream_batch(
        &self,
        principal: &Principal,
        approval_id: ApprovalId,
        req: MemoryDreamBatchSelectionRequest,
    ) -> Result<MemoryDreamBatchDecisionResult, AppError> {
        let existing = self.get_approval(principal, approval_id).await?;
        if existing.action_kind != APPROVAL_ACTION_MEMORY_DREAM_BATCH {
            return Err(AppError::BadRequest(format!(
                "approval '{approval_id}' has action_kind '{}', expected '{APPROVAL_ACTION_MEMORY_DREAM_BATCH}'",
                existing.action_kind
            )));
        }

        let payload: MemoryDreamBatchPayload =
            serde_json::from_value(existing.payload_json.clone()).map_err(|err| {
                AppError::Internal(format!(
                    "failed decoding memory_dream_batch payload_json: {err}"
                ))
            })?;

        let (approved_proposal_ids, rejected_proposal_ids) =
            resolve_dream_batch_selection(&payload, &req)?;

        let target_status = match req.decision {
            ApprovalDecision::Approve => ApprovalStatus::Approved,
            ApprovalDecision::Reject => ApprovalStatus::Rejected,
        };
        let decision_note = req
            .note
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        let mut updated_payload = existing.payload_json;
        if let Some(obj) = updated_payload.as_object_mut() {
            obj.insert(
                "approved_proposal_ids".to_string(),
                json!(&approved_proposal_ids),
            );
            obj.insert(
                "rejected_proposal_ids".to_string(),
                json!(&rejected_proposal_ids),
            );
            obj.insert("select_all".to_string(), json!(req.select_all));
        }

        let updated = sqlx::query(
            r#"
            UPDATE approvals
            SET status = $1,
                decided_by = $2,
                decision_note = $3,
                decided_at = now(),
                payload_json = $4
            WHERE id = $5
              AND org_id = $6
              AND status = 'pending'
            RETURNING
                id, org_id, space_id, conversation_id, requested_by, action_kind, title, summary,
                payload_json, risk_level, status, decided_by, decision_note, decided_at, expires_at, created_at
            "#,
        )
        .bind(target_status.as_str())
        .bind(principal.user_id.as_uuid())
        .bind(decision_note.as_deref())
        .bind(&updated_payload)
        .bind(approval_id.as_uuid())
        .bind(principal.org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed deciding memory_dream_batch approval: {err}"))
        })?;

        let Some(row) = updated else {
            return Err(AppError::Conflict(format!(
                "approval '{approval_id}' cannot be decided because its status is no longer pending"
            )));
        };

        let approval = row_to_approval_summary(row)?;
        self.audit
            .record(
                principal.org_id,
                Some(approval.space_id),
                Some(principal.user_id),
                "approval.memory_dream_batch_decided",
                "approval",
                Some(&approval.id.to_string()),
                json!({
                    "run_id": payload.run_id,
                    "status": approval.status.as_str(),
                    "approved_count": approved_proposal_ids.len(),
                    "rejected_count": rejected_proposal_ids.len(),
                    "approved_proposal_ids": approved_proposal_ids,
                    "rejected_proposal_ids": rejected_proposal_ids,
                    "decision_note": approval.decision_note,
                }),
                None,
            )
            .await?;

        self.events.publish(SystemEvent::ApprovalDecided {
            approval: approval.clone(),
            attention_dot: AttentionDot::None,
        });

        Ok(MemoryDreamBatchDecisionResult {
            approval,
            approved_proposal_ids,
            rejected_proposal_ids,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_payload(count: usize) -> MemoryDreamBatchPayload {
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
        let payload = sample_payload(3);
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
}
