//! Helper routines for `plan.propose_start_work` HITL approval pre-validation and execution.

use fdbase_mod_chat::ProposalStatus;
use fdbase_proto::dto::approvals::ApprovalSummary;
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::{AppError, ConversationId, Principal, SpaceRole};
use serde_json::json;
use uuid::Uuid;

use crate::state::RuntimeServices;

/// Validated context prepared BEFORE committing an approval decision for `plan.propose_start_work`.
pub(super) struct PreparedPlanStartWork {
    pub(super) conversation_id: ConversationId,
    pub(super) proposal_id: Uuid,
    pub(super) to_bot_id: Option<Uuid>,
}

fn extract_uuid_field(payload: &serde_json::Value, key: &str) -> Option<Uuid> {
    payload
        .get(key)
        .and_then(serde_json::Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
}

/// Pre-validates `plan.propose_start_work` approval payload, conversation ownership, active
/// proposal status, and target bot BEFORE committing the approval status transition.
pub(super) async fn prepare_plan_start_work(
    services: &RuntimeServices,
    principal: &Principal,
    existing: &ApprovalSummary,
    is_approve: bool,
) -> Result<PreparedPlanStartWork, AppError> {
    let payload_conv_id = extract_uuid_field(&existing.payload_json, "conversation_id")
        .map(ConversationId::from_uuid);
    if let (Some(explicit), Some(in_payload)) = (existing.conversation_id, payload_conv_id)
        && explicit != in_payload
    {
        return Err(AppError::Forbidden(format!(
            "approval '{}' conversation_id mismatch between column and payload",
            existing.id
        )));
    }
    let conversation_id = existing
        .conversation_id
        .or(payload_conv_id)
        .ok_or_else(|| {
            AppError::BadRequest(format!(
                "plan approval '{}' is missing conversation_id",
                existing.id
            ))
        })?;

    let conv = services
        .chat
        .get_conversation(principal, conversation_id)
        .await?;
    if conv.space_id != existing.space_id {
        return Err(AppError::Forbidden(format!(
            "conversation '{conversation_id}' belongs to space '{}', refusing plan approval '{}' in space '{}'",
            conv.space_id, existing.id, existing.space_id
        )));
    }
    services
        .core
        .spaces
        .require_space_access(principal, conv.space_id, SpaceRole::Admin)
        .await?;

    let proposal_id =
        extract_uuid_field(&existing.payload_json, "proposal_id").ok_or_else(|| {
            AppError::BadRequest(format!(
                "plan approval '{}' is missing valid proposal_id",
                existing.id
            ))
        })?;

    if !is_approve {
        return Ok(PreparedPlanStartWork {
            conversation_id,
            proposal_id,
            to_bot_id: None,
        });
    }

    let latest = services
        .chat
        .get_latest_plan(principal, conversation_id)
        .await?
        .ok_or_else(|| {
            AppError::Conflict(format!(
                "plan proposal '{proposal_id}' has no active plan version"
            ))
        })?;
    if latest.proposal_id != Some(proposal_id) || latest.proposal_status != ProposalStatus::Pending
    {
        return Err(AppError::Conflict(format!(
            "plan proposal '{proposal_id}' is invalidated or stale"
        )));
    }

    let to_bot_id = if let Some(explicit_bot) =
        extract_uuid_field(&existing.payload_json, "to_bot_id")
    {
        let bot = services
            .bots
            .get_bot(principal, existing.space_id, explicit_bot)
            .await?;
        bot.id
    } else {
        let enabled = services
            .bots
            .list_bots(principal, existing.space_id, true)
            .await?;
        if let Some(first) = enabled.first() {
            first.id
        } else {
            let all = services
                .bots
                .list_bots(principal, existing.space_id, false)
                .await?;
            all.first()
                .map(|b| b.id)
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "no bot configured in this space to execute plan work tasks; create a bot or specify to_bot_id".into(),
                    )
                })?
        }
    };

    Ok(PreparedPlanStartWork {
        conversation_id,
        proposal_id,
        to_bot_id: Some(to_bot_id),
    })
}

/// Spawns topological execution tasks in `bot_team_tasks` after a `plan.propose_start_work`
/// approval has been committed as `Approved`.
pub(super) async fn execute_plan_start_work_approval(
    services: &RuntimeServices,
    principal: &Principal,
    approval: &ApprovalSummary,
    prepared: PreparedPlanStartWork,
) -> Result<(), AppError> {
    let to_bot_id = prepared.to_bot_id.ok_or_else(|| {
        AppError::Internal("missing target bot_id for approved plan start-work".into())
    })?;
    let spawned = services
        .chat
        .confirm_plan_start_work(
            principal,
            prepared.conversation_id,
            prepared.proposal_id,
            to_bot_id,
        )
        .await?;
    let spawned_ids: Vec<Uuid> = spawned.iter().map(|t| t.id).collect();
    let approval_id_str = approval.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(approval.space_id),
            Some(principal.user_id),
            "plan.start_work_approved",
            "approval",
            Some(&approval_id_str),
            json!({
                "approval_id": approval.id,
                "conversation_id": prepared.conversation_id,
                "proposal_id": prepared.proposal_id,
                "to_bot_id": to_bot_id,
                "spawned_task_ids": spawned_ids,
            }),
            None,
        )
        .await?;

    let _ = services.core.events.publish(SystemEvent::BotActivity {
        org_id: principal.org_id,
        space_id: approval.space_id,
        thread_id: None,
        bot_id: Some(to_bot_id),
        action: "plan_work_tasks_spawned".to_string(),
        summary: format!(
            "已批准规划并派生 {} 项执行任务：{}",
            spawned.len(),
            approval.title
        ),
        attention_dot: AttentionDot::Unread,
    });
    Ok(())
}

/// Marks the linked `chat_plans` proposal as rejected and keeps the plan open after a
/// `plan.propose_start_work` approval is rejected.
pub(super) async fn execute_plan_start_work_rejection(
    services: &RuntimeServices,
    principal: &Principal,
    approval: &ApprovalSummary,
    prepared: PreparedPlanStartWork,
) -> Result<(), AppError> {
    match services
        .chat
        .reject_plan_proposal(
            principal,
            prepared.conversation_id,
            prepared.proposal_id,
            approval.decision_note.as_deref(),
        )
        .await
    {
        Ok(_) => {}
        Err(AppError::Conflict(reason) | AppError::NotFound(reason)) => {
            tracing::info!(
                approval_id = %approval.id,
                conversation_id = %prepared.conversation_id,
                proposal_id = %prepared.proposal_id,
                %reason,
                "plan proposal already finalized or invalidated during rejection; keeping decision idempotent"
            );
        }
        Err(err) => return Err(err),
    }

    let approval_id_str = approval.id.to_string();
    let _ = services
        .core
        .audit
        .record(
            principal.org_id,
            Some(approval.space_id),
            Some(principal.user_id),
            "plan.start_work_rejected",
            "approval",
            Some(&approval_id_str),
            json!({
                "approval_id": approval.id,
                "conversation_id": prepared.conversation_id,
                "proposal_id": prepared.proposal_id,
                "decision_note": approval.decision_note,
            }),
            None,
        )
        .await?;
    Ok(())
}
