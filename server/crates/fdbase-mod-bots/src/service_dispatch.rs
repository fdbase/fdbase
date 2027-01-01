//! Concurrent group-chat bot turn dispatch (`ExplicitMention` parallel fanout + fusion summary
//! and `UnmentionedFallback` `(pass)` cascade) for `fdbase-mod-bots`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use fdbase_proto::dto::approvals::TrustCeiling;
use fdbase_proto::dto::bots::{
    BotMessageAttachmentDto, BotPluginBindingDto, BotSummary, BotThreadMessageDto,
};
use fdbase_proto::{AppError, OrgId, SpaceId, UserId};
use serde_json::Value;
use tokio::task::JoinSet;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::domain::{
    GroupRoutingMode, MentionPlan, PARALLEL_ANTI_ANCHORING_GUIDANCE,
    SINGLE_BOT_PLEASANTRY_GUIDANCE, is_pass_reply,
};
use crate::service::{
    BotReplyContext, BotReplyExecutor, BotSummaryContext, GroupTurnDispatchResult,
};

/// Orchestrates a single group-chat user turn:
/// - `ExplicitMention` (2+ bots): runs `N-1` `target_bots` in blind parallel (`JoinSet` with
///   per-bot timeout; timeouts/errors mark failed without blocking summary) + anti-anchoring rules,
///   then invokes `summarizer_bot` once to fuse its own view.
/// - `UnmentionedFallback`: cascades `fallback_chain` with pleasantry rule until first non-`(pass)`.
/// - Bot reply bodies are NEVER re-parsed for `@slug` mentions (zero secondary fanout).
#[allow(clippy::too_many_arguments)]
// reason: pure orchestration boundary decoupled from PG17 repository for deterministic unit testing
pub async fn execute_group_turn_dispatch(
    executor: Arc<dyn BotReplyExecutor>,
    plan: &MentionPlan,
    org_id: OrgId,
    space_id: SpaceId,
    thread_id: Uuid,
    user_prompt: &str,
    recent_history: &[BotThreadMessageDto],
    allowed_plugins_by_bot: &HashMap<Uuid, Vec<BotPluginBindingDto>>,
    reasoning_effort: Option<String>,
    sop_graph_json: Option<Value>,
    acting_user_id: Option<UserId>,
    model_override: Option<String>,
    attachments: Vec<BotMessageAttachmentDto>,
    cancel_token: CancellationToken,
    reply_timeout: Duration,
) -> Result<GroupTurnDispatchResult, AppError> {
    execute_group_turn_dispatch_with_ceiling(
        executor,
        plan,
        org_id,
        space_id,
        thread_id,
        user_prompt,
        recent_history,
        allowed_plugins_by_bot,
        reasoning_effort,
        sop_graph_json,
        acting_user_id,
        model_override,
        attachments,
        cancel_token,
        reply_timeout,
        None,
    )
    .await
}

/// Variant of [`execute_group_turn_dispatch`] that propagates an explicit cross-trust-domain
/// [`TrustCeiling`] (e.g. from external triggers, webhooks, or low-role callers).
#[allow(clippy::too_many_arguments)]
// reason: pure orchestration boundary decoupled from PG17 repository for deterministic unit testing
pub async fn execute_group_turn_dispatch_with_ceiling(
    executor: Arc<dyn BotReplyExecutor>,
    plan: &MentionPlan,
    org_id: OrgId,
    space_id: SpaceId,
    thread_id: Uuid,
    user_prompt: &str,
    recent_history: &[BotThreadMessageDto],
    allowed_plugins_by_bot: &HashMap<Uuid, Vec<BotPluginBindingDto>>,
    reasoning_effort: Option<String>,
    sop_graph_json: Option<Value>,
    acting_user_id: Option<UserId>,
    model_override: Option<String>,
    attachments: Vec<BotMessageAttachmentDto>,
    cancel_token: CancellationToken,
    reply_timeout: Duration,
    trust_ceiling: Option<TrustCeiling>,
) -> Result<GroupTurnDispatchResult, AppError> {
    let empty = GroupTurnDispatchResult {
        parallel_replies: Vec::new(),
        summary_reply: None,
        failed_bot_slugs: Vec::new(),
        all_passed: false,
        cancelled: false,
    };
    let make_ctx = |bot: &BotSummary, prompt: String| BotReplyContext {
        org_id,
        space_id,
        thread_id,
        bot: bot.clone(),
        user_prompt: prompt,
        recent_history: recent_history.to_vec(),
        allowed_plugins: allowed_plugins_by_bot
            .get(&bot.id)
            .cloned()
            .unwrap_or_default(),
        reasoning_effort: reasoning_effort.clone(),
        sop_graph_json: sop_graph_json.clone(),
        acting_user_id,
        model_override: model_override.clone(),
        attachments: attachments.clone(),
        cancel_token: cancel_token.clone(),
        trust_ceiling,
    };
    match plan.routing_mode {
        GroupRoutingMode::None => Ok(empty),
        GroupRoutingMode::UnmentionedFallback => {
            let guided = format!("{SINGLE_BOT_PLEASANTRY_GUIDANCE}\n\n{user_prompt}");
            for bot in &plan.fallback_chain {
                if cancel_token.is_cancelled() {
                    return Ok(GroupTurnDispatchResult {
                        cancelled: true,
                        ..empty
                    });
                }
                let ctx = make_ctx(bot, guided.clone());
                match run_bot_reply_bounded(&*executor, ctx, reply_timeout, false, &cancel_token)
                    .await
                {
                    BotReplyOutcome::Cancelled => {
                        return Ok(GroupTurnDispatchResult {
                            cancelled: true,
                            ..empty
                        });
                    }
                    BotReplyOutcome::Replied { reply, failed } => {
                        if !failed && is_pass_reply(&reply) {
                            continue;
                        }
                        return Ok(GroupTurnDispatchResult {
                            parallel_replies: vec![(bot.clone(), reply)],
                            failed_bot_slugs: failed
                                .then(|| bot.slug.clone())
                                .into_iter()
                                .collect(),
                            ..empty
                        });
                    }
                }
            }
            let quiet = plan
                .fallback_chain
                .first()
                .cloned()
                .map(|b| vec![(b, "(pass) 本轮群内机器人均无补充。".to_string())])
                .unwrap_or_default();
            Ok(GroupTurnDispatchResult {
                parallel_replies: quiet,
                all_passed: true,
                ..empty
            })
        }
        GroupRoutingMode::ExplicitMention => {
            if cancel_token.is_cancelled() {
                return Ok(GroupTurnDispatchResult {
                    cancelled: true,
                    ..empty
                });
            }
            let prompt_for_parallel = if plan.summarizer_bot.is_some() {
                format!("{PARALLEL_ANTI_ANCHORING_GUIDANCE}\n\n{user_prompt}")
            } else {
                user_prompt.to_string()
            };
            let mut join_set: JoinSet<(usize, BotSummary, BotReplyOutcome)> = JoinSet::new();
            for (idx, bot) in plan.target_bots.iter().cloned().enumerate() {
                let exec = Arc::clone(&executor);
                let ctx = make_ctx(&bot, prompt_for_parallel.clone());
                let tok = cancel_token.clone();
                join_set.spawn(async move {
                    let outcome =
                        run_bot_reply_bounded(&*exec, ctx, reply_timeout, true, &tok).await;
                    (idx, bot, outcome)
                });
            }
            let mut ordered = Vec::with_capacity(plan.target_bots.len());
            let mut was_cancelled = false;
            loop {
                tokio::select! {
                    biased;
                    () = cancel_token.cancelled() => {
                        was_cancelled = true;
                        join_set.abort_all();
                        break;
                    }
                    next = join_set.join_next() => {
                        let Some(joined) = next else {
                            break;
                        };
                        let (idx, bot, outcome) = joined.map_err(|e| {
                            AppError::Internal(format!("concurrent bot dispatch task failed: {e}"))
                        })?;
                        match outcome {
                            BotReplyOutcome::Cancelled => {
                                was_cancelled = true;
                            }
                            BotReplyOutcome::Replied { reply, failed } => {
                                ordered.push((idx, bot, reply, failed));
                            }
                        }
                    }
                }
            }
            ordered.sort_by_key(|(idx, _, _, _)| *idx);
            let mut parallel_replies = Vec::with_capacity(ordered.len());
            let mut failed_bot_slugs = Vec::new();
            for (_, bot, reply, failed) in ordered {
                if failed {
                    failed_bot_slugs.push(bot.slug.clone());
                }
                parallel_replies.push((bot, reply));
            }
            if was_cancelled || cancel_token.is_cancelled() {
                return Ok(GroupTurnDispatchResult {
                    parallel_replies,
                    summary_reply: None,
                    failed_bot_slugs,
                    all_passed: false,
                    cancelled: true,
                });
            }
            let summary_reply = if let Some(summarizer) = plan.summarizer_bot.as_ref() {
                let sum_ctx = BotSummaryContext {
                    org_id,
                    space_id,
                    thread_id,
                    summarizer: summarizer.clone(),
                    user_prompt: user_prompt.to_string(),
                    bot_replies: parallel_replies.clone(),
                    reasoning_effort,
                };
                tokio::select! {
                    biased;
                    () = cancel_token.cancelled() => {
                        was_cancelled = true;
                        None
                    }
                    res = tokio::time::timeout(reply_timeout, executor.generate_summary(sum_ctx)) => {
                        let text = match res {
                            Ok(Ok(t)) => t,
                            Ok(Err(e)) => format!("[汇总失败] @{} 汇总失败：{e}", summarizer.slug),
                            Err(_) => format!(
                                "[汇总超时] @{} 超过 {}s 未完成汇总。",
                                summarizer.slug,
                                reply_timeout.as_secs()
                            ),
                        };
                        Some((summarizer.clone(), text))
                    }
                }
            } else {
                None
            };
            Ok(GroupTurnDispatchResult {
                parallel_replies,
                summary_reply,
                failed_bot_slugs,
                all_passed: false,
                cancelled: was_cancelled,
            })
        }
    }
}

enum BotReplyOutcome {
    Replied { reply: String, failed: bool },
    Cancelled,
}

async fn run_bot_reply_bounded(
    executor: &dyn BotReplyExecutor,
    ctx: BotReplyContext,
    timeout: Duration,
    continue_summary: bool,
    cancel_token: &CancellationToken,
) -> BotReplyOutcome {
    let slug = ctx.bot.slug.clone();
    let tail = if continue_summary {
        "并继续汇总。"
    } else {
        "。"
    };
    tokio::select! {
        biased;
        () = cancel_token.cancelled() => BotReplyOutcome::Cancelled,
        res = tokio::time::timeout(timeout, executor.generate_bot_reply(ctx)) => match res {
            Ok(Ok(reply)) => BotReplyOutcome::Replied { reply, failed: false },
            Ok(Err(err)) => BotReplyOutcome::Replied {
                reply: format!("[响应失败] @{slug} 执行失败：{err}，已跳过{tail}"),
                failed: true,
            },
            Err(_) => BotReplyOutcome::Replied {
                reply: format!(
                    "[响应超时] @{slug} 超过 {}s 未响应，已标记失败{tail}",
                    timeout.as_secs()
                ),
                failed: true,
            },
        }
    }
}
