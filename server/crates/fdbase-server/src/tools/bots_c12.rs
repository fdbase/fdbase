//! C12 domain & PG17 transaction primitives:
//! - PG17 transactional Rewind (exempts earlier-turn async steps, `<= 12 KiB` recap,
//!   supersede guard, and managed-worktree-only rollback validation),
//! - Independent async decision cards (`chat.request_decision`, never auto-answered),
//! - Quote Reply truncation (500B / 4,000B), `<replying_to>` host block, Dreaming isolation,
//!   and implicit-prepend group dispatch planning,
//! - Opt-in Usage Brake (`hop_depth > 0`, default OFF) and atomic `continue_chain` CAS (`409`).

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Mutex;

use fdbase_ext::{BoxFuture, ToolHandler};
use fdbase_proto::sync::LockExt;
use fdbase_proto::{
    AppError, Principal, SpaceId, ToolDescriptor, ToolExecutionOutput, ToolRiskLevel,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

pub const REWIND_RECAP_MAX_BYTES: usize = 12 * 1024;
pub const REWIND_RECAP_MAX_TOKENS: usize = 4_000;
pub const QUOTE_TEXT_MAX_BYTES: usize = 500;
pub const REPLY_PART_MAX_BYTES: usize = 4_000;

/// Single-transaction PG17 rewind SQL marking target and later turns while exempting
/// async steps belonging to earlier turns (`turn_seq < target_turn_seq`).
pub const REWIND_MESSAGES_SQL: &str = "UPDATE messages SET rewound_at = NOW() \
WHERE conversation_id = $1 AND space_id = $2 AND rewound_at IS NULL \
AND created_at >= (SELECT created_at FROM messages WHERE id = $3 AND conversation_id = $1) \
AND COALESCE((metadata_json->>'turn_seq')::bigint, $4) >= $4 RETURNING id";

/// PG17 atomic CAS SQL for `continue_chain`: only one concurrent Continue succeeds;
/// subsequent callers receive 0 rows and map to `409 Conflict`.
pub const CONTINUE_CHAIN_SQL: &str = "UPDATE bot_team_tasks \
SET paused_reason = NULL, status = 'pending', updated_at = NOW() \
WHERE id = $1 AND space_id = $2 AND paused_reason IS NOT NULL RETURNING id";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageBrakeConfig {
    pub max_conversation_rounds: Option<u16>,
    pub pause_near_usage_pct: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum UsageBrakeDecision {
    Proceed,
    Paused { reason: String },
}

pub fn evaluate_usage_brake(
    hop_depth: u16,
    current_usage_pct: Option<u8>,
    config: UsageBrakeConfig,
) -> UsageBrakeDecision {
    if hop_depth == 0 {
        return UsageBrakeDecision::Proceed;
    }
    if let Some(max_rounds) = config.max_conversation_rounds
        && hop_depth >= max_rounds
    {
        return UsageBrakeDecision::Paused {
            reason: format!("max_conversation_rounds_reached ({hop_depth}/{max_rounds})"),
        };
    }
    if let (Some(limit_pct), Some(usage_pct)) = (config.pause_near_usage_pct, current_usage_pct)
        && usage_pct >= limit_pct
    {
        return UsageBrakeDecision::Paused {
            reason: format!("usage_near_limit ({usage_pct}% >= {limit_pct}%)"),
        };
    }
    UsageBrakeDecision::Proceed
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ContinueChainOutcome {
    Resumed,
}

#[derive(Default)]
pub struct ContinueChainCoordinator {
    paused_tasks: Mutex<HashSet<Uuid>>,
}

impl ContinueChainCoordinator {
    pub fn mark_paused(&self, task_id: Uuid) {
        self.paused_tasks.locked().insert(task_id);
    }

    pub fn try_continue(&self, task_id: Uuid) -> Result<ContinueChainOutcome, AppError> {
        let removed = self.paused_tasks.locked().remove(&task_id);
        if removed {
            Ok(ContinueChainOutcome::Resumed)
        } else {
            Err(AppError::Conflict(format!(
                "team task '{task_id}' is no longer paused or already continued"
            )))
        }
    }
}

/// Executes atomic PG17 CAS to resume a usage-braked team delegation chain.
pub async fn execute_continue_chain_atomic(
    pool: &PgPool,
    task_id: Uuid,
    space_id: SpaceId,
) -> Result<ContinueChainOutcome, AppError> {
    let resumed_id: Option<Uuid> = sqlx::query_scalar(CONTINUE_CHAIN_SQL)
        .bind(task_id)
        .bind(space_id.as_uuid())
        .fetch_optional(pool)
        .await
        .map_err(|err| AppError::Internal(format!("continue_chain PG17 CAS failed: {err}")))?;
    if resumed_id.is_some() {
        Ok(ContinueChainOutcome::Resumed)
    } else {
        Err(AppError::Conflict(format!(
            "team task '{task_id}' is no longer paused or already continued"
        )))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuoteReplyPayload {
    pub reply_to_message_id: Uuid,
    pub reply_to_bot_slug: String,
    pub quoted_text: String,
    pub reply_part: Option<String>,
    pub dreaming_isolated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuoteDispatchPlan {
    pub parallel: Vec<String>,
    pub summarizer: Option<String>,
}

pub fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    input[..end].to_string()
}

pub fn build_quote_reply(
    reply_to_message_id: Uuid,
    reply_to_bot_slug: &str,
    quoted_text: &str,
    reply_part: Option<&str>,
) -> QuoteReplyPayload {
    QuoteReplyPayload {
        reply_to_message_id,
        reply_to_bot_slug: reply_to_bot_slug.trim().to_string(),
        quoted_text: truncate_utf8_bytes(quoted_text.trim(), QUOTE_TEXT_MAX_BYTES),
        reply_part: reply_part
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| truncate_utf8_bytes(s, REPLY_PART_MAX_BYTES)),
        dreaming_isolated: true,
    }
}

pub fn format_replying_to_host_block(quote: &QuoteReplyPayload) -> String {
    let body = quote.reply_part.as_deref().unwrap_or(&quote.quoted_text);
    format!(
        "<replying_to bot=\"{}\" message_id=\"{}\">{}</replying_to>",
        quote.reply_to_bot_slug, quote.reply_to_message_id, body
    )
}

/// Dreaming memory extraction input: physically isolates `user_content` from quoted bot text.
pub fn extract_dreaming_input<'a>(
    user_content: &'a str,
    _quote: Option<&QuoteReplyPayload>,
) -> &'a str {
    user_content.trim()
}

/// Resolves group-chat fanout when replying to a bot message: the replied-to bot is
/// implicitly prepended before explicit `@mentions`, deduplicated case-insensitively,
/// with the last entry serving as `summarizer` and all preceding entries running in `parallel`.
pub fn resolve_quote_reply_dispatch(
    reply_to_bot_slug: Option<&str>,
    mentioned_slugs: &[String],
) -> QuoteDispatchPlan {
    let mut ordered: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    if let Some(slug) = reply_to_bot_slug.map(str::trim).filter(|s| !s.is_empty())
        && seen.insert(slug.to_ascii_lowercase())
    {
        ordered.push(slug.to_string());
    }
    for raw in mentioned_slugs {
        let slug = raw.trim();
        if !slug.is_empty() && seen.insert(slug.to_ascii_lowercase()) {
            ordered.push(slug.to_string());
        }
    }
    let summarizer = ordered.pop();
    QuoteDispatchPlan {
        parallel: ordered,
        summarizer,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewindMessageRecord {
    pub id: Uuid,
    pub turn_seq: u64,
    pub seq_pos: usize,
    pub is_async_step: bool,
    pub is_recap: bool,
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RewindPlan {
    pub rewound_ids: Vec<Uuid>,
    pub exempted_async_ids: Vec<Uuid>,
    pub recap: String,
    pub restored_draft: String,
}

/// Computes the byte cap for cross-engine rewind recap: `min(window/10 * 3B, 12 KiB)`.
pub fn compute_rewind_recap_max_bytes(next_context_window_tokens: Option<usize>) -> usize {
    let Some(window_tokens) = next_context_window_tokens else {
        return REWIND_RECAP_MAX_BYTES;
    };
    let tenth_tokens = (window_tokens / 10).min(REWIND_RECAP_MAX_TOKENS);
    tenth_tokens.saturating_mul(3).min(REWIND_RECAP_MAX_BYTES)
}

pub fn plan_conversation_rewind(
    messages: &[RewindMessageRecord],
    target_message_id: Uuid,
    existing_draft: &str,
) -> Result<RewindPlan, AppError> {
    let target = messages
        .iter()
        .find(|m| m.id == target_message_id)
        .ok_or_else(|| AppError::NotFound(format!("message '{target_message_id}' not found")))?;
    let mut rewound_ids = Vec::new();
    let mut exempted_async_ids = Vec::new();
    let mut recap_lines = Vec::new();
    for msg in messages {
        if msg.seq_pos < target.seq_pos {
            if !msg.is_recap && !msg.content.trim().is_empty() {
                recap_lines.push(format!("{}: {}", msg.role, msg.content.trim()));
            }
        } else if msg.is_async_step && msg.turn_seq < target.turn_seq {
            exempted_async_ids.push(msg.id);
        } else {
            rewound_ids.push(msg.id);
        }
    }
    let recap = truncate_utf8_bytes(&recap_lines.join("\n"), REWIND_RECAP_MAX_BYTES);
    let restored_draft = if existing_draft.trim().is_empty() {
        target.content.clone()
    } else {
        format!("{}\n\n{}", target.content, existing_draft.trim())
    };
    Ok(RewindPlan {
        rewound_ids,
        exempted_async_ids,
        recap,
        restored_draft,
    })
}

/// Tracks per-conversation rewind generations so a newer rewind supersedes an earlier in-flight one.
#[derive(Default)]
pub struct RewindSessionGuard {
    generations: Mutex<HashMap<Uuid, u64>>,
}

impl RewindSessionGuard {
    pub fn begin(&self, conversation_id: Uuid) -> u64 {
        let mut map = self.generations.locked();
        let next = map.get(&conversation_id).copied().unwrap_or(0) + 1;
        map.insert(conversation_id, next);
        next
    }

    pub fn is_superseded(&self, conversation_id: Uuid, generation: u64) -> bool {
        self.generations
            .locked()
            .get(&conversation_id)
            .is_some_and(|latest| *latest > generation)
    }
}

/// Executes the single-transaction PG17 logical rewind tombstone update.
pub async fn execute_rewind_transaction(
    pool: &PgPool,
    conversation_id: Uuid,
    space_id: SpaceId,
    target_message_id: Uuid,
    target_turn_seq: i64,
) -> Result<Vec<Uuid>, AppError> {
    let mut tx = pool
        .begin()
        .await
        .map_err(|err| AppError::Internal(format!("rewind begin tx failed: {err}")))?;
    let rewound_ids: Vec<Uuid> = sqlx::query_scalar(REWIND_MESSAGES_SQL)
        .bind(conversation_id)
        .bind(space_id.as_uuid())
        .bind(target_message_id)
        .bind(target_turn_seq)
        .fetch_all(&mut *tx)
        .await
        .map_err(|err| AppError::Internal(format!("rewind update failed: {err}")))?;
    tx.commit()
        .await
        .map_err(|err| AppError::Internal(format!("rewind commit tx failed: {err}")))?;
    Ok(rewound_ids)
}

pub fn validate_worktree_rollback(
    is_managed_worktree: bool,
    has_pre_turn_snapshot: bool,
    target_dir: &Path,
    main_project_dir: &Path,
) -> Result<(), AppError> {
    if !is_managed_worktree || target_dir == main_project_dir {
        return Err(AppError::Forbidden(
            "rewind rollback is restricted to FDBase-managed worktrees; main project dir is never modified"
                .into(),
        ));
    }
    if !has_pre_turn_snapshot {
        return Err(AppError::BadRequest(
            "rewind directory rollback requires a pre-turn git snapshot".into(),
        ));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecisionCardStatus {
    AwaitingUser,
    Answered,
    Invalidated,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecisionAutoApproveOutcome {
    pub status: DecisionCardStatus,
    pub auto_answered: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecisionCard {
    pub id: Uuid,
    pub question: String,
    pub options: Vec<String>,
    pub suggested_index: Option<usize>,
    pub status: DecisionCardStatus,
    pub selected_answer: Option<String>,
}

impl DecisionCard {
    pub fn invalidate_on_rewind(&mut self) {
        if self.status == DecisionCardStatus::AwaitingUser {
            self.status = DecisionCardStatus::Invalidated;
        }
    }

    pub fn submit_user_answer(&mut self, answer: String) -> Result<(), AppError> {
        if self.status != DecisionCardStatus::AwaitingUser {
            return Err(AppError::Conflict(
                "decision card is no longer awaiting user input".into(),
            ));
        }
        let trimmed = answer.trim();
        if trimmed.is_empty() {
            return Err(AppError::BadRequest(
                "decision card answer cannot be empty".into(),
            ));
        }
        self.selected_answer = Some(trimmed.to_string());
        self.status = DecisionCardStatus::Answered;
        Ok(())
    }
}

/// Evaluates a decision card under permission auto-approval: auto-approve NEVER answers
/// an async decision card on the user's behalf.
pub fn evaluate_decision_card_with_auto_approve(
    card: &DecisionCard,
    _auto_approve_enabled: bool,
) -> DecisionAutoApproveOutcome {
    DecisionAutoApproveOutcome {
        status: card.status,
        auto_answered: false,
    }
}

/// Built-in non-blocking `chat.request_decision` tool (independent of permission approvals).
pub struct ChatRequestDecisionTool;

impl ChatRequestDecisionTool {
    pub const fn new() -> Self {
        Self
    }
}

impl Default for ChatRequestDecisionTool {
    fn default() -> Self {
        Self::new()
    }
}

impl ToolHandler for ChatRequestDecisionTool {
    fn descriptor(&self) -> ToolDescriptor {
        ToolDescriptor {
            name: "chat.request_decision".to_string(),
            module_id: "chat".to_string(),
            description: "Post an asynchronous user decision card with numbered options. \
                Never auto-answered by permission auto-approve."
                .to_string(),
            risk_level: ToolRiskLevel::ReadOnly,
            parameters_schema: json!({
                "type": "object",
                "required": ["question", "options"],
                "properties": {
                    "question": { "type": "string" },
                    "options": {
                        "type": "array",
                        "items": { "type": "string" },
                        "minItems": 2
                    },
                    "suggested_index": { "type": "integer", "minimum": 0 }
                }
            }),
        }
    }

    fn execute<'a>(
        &'a self,
        _principal: &'a Principal,
        _space_id: SpaceId,
        args: Value,
    ) -> BoxFuture<'a, Result<ToolExecutionOutput, AppError>> {
        Box::pin(async move {
            let question = args
                .get("question")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    AppError::BadRequest(
                        "chat.request_decision requires a non-empty 'question'".into(),
                    )
                })?
                .to_string();
            let options: Vec<String> = args
                .get("options")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            if options.len() < 2 {
                return Err(AppError::BadRequest(
                    "chat.request_decision requires at least 2 non-empty options".into(),
                ));
            }
            let suggested_index = args
                .get("suggested_index")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .filter(|idx| *idx < options.len());

            let card = DecisionCard {
                id: Uuid::new_v4(),
                question,
                options,
                suggested_index,
                status: DecisionCardStatus::AwaitingUser,
                selected_answer: None,
            };
            let result_json = json!({
                "decision_card": card,
                "async": true,
                "never_auto_answer": true,
                "auto_approve_bypassed": false,
            });
            Ok(ToolExecutionOutput {
                tool_name: "chat.request_decision".to_string(),
                ok: true,
                summary: "Posted async decision card awaiting user selection".to_string(),
                result_json,
            })
        })
    }
}

#[cfg(test)]
#[path = "bots_c12_tests.rs"]
mod tests;
