//! HITL approval gate, trust-ceiling taint propagation, and PG17 Stored Actions state machine.

use std::str::FromStr;

use chrono::{DateTime, Utc};
use fdbase_platform::db::DbPool;
use fdbase_proto::dto::approvals::{
    ApprovalSummary, CasDecideApprovalRequest, CreateApprovalRequest, DecideApprovalRequest,
    EffectiveCeilingPolicy, PermissionCeiling, StoredActionApproval, StoredActionStatus,
    SubmitStoredActionRequest, TrustLevel,
};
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
pub const MAX_APPROVALS_LIST_LIMIT: i64 = 200;

const SUMMARY_COLS: &str = "id, org_id, space_id, conversation_id, requested_by, action_kind, \
    title, summary, payload_json, risk_level, status, decided_by, decision_note, decided_at, \
    expires_at, created_at";

const STORED_COLS: &str = "id, org_id, space_id, conversation_id, requested_by, call_id, \
    base_revision, action_kind, title, summary, payload_json, result_json, risk_level, status, \
    trust_level, held_ceiling, disable_allow_always, replayed_after_restart, decided_by, \
    decision_note, decided_at, execution_started_at, completed_at, expires_at, created_at";

/// Evaluates `effective_ceiling = min(caller, message, bot, upstream_taint)`.
#[must_use]
pub fn evaluate_effective_ceiling(
    caller: PermissionCeiling,
    trust: TrustLevel,
    bot: PermissionCeiling,
    upstream_taint: Option<PermissionCeiling>,
) -> EffectiveCeilingPolicy {
    EffectiveCeilingPolicy::evaluate(caller, trust, bot, upstream_taint)
}

/// Propagates an upstream Bot's effective ceiling taint into a downstream Bot call.
#[must_use]
pub fn propagate_bot_taint(
    u: &EffectiveCeilingPolicy,
    bot: PermissionCeiling,
) -> EffectiveCeilingPolicy {
    u.propagate_to_bot(bot)
}

/// Tightens the exposed tool allowlist under an [`EffectiveCeilingPolicy`].
#[must_use]
pub fn filter_tools_for_ceiling<'a>(
    p: &EffectiveCeilingPolicy,
    tools: &'a [(&'a str, bool)],
) -> Vec<&'a str> {
    p.filter_tools(tools)
}

/// Returns whether an action may bypass HITL; restart-replayed cards NEVER auto-approve.
#[must_use]
pub const fn can_auto_approve_action(p: &EffectiveCeilingPolicy, replayed: bool) -> bool {
    p.can_auto_approve(replayed)
}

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
        let (kind, title, summary) = validate_text(&req.action_kind, &req.title, &req.summary)?;
        self.verify_space_exists(req.space_id, principal.org_id)
            .await?;
        if let Some(conv_id) = req.conversation_id {
            self.verify_conversation_in_space(conv_id, req.space_id, principal.org_id)
                .await?;
        }
        let risk = req.risk_level.unwrap_or(ApprovalRiskLevel::High);
        let payload = req.payload_json.unwrap_or_else(|| json!({}));
        let sql = format!(
            "INSERT INTO approvals (org_id, space_id, conversation_id, requested_by, action_kind, \
             title, summary, payload_json, risk_level, status, expires_at) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10) RETURNING {SUMMARY_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(principal.org_id.as_uuid())
            .bind(req.space_id.as_uuid())
            .bind(req.conversation_id.map(|c| c.as_uuid()))
            .bind(principal.user_id.as_uuid())
            .bind(kind)
            .bind(title)
            .bind(summary)
            .bind(&payload)
            .bind(risk.as_str())
            .bind(req.expires_at)
            .fetch_one(self.db.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed to create approval: {e}")))?;

        let approval = row_to_approval_summary(&row)?;
        let meta = json!({"action_kind": approval.action_kind, "title": approval.title, "risk_level": approval.risk_level.as_str()});
        self.record_audit(principal, &approval, "approval.created", meta)
            .await?;
        self.events.publish(SystemEvent::ApprovalCreated {
            approval: approval.clone(),
            attention_dot: AttentionDot::PendingApproval,
        });
        Ok(approval)
    }

    /// Lists approvals in `principal.org_id`, optionally filtered by `space_id` and `status`.
    pub async fn list_approvals(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        status: Option<ApprovalStatus>,
    ) -> Result<Vec<ApprovalSummary>, AppError> {
        let is_admin = matches!(principal.role, Role::Owner | Role::Admin);
        let sql = format!(
            "SELECT {SUMMARY_COLS} FROM approvals WHERE org_id = $1 \
             AND ($2::uuid IS NULL OR space_id = $2) AND ($3::text IS NULL OR status = $3) \
             AND ($4::boolean OR EXISTS (SELECT 1 FROM space_members sm \
                  WHERE sm.space_id = approvals.space_id AND sm.user_id = $5)) \
             ORDER BY created_at DESC LIMIT $6"
        );
        let rows = sqlx::query(&sql)
            .bind(principal.org_id.as_uuid())
            .bind(space_id.map(|s| s.as_uuid()))
            .bind(status.map(|s| s.as_str()))
            .bind(is_admin)
            .bind(principal.user_id.as_uuid())
            .bind(MAX_APPROVALS_LIST_LIMIT)
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| AppError::Internal(format!("failed to list approvals: {e}")))?;
        rows.iter().map(row_to_approval_summary).collect()
    }

    /// Retrieves a single approval belonging to `principal.org_id`.
    pub async fn get_approval(
        &self,
        principal: &Principal,
        id: ApprovalId,
    ) -> Result<ApprovalSummary, AppError> {
        let sql = format!("SELECT {SUMMARY_COLS} FROM approvals WHERE id = $1 AND org_id = $2");
        let row = sqlx::query(&sql)
            .bind(id.as_uuid())
            .bind(principal.org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("loading approval", e))?
            .ok_or_else(|| AppError::NotFound(format!("approval '{id}' not found")))?;
        row_to_approval_summary(&row)
    }

    /// Atomically transitions a `pending` approval to `approved` or `rejected`.
    pub async fn decide_approval(
        &self,
        principal: &Principal,
        id: ApprovalId,
        req: DecideApprovalRequest,
    ) -> Result<ApprovalSummary, AppError> {
        let (target, action) = if req.decision == ApprovalDecision::Approve {
            (ApprovalStatus::Approved, "approval.approved")
        } else {
            (ApprovalStatus::Rejected, "approval.rejected")
        };
        let sql = format!(
            "UPDATE approvals SET status = $1, base_revision = base_revision + 1, \
             decided_by = $2, decision_note = $3, decided_at = now() \
             WHERE id = $4 AND org_id = $5 AND status = 'pending' RETURNING {SUMMARY_COLS}"
        );
        let Some(row) = sqlx::query(&sql)
            .bind(target.as_str())
            .bind(principal.user_id.as_uuid())
            .bind(trim_opt(req.note.as_deref()))
            .bind(id.as_uuid())
            .bind(principal.org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("deciding approval", e))?
        else {
            return Err(self.classify_conflict(id, principal.org_id).await?);
        };
        let approval = row_to_approval_summary(&row)?;
        let meta =
            json!({"status": approval.status.as_str(), "decision_note": approval.decision_note});
        self.record_audit(principal, &approval, action, meta)
            .await?;
        self.events.publish(SystemEvent::ApprovalDecided {
            approval: approval.clone(),
            attention_dot: AttentionDot::None,
        });
        Ok(approval)
    }

    /// Idempotently submits a Stored Action keyed by unique `call_id`.
    pub async fn submit_stored_action(
        &self,
        principal: &Principal,
        req: SubmitStoredActionRequest,
    ) -> Result<StoredActionApproval, AppError> {
        let call_id = require_non_empty(&req.call_id, "call_id")?;
        let (kind, title, summary) = validate_text(&req.action_kind, &req.title, &req.summary)?;
        self.verify_space_exists(req.space_id, principal.org_id)
            .await?;
        if let Some(conv_id) = req.conversation_id {
            self.verify_conversation_in_space(conv_id, req.space_id, principal.org_id)
                .await?;
        }
        let p = evaluate_effective_ceiling(
            req.caller_ceiling,
            req.message_trust_level,
            req.bot_ceiling,
            req.upstream_taint_ceiling,
        );
        let risk = req.risk_level.unwrap_or(ApprovalRiskLevel::High);
        let payload = req.payload_json.unwrap_or_else(|| json!({}));
        let sql = format!(
            "INSERT INTO approvals (org_id, space_id, conversation_id, requested_by, call_id, \
             action_kind, title, summary, payload_json, risk_level, status, trust_level, \
             held_ceiling, disable_allow_always, expires_at) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',$11,$12,$13,$14) \
             ON CONFLICT (call_id) WHERE call_id IS NOT NULL DO NOTHING RETURNING {STORED_COLS}"
        );
        let inserted = sqlx::query(&sql)
            .bind(principal.org_id.as_uuid())
            .bind(req.space_id.as_uuid())
            .bind(req.conversation_id.map(|c| c.as_uuid()))
            .bind(principal.user_id.as_uuid())
            .bind(call_id)
            .bind(kind)
            .bind(title)
            .bind(summary)
            .bind(&payload)
            .bind(risk.as_str())
            .bind(p.message_trust.as_str())
            .bind(p.effective_ceiling.as_str())
            .bind(p.disable_allow_always)
            .bind(req.expires_at)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("submitting stored action", e))?;
        match inserted {
            Some(row) => row_to_stored_action(&row),
            None => self.get_stored_action_by_call_id(principal, call_id).await,
        }
    }

    /// Strictly read-only lookup by `call_id` for `GET /api/v1/approvals/by-call/{call_id}/await`.
    pub async fn get_stored_action_by_call_id(
        &self,
        principal: &Principal,
        call_id: &str,
    ) -> Result<StoredActionApproval, AppError> {
        let trimmed = require_non_empty(call_id, "call_id")?;
        let sql = format!("SELECT {STORED_COLS} FROM approvals WHERE call_id = $1 AND org_id = $2");
        let row = sqlx::query(&sql)
            .bind(trimmed)
            .bind(principal.org_id.as_uuid())
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("loading stored action", e))?
            .ok_or_else(|| {
                AppError::NotFound(format!("approval for call_id '{trimmed}' not found"))
            })?;
        row_to_stored_action(&row)
    }

    /// CAS-guarded decision (`pending -> approved | rejected`) requiring matching `base_revision`.
    pub async fn decide_stored_action_cas(
        &self,
        principal: &Principal,
        id: ApprovalId,
        req: CasDecideApprovalRequest,
    ) -> Result<StoredActionApproval, AppError> {
        let target = if req.decision == ApprovalDecision::Approve {
            StoredActionStatus::Approved
        } else {
            StoredActionStatus::Rejected
        };
        let sql = format!(
            "UPDATE approvals SET status = $1, base_revision = base_revision + 1, \
             decided_by = $2, decision_note = $3, decided_at = now() \
             WHERE id = $4 AND org_id = $5 AND status = 'pending' AND base_revision = $6 \
               AND (NOT $7::boolean OR NOT disable_allow_always) RETURNING {STORED_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(target.as_str())
            .bind(principal.user_id.as_uuid())
            .bind(trim_opt(req.note.as_deref()))
            .bind(id.as_uuid())
            .bind(principal.org_id.as_uuid())
            .bind(req.expected_revision)
            .bind(req.allow_always)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("CAS approval decision", e))?;
        self.unwrap_cas(row, id, principal.org_id).await
    }

    /// Atomically claims an `approved` stored action for execution (`approved -> executing`).
    pub async fn claim_for_execution(
        &self,
        org_id: OrgId,
        id: ApprovalId,
        expected_revision: i64,
    ) -> Result<StoredActionApproval, AppError> {
        let sql = format!(
            "UPDATE approvals SET status = 'executing', base_revision = base_revision + 1, \
             execution_started_at = now() WHERE id = $1 AND org_id = $2 AND status = 'approved' \
             AND base_revision = $3 RETURNING {STORED_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(expected_revision)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("claiming stored action", e))?;
        self.unwrap_cas(row, id, org_id).await
    }

    /// Finalizes an `executing` stored action (`executing -> done | failed`).
    pub async fn complete_execution(
        &self,
        org_id: OrgId,
        id: ApprovalId,
        expected_revision: i64,
        succeeded: bool,
        result_json: serde_json::Value,
    ) -> Result<StoredActionApproval, AppError> {
        let status = if succeeded {
            StoredActionStatus::Done
        } else {
            StoredActionStatus::Failed
        };
        let sql = format!(
            "UPDATE approvals SET status = $1, base_revision = base_revision + 1, \
             result_json = $2, completed_at = now() WHERE id = $3 AND org_id = $4 \
             AND status = 'executing' AND base_revision = $5 RETURNING {STORED_COLS}"
        );
        let row = sqlx::query(&sql)
            .bind(status.as_str())
            .bind(&result_json)
            .bind(id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(expected_revision)
            .fetch_optional(self.db.pool())
            .await
            .map_err(|e| db_err("completing stored action", e))?;
        self.unwrap_cas(row, id, org_id).await
    }

    /// Reaps `pending` approvals whose `expires_at <= now` into `expired`.
    pub async fn reap_expired_approvals(&self, now: DateTime<Utc>) -> Result<u64, AppError> {
        let res = sqlx::query(
            "UPDATE approvals SET status = 'expired', base_revision = base_revision + 1, \
             completed_at = $1 WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at <= $1",
        )
        .bind(now)
        .execute(self.db.pool())
        .await
        .map_err(|e| db_err("reaping expired approvals", e))?;
        Ok(res.rows_affected())
    }

    /// Marks unfinished `pending`/`approved` rows with `replayed_after_restart = TRUE`
    /// so replayed approval cards strictly block auto-approve (leaving `executing` untouched).
    pub async fn scan_and_rebind_after_restart(
        &self,
        org_id: OrgId,
    ) -> Result<Vec<StoredActionApproval>, AppError> {
        let sql = format!(
            "UPDATE approvals SET replayed_after_restart = TRUE \
             WHERE org_id = $1 AND status IN ('pending', 'approved') RETURNING {STORED_COLS}"
        );
        let rows = sqlx::query(&sql)
            .bind(org_id.as_uuid())
            .fetch_all(self.db.pool())
            .await
            .map_err(|e| db_err("restart rebind scan", e))?;
        rows.iter().map(row_to_stored_action).collect()
    }

    async fn record_audit(
        &self,
        p: &Principal,
        a: &ApprovalSummary,
        action: &str,
        meta: serde_json::Value,
    ) -> Result<(), AppError> {
        let id = a.id.to_string();
        self.audit
            .record(
                p.org_id,
                Some(a.space_id),
                Some(p.user_id),
                action,
                "approval",
                Some(&id),
                meta,
                None,
            )
            .await?;
        Ok(())
    }

    async fn unwrap_cas(
        &self,
        row: Option<sqlx::postgres::PgRow>,
        id: ApprovalId,
        org_id: OrgId,
    ) -> Result<StoredActionApproval, AppError> {
        match row {
            Some(r) => row_to_stored_action(&r),
            None => Err(self.classify_conflict(id, org_id).await?),
        }
    }

    async fn verify_space_exists(&self, space_id: SpaceId, org_id: OrgId) -> Result<(), AppError> {
        let exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM spaces WHERE id = $1 AND org_id = $2)")
                .bind(space_id.as_uuid())
                .bind(org_id.as_uuid())
                .fetch_one(self.db.pool())
                .await
                .map_err(|e| db_err("verifying approval space", e))?;
        if !exists {
            return Err(AppError::NotFound(format!("space '{space_id}' not found")));
        }
        Ok(())
    }

    async fn verify_conversation_in_space(
        &self,
        conversation_id: ConversationId,
        space_id: SpaceId,
        org_id: OrgId,
    ) -> Result<(), AppError> {
        let conv_space_id: Option<Uuid> =
            sqlx::query_scalar("SELECT space_id FROM conversations WHERE id = $1 AND org_id = $2")
                .bind(conversation_id.as_uuid())
                .bind(org_id.as_uuid())
                .fetch_optional(self.db.pool())
                .await
                .map_err(|e| db_err("verifying approval conversation scope", e))?;
        match conv_space_id {
            Some(found_space_id) if found_space_id == space_id.as_uuid() => Ok(()),
            Some(_) => Err(AppError::Forbidden(format!(
                "conversation '{conversation_id}' does not belong to space '{space_id}'"
            ))),
            None => Err(AppError::NotFound(format!(
                "conversation '{conversation_id}' not found"
            ))),
        }
    }

    async fn classify_conflict(&self, id: ApprovalId, org_id: OrgId) -> Result<AppError, AppError> {
        let row: Option<(String, i64, bool)> = sqlx::query_as(
            "SELECT status, base_revision, disable_allow_always FROM approvals WHERE id = $1 AND org_id = $2",
        )
        .bind(id.as_uuid())
        .bind(org_id.as_uuid())
        .fetch_optional(self.db.pool())
        .await
        .map_err(|e| db_err("inspecting approval status", e))?;
        Ok(match row {
            Some((st, rev, dis)) => AppError::Conflict(format!(
                "approval '{id}' conflict (status='{st}', rev={rev}, disable_allow_always={dis})"
            )),
            None => AppError::NotFound(format!("approval '{id}' not found")),
        })
    }
}

fn db_err(op: &str, err: sqlx::Error) -> AppError {
    AppError::Internal(format!("failed {op}: {err}"))
}
fn trim_opt(s: Option<&str>) -> Option<&str> {
    s.map(str::trim).filter(|v| !v.is_empty())
}

fn require_non_empty<'a>(val: &'a str, field: &str) -> Result<&'a str, AppError> {
    let t = val.trim();
    if t.is_empty() {
        return Err(AppError::BadRequest(format!("{field} must not be empty")));
    }
    Ok(t)
}

fn validate_text<'a>(
    a: &'a str,
    t: &'a str,
    s: &'a str,
) -> Result<(&'a str, &'a str, &'a str), AppError> {
    let (a, t, s) = (a.trim(), t.trim(), s.trim());
    if a.is_empty() || t.is_empty() || s.is_empty() {
        return Err(AppError::BadRequest(
            "action_kind, title, and summary must not be empty".into(),
        ));
    }
    Ok((a, t, s))
}

fn col<'r, T: sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres>>(
    r: &'r sqlx::postgres::PgRow,
    name: &'static str,
) -> Result<T, AppError> {
    r.try_get(name)
        .map_err(|e| AppError::Internal(format!("failed reading approvals.{name}: {e}")))
}

fn col_parse<T: FromStr<Err = AppError>>(
    r: &sqlx::postgres::PgRow,
    name: &'static str,
) -> Result<T, AppError> {
    col::<String>(r, name)?.parse()
}

fn row_to_approval_summary(r: &sqlx::postgres::PgRow) -> Result<ApprovalSummary, AppError> {
    Ok(ApprovalSummary {
        id: ApprovalId::from_uuid(col(r, "id")?),
        org_id: OrgId::from_uuid(col(r, "org_id")?),
        space_id: SpaceId::from_uuid(col(r, "space_id")?),
        conversation_id: col::<Option<Uuid>>(r, "conversation_id")?.map(ConversationId::from_uuid),
        requested_by: col::<Option<Uuid>>(r, "requested_by")?.map(UserId::from_uuid),
        action_kind: col(r, "action_kind")?,
        title: col(r, "title")?,
        summary: col(r, "summary")?,
        payload_json: col(r, "payload_json")?,
        risk_level: col_parse(r, "risk_level")?,
        status: col_parse(r, "status")?,
        decided_by: col::<Option<Uuid>>(r, "decided_by")?.map(UserId::from_uuid),
        decision_note: col(r, "decision_note")?,
        decided_at: col(r, "decided_at")?,
        expires_at: col(r, "expires_at")?,
        created_at: col(r, "created_at")?,
    })
}

fn row_to_stored_action(r: &sqlx::postgres::PgRow) -> Result<StoredActionApproval, AppError> {
    Ok(StoredActionApproval {
        id: ApprovalId::from_uuid(col(r, "id")?),
        org_id: OrgId::from_uuid(col(r, "org_id")?),
        space_id: SpaceId::from_uuid(col(r, "space_id")?),
        conversation_id: col::<Option<Uuid>>(r, "conversation_id")?.map(ConversationId::from_uuid),
        requested_by: col::<Option<Uuid>>(r, "requested_by")?.map(UserId::from_uuid),
        call_id: col(r, "call_id")?,
        base_revision: col(r, "base_revision")?,
        action_kind: col(r, "action_kind")?,
        title: col(r, "title")?,
        summary: col(r, "summary")?,
        payload_json: col(r, "payload_json")?,
        result_json: col(r, "result_json")?,
        risk_level: col_parse(r, "risk_level")?,
        status: col_parse(r, "status")?,
        trust_level: col_parse(r, "trust_level")?,
        held_ceiling: col_parse(r, "held_ceiling")?,
        disable_allow_always: col(r, "disable_allow_always")?,
        replayed_after_restart: col(r, "replayed_after_restart")?,
        decided_by: col::<Option<Uuid>>(r, "decided_by")?.map(UserId::from_uuid),
        decision_note: col(r, "decision_note")?,
        decided_at: col(r, "decided_at")?,
        execution_started_at: col(r, "execution_started_at")?,
        completed_at: col(r, "completed_at")?,
        expires_at: col(r, "expires_at")?,
        created_at: col(r, "created_at")?,
    })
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
                base_revision = base_revision + 1,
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

        let approval = row_to_approval_summary(&row)?;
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
#[path = "approvals_test.rs"]
mod tests;
