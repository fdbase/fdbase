//! PostgreSQL 17 repository for `memory_dream_runs`, `memory_dream_proposals`, undo snapshots,
//! and `memory_telemetry_events`.

use std::str::FromStr;

use chrono::{DateTime, Utc};
use fdbase_proto::{AppError, OrgId, SpaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{PgPool, Row};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::audit_gate::DreamAction;
use crate::planner::{DreamProposalApprovalStatus, DreamRunSnapshot, DreamRunStatus};

/// Persisted `memory_dream_runs` row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DreamRunRecord {
    pub id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub trigger_reason: String,
    pub status: DreamRunStatus,
    pub model_id: String,
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub proposed_count: i32,
    pub applied_count: i32,
    pub rejected_count: i32,
    pub circuit_break_reason: Option<String>,
    pub approval_id: Option<Uuid>,
    pub snapshot_json: Value,
    pub undo_applied_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub completed_at: Option<DateTime<Utc>>,
}

/// Persisted `memory_dream_proposals` row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DreamProposalRecord {
    pub id: Uuid,
    pub run_id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub action: DreamAction,
    pub target_entry_id: Option<Uuid>,
    pub kind: String,
    pub tier: String,
    pub topic_path: String,
    pub summary_line: String,
    pub content: String,
    pub source_uri: String,
    pub verbatim_quote: String,
    pub approval_status: DreamProposalApprovalStatus,
    pub reject_reason: Option<String>,
    pub created_at: DateTime<Utc>,
}

/// Parameters for creating a new dream run row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateDreamRunParams {
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub trigger_reason: String,
    pub model_id: String,
}

/// Parameters for finalizing a dream run row with metrics, status, and undo snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompleteDreamRunParams {
    pub run_id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub status: DreamRunStatus,
    pub model_id: String,
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub proposed_count: i32,
    pub applied_count: i32,
    pub rejected_count: i32,
    pub circuit_break_reason: Option<String>,
    pub approval_id: Option<Uuid>,
    pub snapshot: DreamRunSnapshot,
}

/// Parameters for inserting a proposal row into `memory_dream_proposals`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewDreamProposalRecord {
    pub run_id: Uuid,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub action: DreamAction,
    pub target_entry_id: Option<Uuid>,
    pub kind: String,
    pub tier: String,
    pub topic_path: String,
    pub summary_line: String,
    pub content: String,
    pub source_uri: String,
    pub verbatim_quote: String,
    pub approval_status: DreamProposalApprovalStatus,
    pub reject_reason: Option<String>,
}

/// Input for persisting a row into `memory_telemetry_events`.
#[derive(Debug, Clone, PartialEq)]
pub struct TelemetryEventInput {
    pub org_id: OrgId,
    pub space_id: Option<SpaceId>,
    pub session_id: Option<Uuid>,
    pub event_kind: String,
    pub metric_value: f64,
    pub metadata: Value,
}

/// PostgreSQL 17 repository for MemoryHub background dreamer.
#[derive(Debug, Clone)]
pub struct MemoryDreamerRepo {
    pool: PgPool,
}

impl MemoryDreamerRepo {
    #[must_use]
    pub const fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Inserts a new `running` record in `memory_dream_runs`.
    pub async fn create_run(
        &self,
        params: CreateDreamRunParams,
    ) -> Result<DreamRunRecord, AppError> {
        let row = sqlx::query(
            r#"
            INSERT INTO memory_dream_runs (org_id, space_id, trigger_reason, status, model_id)
            VALUES ($1, $2, $3, 'running', $4)
            RETURNING id, org_id, space_id, trigger_reason, status, model_id,
                      prompt_tokens, completion_tokens, proposed_count, applied_count,
                      rejected_count, circuit_break_reason, approval_id, snapshot_json,
                      undo_applied_at, created_at, completed_at
            "#,
        )
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(params.trigger_reason.trim())
        .bind(params.model_id.trim())
        .fetch_one(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed inserting memory_dream_runs: {err}")))?;

        row_to_dream_run(row)
    }

    /// Updates a dream run upon completion, pending approval, circuit break, or failure,
    /// persisting its undo snapshot in `snapshot_json`.
    pub async fn complete_run(
        &self,
        params: CompleteDreamRunParams,
    ) -> Result<DreamRunRecord, AppError> {
        let snapshot_json = serde_json::to_value(&params.snapshot).map_err(|err| {
            AppError::Internal(format!("failed serializing dream run snapshot: {err}"))
        })?;

        let row = sqlx::query(
            r#"
            UPDATE memory_dream_runs
            SET status = $4,
                model_id = $5,
                prompt_tokens = $6,
                completion_tokens = $7,
                proposed_count = $8,
                applied_count = $9,
                rejected_count = $10,
                circuit_break_reason = $11,
                approval_id = $12,
                snapshot_json = $13,
                completed_at = now()
            WHERE id = $1 AND org_id = $2 AND space_id = $3
            RETURNING id, org_id, space_id, trigger_reason, status, model_id,
                      prompt_tokens, completion_tokens, proposed_count, applied_count,
                      rejected_count, circuit_break_reason, approval_id, snapshot_json,
                      undo_applied_at, created_at, completed_at
            "#,
        )
        .bind(params.run_id)
        .bind(params.org_id.as_uuid())
        .bind(params.space_id.as_uuid())
        .bind(params.status.as_str())
        .bind(params.model_id.trim())
        .bind(params.prompt_tokens)
        .bind(params.completion_tokens)
        .bind(params.proposed_count)
        .bind(params.applied_count)
        .bind(params.rejected_count)
        .bind(params.circuit_break_reason.as_deref())
        .bind(params.approval_id)
        .bind(snapshot_json)
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed completing memory_dream_runs: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("dream run '{}' not found", params.run_id)))?;

        row_to_dream_run(row)
    }

    /// Inserts a batch of dream proposals inside a single transaction.
    pub async fn insert_proposals(
        &self,
        proposals: &[NewDreamProposalRecord],
    ) -> Result<Vec<DreamProposalRecord>, AppError> {
        if proposals.is_empty() {
            return Ok(Vec::new());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed starting proposal tx: {err}")))?;
        let mut inserted = Vec::with_capacity(proposals.len());

        for p in proposals {
            let row = sqlx::query(
                r#"
                INSERT INTO memory_dream_proposals (
                    run_id, org_id, space_id, action, target_entry_id, kind, tier,
                    topic_path, summary_line, content, source_uri, verbatim_quote,
                    approval_status, reject_reason
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
                RETURNING id, run_id, org_id, space_id, action, target_entry_id, kind, tier,
                          topic_path, summary_line, content, source_uri, verbatim_quote,
                          approval_status, reject_reason, created_at
                "#,
            )
            .bind(p.run_id)
            .bind(p.org_id.as_uuid())
            .bind(p.space_id.as_uuid())
            .bind(p.action.as_str())
            .bind(p.target_entry_id)
            .bind(&p.kind)
            .bind(&p.tier)
            .bind(&p.topic_path)
            .bind(&p.summary_line)
            .bind(&p.content)
            .bind(&p.source_uri)
            .bind(&p.verbatim_quote)
            .bind(p.approval_status.as_str())
            .bind(p.reject_reason.as_deref())
            .fetch_one(&mut *tx)
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed inserting memory_dream_proposals: {err}"))
            })?;

            inserted.push(row_to_dream_proposal(row)?);
        }

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing proposal tx: {err}")))?;

        Ok(inserted)
    }

    /// Fetches a single dream run strictly scoped to `(org_id, space_id)`.
    pub async fn get_run(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        run_id: Uuid,
    ) -> Result<DreamRunRecord, AppError> {
        let row = sqlx::query(
            r#"
            SELECT id, org_id, space_id, trigger_reason, status, model_id,
                   prompt_tokens, completion_tokens, proposed_count, applied_count,
                   rejected_count, circuit_break_reason, approval_id, snapshot_json,
                   undo_applied_at, created_at, completed_at
            FROM memory_dream_runs
            WHERE id = $1 AND org_id = $2 AND space_id = $3
            "#,
        )
        .bind(run_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed fetching memory_dream_runs: {err}")))?
        .ok_or_else(|| AppError::NotFound(format!("dream run '{run_id}' not found")))?;

        row_to_dream_run(row)
    }

    /// Lists recent dream runs for `(org_id, space_id)`.
    pub async fn list_runs(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        limit: i64,
    ) -> Result<Vec<DreamRunRecord>, AppError> {
        let clamped = limit.clamp(1, 200);
        let rows = sqlx::query(
            r#"
            SELECT id, org_id, space_id, trigger_reason, status, model_id,
                   prompt_tokens, completion_tokens, proposed_count, applied_count,
                   rejected_count, circuit_break_reason, approval_id, snapshot_json,
                   undo_applied_at, created_at, completed_at
            FROM memory_dream_runs
            WHERE org_id = $1 AND space_id = $2
            ORDER BY created_at DESC
            LIMIT $3
            "#,
        )
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .bind(clamped)
        .fetch_all(&self.pool)
        .await
        .map_err(|err| AppError::Internal(format!("failed listing memory_dream_runs: {err}")))?;

        rows.into_iter().map(row_to_dream_run).collect()
    }

    /// Lists proposals belonging to a specific dream run within `(org_id, space_id)`.
    pub async fn list_proposals_for_run(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        run_id: Uuid,
    ) -> Result<Vec<DreamProposalRecord>, AppError> {
        let rows = sqlx::query(
            r#"
            SELECT id, run_id, org_id, space_id, action, target_entry_id, kind, tier,
                   topic_path, summary_line, content, source_uri, verbatim_quote,
                   approval_status, reject_reason, created_at
            FROM memory_dream_proposals
            WHERE run_id = $1 AND org_id = $2 AND space_id = $3
            ORDER BY created_at ASC
            "#,
        )
        .bind(run_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_all(&self.pool)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed listing memory_dream_proposals: {err}"))
        })?;

        rows.into_iter().map(row_to_dream_proposal).collect()
    }

    /// Marks a dream run and its applied proposals as `undone`, recording `undo_applied_at`.
    pub async fn mark_run_undone(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
        run_id: Uuid,
    ) -> Result<DreamRunRecord, AppError> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|err| AppError::Internal(format!("failed starting undo tx: {err}")))?;

        let row = sqlx::query(
            r#"
            UPDATE memory_dream_runs
            SET status = 'undone',
                undo_applied_at = now()
            WHERE id = $1 AND org_id = $2 AND space_id = $3 AND undo_applied_at IS NULL
            RETURNING id, org_id, space_id, trigger_reason, status, model_id,
                      prompt_tokens, completion_tokens, proposed_count, applied_count,
                      rejected_count, circuit_break_reason, approval_id, snapshot_json,
                      undo_applied_at, created_at, completed_at
            "#,
        )
        .bind(run_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .fetch_optional(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("failed marking dream run undone: {err}")))?
        .ok_or_else(|| {
            AppError::Conflict(format!("dream run '{run_id}' not found or already undone"))
        })?;

        sqlx::query(
            r#"
            UPDATE memory_dream_proposals
            SET approval_status = 'undone'
            WHERE run_id = $1 AND org_id = $2 AND space_id = $3 AND approval_status = 'applied'
            "#,
        )
        .bind(run_id)
        .bind(org_id.as_uuid())
        .bind(space_id.as_uuid())
        .execute(&mut *tx)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed marking dream proposals undone: {err}"))
        })?;

        tx.commit()
            .await
            .map_err(|err| AppError::Internal(format!("failed committing undo tx: {err}")))?;

        row_to_dream_run(row)
    }

    /// Persists an observability event into `memory_telemetry_events`.
    pub async fn record_telemetry_event(
        &self,
        event: TelemetryEventInput,
    ) -> Result<Uuid, AppError> {
        let id: Uuid = sqlx::query_scalar(
            r#"
            INSERT INTO memory_telemetry_events (
                org_id, space_id, session_id, event_kind, metric_value, metadata
            )
            VALUES ($1, $2, $3, $4, $5, $6)
            RETURNING id
            "#,
        )
        .bind(event.org_id.as_uuid())
        .bind(event.space_id.map(|s| s.as_uuid()))
        .bind(event.session_id)
        .bind(event.event_kind.trim())
        .bind(event.metric_value)
        .bind(event.metadata)
        .fetch_one(&self.pool)
        .await
        .map_err(|err| {
            AppError::Internal(format!("failed inserting memory_telemetry_events: {err}"))
        })?;

        Ok(id)
    }
}

fn map_col_err(col: &'static str) -> impl FnOnce(sqlx::Error) -> AppError {
    move |err| AppError::Internal(format!("failed decoding column '{col}': {err}"))
}

fn row_to_dream_run(row: sqlx::postgres::PgRow) -> Result<DreamRunRecord, AppError> {
    let org_uuid: Uuid = row.try_get("org_id").map_err(map_col_err("org_id"))?;
    let space_uuid: Uuid = row.try_get("space_id").map_err(map_col_err("space_id"))?;
    let status_raw: String = row.try_get("status").map_err(map_col_err("status"))?;

    Ok(DreamRunRecord {
        id: row.try_get("id").map_err(map_col_err("id"))?,
        org_id: OrgId::from_uuid(org_uuid),
        space_id: SpaceId::from_uuid(space_uuid),
        trigger_reason: row
            .try_get("trigger_reason")
            .map_err(map_col_err("trigger_reason"))?,
        status: DreamRunStatus::from_str(&status_raw)?,
        model_id: row.try_get("model_id").map_err(map_col_err("model_id"))?,
        prompt_tokens: row
            .try_get("prompt_tokens")
            .map_err(map_col_err("prompt_tokens"))?,
        completion_tokens: row
            .try_get("completion_tokens")
            .map_err(map_col_err("completion_tokens"))?,
        proposed_count: row
            .try_get("proposed_count")
            .map_err(map_col_err("proposed_count"))?,
        applied_count: row
            .try_get("applied_count")
            .map_err(map_col_err("applied_count"))?,
        rejected_count: row
            .try_get("rejected_count")
            .map_err(map_col_err("rejected_count"))?,
        circuit_break_reason: row
            .try_get("circuit_break_reason")
            .map_err(map_col_err("circuit_break_reason"))?,
        approval_id: row
            .try_get("approval_id")
            .map_err(map_col_err("approval_id"))?,
        snapshot_json: row
            .try_get("snapshot_json")
            .map_err(map_col_err("snapshot_json"))?,
        undo_applied_at: row
            .try_get("undo_applied_at")
            .map_err(map_col_err("undo_applied_at"))?,
        created_at: row
            .try_get("created_at")
            .map_err(map_col_err("created_at"))?,
        completed_at: row
            .try_get("completed_at")
            .map_err(map_col_err("completed_at"))?,
    })
}

fn row_to_dream_proposal(row: sqlx::postgres::PgRow) -> Result<DreamProposalRecord, AppError> {
    let org_uuid: Uuid = row.try_get("org_id").map_err(map_col_err("org_id"))?;
    let space_uuid: Uuid = row.try_get("space_id").map_err(map_col_err("space_id"))?;
    let action_raw: String = row.try_get("action").map_err(map_col_err("action"))?;
    let approval_raw: String = row
        .try_get("approval_status")
        .map_err(map_col_err("approval_status"))?;

    Ok(DreamProposalRecord {
        id: row.try_get("id").map_err(map_col_err("id"))?,
        run_id: row.try_get("run_id").map_err(map_col_err("run_id"))?,
        org_id: OrgId::from_uuid(org_uuid),
        space_id: SpaceId::from_uuid(space_uuid),
        action: DreamAction::from_str(&action_raw)?,
        target_entry_id: row
            .try_get("target_entry_id")
            .map_err(map_col_err("target_entry_id"))?,
        kind: row.try_get("kind").map_err(map_col_err("kind"))?,
        tier: row.try_get("tier").map_err(map_col_err("tier"))?,
        topic_path: row
            .try_get("topic_path")
            .map_err(map_col_err("topic_path"))?,
        summary_line: row
            .try_get("summary_line")
            .map_err(map_col_err("summary_line"))?,
        content: row.try_get("content").map_err(map_col_err("content"))?,
        source_uri: row
            .try_get("source_uri")
            .map_err(map_col_err("source_uri"))?,
        verbatim_quote: row
            .try_get("verbatim_quote")
            .map_err(map_col_err("verbatim_quote"))?,
        approval_status: DreamProposalApprovalStatus::from_str(&approval_raw)?,
        reject_reason: row
            .try_get("reject_reason")
            .map_err(map_col_err("reject_reason"))?,
        created_at: row
            .try_get("created_at")
            .map_err(map_col_err("created_at"))?,
    })
}
