//! Concurrent group-chat bot turn dispatch (`ExplicitMention` parallel fanout + fusion summary
//! and `UnmentionedFallback` `(pass)` cascade) for `fdbase-mod-bots`.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use fdbase_proto::dto::bots::{BotPluginBindingDto, BotSummary, BotThreadMessageDto};
use fdbase_proto::{AppError, OrgId, SpaceId};
use serde_json::Value;
use tokio::task::JoinSet;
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
    reply_timeout: Duration,
) -> Result<GroupTurnDispatchResult, AppError> {
    let empty = GroupTurnDispatchResult {
        parallel_replies: Vec::new(),
        summary_reply: None,
        failed_bot_slugs: Vec::new(),
        all_passed: false,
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
    };
    match plan.routing_mode {
        GroupRoutingMode::None => Ok(empty),
        GroupRoutingMode::UnmentionedFallback => {
            let guided = format!("{SINGLE_BOT_PLEASANTRY_GUIDANCE}\n\n{user_prompt}");
            for bot in &plan.fallback_chain {
                let ctx = make_ctx(bot, guided.clone());
                let (reply, failed) =
                    run_bot_reply_bounded(&*executor, ctx, reply_timeout, false).await;
                if !failed && is_pass_reply(&reply) {
                    continue;
                }
                return Ok(GroupTurnDispatchResult {
                    parallel_replies: vec![(bot.clone(), reply)],
                    failed_bot_slugs: failed.then(|| bot.slug.clone()).into_iter().collect(),
                    ..empty
                });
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
            let prompt_for_parallel = if plan.summarizer_bot.is_some() {
                format!("{PARALLEL_ANTI_ANCHORING_GUIDANCE}\n\n{user_prompt}")
            } else {
                user_prompt.to_string()
            };
            let mut join_set: JoinSet<(usize, BotSummary, String, bool)> = JoinSet::new();
            for (idx, bot) in plan.target_bots.iter().cloned().enumerate() {
                let exec = Arc::clone(&executor);
                let ctx = make_ctx(&bot, prompt_for_parallel.clone());
                join_set.spawn(async move {
                    let (reply, failed) =
                        run_bot_reply_bounded(&*exec, ctx, reply_timeout, true).await;
                    (idx, bot, reply, failed)
                });
            }
            let mut ordered = Vec::with_capacity(plan.target_bots.len());
            while let Some(joined) = join_set.join_next().await {
                ordered.push(joined.map_err(|e| {
                    AppError::Internal(format!("concurrent bot dispatch task failed: {e}"))
                })?);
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
                let text =
                    match tokio::time::timeout(reply_timeout, executor.generate_summary(sum_ctx))
                        .await
                    {
                        Ok(Ok(t)) => t,
                        Ok(Err(e)) => format!("[汇总失败] @{} 汇总失败：{e}", summarizer.slug),
                        Err(_) => format!(
                            "[汇总超时] @{} 超过 {}s 未完成汇总。",
                            summarizer.slug,
                            reply_timeout.as_secs()
                        ),
                    };
                Some((summarizer.clone(), text))
            } else {
                None
            };
            Ok(GroupTurnDispatchResult {
                parallel_replies,
                summary_reply,
                failed_bot_slugs,
                all_passed: false,
            })
        }
    }
}

async fn run_bot_reply_bounded(
    executor: &dyn BotReplyExecutor,
    ctx: BotReplyContext,
    timeout: Duration,
    continue_summary: bool,
) -> (String, bool) {
    let slug = ctx.bot.slug.clone();
    let tail = if continue_summary {
        "并继续汇总。"
    } else {
        "。"
    };
    match tokio::time::timeout(timeout, executor.generate_bot_reply(ctx)).await {
        Ok(Ok(reply)) => (reply, false),
        Ok(Err(err)) => (
            format!("[响应失败] @{slug} 执行失败：{err}，已跳过{tail}"),
            true,
        ),
        Err(_) => (
            format!(
                "[响应超时] @{slug} 超过 {}s 未响应，已标记失败{tail}",
                timeout.as_secs()
            ),
            true,
        ),
    }
}
