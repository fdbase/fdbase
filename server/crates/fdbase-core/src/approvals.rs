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
