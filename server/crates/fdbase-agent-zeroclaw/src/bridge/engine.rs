//! Core ZeroClaw multi-turn execution engine wired to FDBase's four bridge slots.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::upstream::budget::{ExecutionTreeBudget, ExecutionTreeReservation};
use crate::upstream::history::{
    SUMMARY_SYSTEM_PROMPT, TOOL_CALL_PARSE_ERROR_PREFIX, estimate_messages_tokens,
    existing_summary_body, install_summary_crumb, is_turn_boundary, leading_system_count,
    prune_orphaned_tool_messages, render_compaction_transcript, select_compaction_region,
    trim_to_recent_turns,
};
use crate::upstream::loop_detector::{LoopDetectionResult, LoopDetector};
use crate::upstream::repetition::{RepetitionGuard, ToolRoundEvidence};
use crate::upstream::sop_graph::{NodeRunState, SopGraphRunner};
use crate::upstream::thinking::{ThinkingLevel, extract_thinking_blocks, parse_thinking_directive};
use crate::upstream::tool_call_parser::{
    detect_tool_call_parse_issue, parse_tool_calls_from_text, strip_tool_result_blocks,
};

use super::config::{AgentRunConfig, CompactionConfig};
use super::dispatch::{PlanBatchOutcome, execute_tool_batch, plan_tool_batch};
use super::error::{AgentError, AgentResult};
use super::stream::{drive_model_step, merge_thinking, normalize_call_ids};
use super::traits::{
    AgentApprovalHandler, AgentEventSink, AgentMemoryProvider, AgentModelProvider,
    AgentToolRegistry, DenyAllWriteApprovalHandler, NoopMemoryProvider,
};
use super::types::{
    AgentEvent, AgentFinishReason, AgentMessage, AgentToolCall, AgentToolExecutionRecord,
    AgentToolSpec, AgentTurnOutcome, AgentUsage, ApprovalSuspension, LoopGuardSeverity,
    ModelTurnRequest,
};

/// Upper bound for a single LLM compaction summary call before falling back to
/// deterministic whole-turn trimming.
const DEFAULT_SUMMARY_TIMEOUT: Duration = Duration::from_secs(15);

/// Embedded pure-Rust ZeroClaw execution engine shared by `fdbase-server`
/// (`core.chat` & `core.bots`) and `apps/NSH/edge` (`edge-core` local Coding mode).
pub struct FdbZeroClawEngine {
    model: Arc<dyn AgentModelProvider>,
    tools: Arc<dyn AgentToolRegistry>,
    memory: Arc<dyn AgentMemoryProvider>,
    approvals: Arc<dyn AgentApprovalHandler>,
}

impl FdbZeroClawEngine {
    /// Creates a new engine wired to `model` and `tools`, with safe defaults:
    /// [`NoopMemoryProvider`] and fail-closed [`DenyAllWriteApprovalHandler`].
    #[must_use]
    pub fn new(model: Arc<dyn AgentModelProvider>, tools: Arc<dyn AgentToolRegistry>) -> Self {
        Self {
            model,
            tools,
            memory: Arc::new(NoopMemoryProvider),
            approvals: Arc::new(DenyAllWriteApprovalHandler),
        }
    }

    #[must_use]
    pub fn with_memory(mut self, memory: Arc<dyn AgentMemoryProvider>) -> Self {
        self.memory = memory;
        self
    }

    #[must_use]
    pub fn with_approvals(mut self, approvals: Arc<dyn AgentApprovalHandler>) -> Self {
        self.approvals = approvals;
        self
    }

    /// Executes one multi-step agent turn (with optional SOP graph orchestration).
    pub async fn run_turn(
        &self,
        user_input: Option<String>,
        config: AgentRunConfig,
        events: Arc<dyn AgentEventSink>,
        cancel: CancellationToken,
    ) -> AgentResult<AgentTurnOutcome> {
        if config.max_steps == 0 {
            return Err(AgentError::InvalidConfig(
                "max_steps must be at least 1".to_string(),
            ));
        }
        if cancel.is_cancelled() {
            return Ok(self
                .cancelled_outcome(
                    String::new(),
                    None,
                    Vec::new(),
                    AgentUsage::default(),
                    &events,
                )
                .await);
        }

        let turn_started = Instant::now();

        // 1. Validate optional SOP graph up front.
        let mut sop_runner = match config.sop_graph.as_ref() {
            Some(graph) => match SopGraphRunner::try_new(graph) {
                Ok(runner) => Some(runner),
                Err(diags) => {
                    let msg = diags
                        .iter()
                        .map(|d| format!("step {}: {}", d.step, d.message))
                        .collect::<Vec<_>>()
                        .join("; ");
                    return Err(AgentError::SopInvalid(msg));
                }
            },
            None => None,
        };

        // 2. Parse inline `/think:<level>` directive from user input if present.
        let (effective_thinking, cleaned_user_input) = match user_input {
            Some(raw) => match parse_thinking_directive(&raw) {
                Some((lvl, rest)) => (Some(lvl), if rest.is_empty() { None } else { Some(rest) }),
                None => (config.thinking_level, Some(raw)),
            },
            None => (config.thinking_level, None),
        };

        // 3. Assemble initial messages while strictly enforcing ADR-0006 frozen `<system>` prefix.
        let mut messages = self
            .prepare_messages(&config, cleaned_user_input, &cancel)
            .await?;

        // 4. Prune orphaned tool messages & run pre-turn compaction/trimming.
        let summary_timeout = config
            .step_timeout
            .map_or(DEFAULT_SUMMARY_TIMEOUT, |d| d.min(DEFAULT_SUMMARY_TIMEOUT));
        let _ = prune_orphaned_tool_messages(&mut messages);
        self.maybe_compact_history(
            &mut messages,
            &config.compaction,
            summary_timeout,
            &events,
            &cancel,
        )
        .await;

        // 5. Resolve RBAC-filtered tool descriptors once for this turn.
        let tool_specs = self.tools.filter_tools(
            config.allowed_plugins.as_deref(),
            config.allowed_tools.as_deref(),
        );
        let spec_by_name: HashMap<String, AgentToolSpec> = tool_specs
            .iter()
            .cloned()
            .map(|s| (s.name.clone(), s))
            .collect();
        let known_tool_names: HashSet<String> = spec_by_name.keys().cloned().collect();

        // 6. Initialize ZeroClaw guardrails & budgets.
        let tree_budget = ExecutionTreeBudget::current()
            .map(|parent| parent.child())
            .unwrap_or_else(|| ExecutionTreeBudget::root(config.max_steps));
        let mut loop_detector = LoopDetector::new(config.loop_detector.clone());
        let mut repetition_guard = RepetitionGuard::default();
        let mut usage = AgentUsage::default();
        let mut tool_trace: Vec<AgentToolExecutionRecord> = Vec::new();
        let mut last_text = String::new();
        let mut last_thinking: Option<String> = None;
        let mut steps_executed = 0usize;
        let mut parse_retries = 0usize;

        // Seed first SOP step prompt if an SOP graph was supplied.
        let mut active_sop_step: Option<(u32, String)> = None;
        let mut sop_step_counter = 0usize;
        if let Some(runner) = sop_runner.as_mut()
            && let Some(node) = runner.next_step()
        {
            sop_step_counter += 1;
            let prompt = runner.format_step_prompt(&node, sop_step_counter);
            events
                .emit(AgentEvent::SopStepChanged {
                    step: node.step,
                    title: node.title.clone(),
                    state: NodeRunState::Active,
                })
                .await;
            active_sop_step = Some((node.step, node.title));
            messages.push(AgentMessage::user(prompt));
        }

        // 7. Main multi-turn execution loop.
        loop {
            if cancel.is_cancelled() {
                return Ok(self
                    .cancelled_outcome(last_text, last_thinking, tool_trace, usage, &events)
                    .await);
            }

            if let Some(limit) = config.turn_timeout
                && turn_started.elapsed() >= limit
            {
                return Err(AgentError::TurnTimeout {
                    timeout_ms: limit.as_millis() as u64,
                });
            }

            if let Some(max_tokens) = config.max_total_tokens
                && usage.total_tokens >= max_tokens
            {
                events
                    .emit(AgentEvent::Finished {
                        finish_reason: AgentFinishReason::BudgetExhausted,
                        usage: usage.clone(),
                    })
                    .await;
                return Ok(AgentTurnOutcome::Completed {
                    text: last_text,
                    thinking: last_thinking,
                    finish_reason: AgentFinishReason::BudgetExhausted,
                    tool_trace,
                    usage,
                    messages,
                    steps_executed,
                });
            }

            let reservation = if steps_executed >= config.max_steps {
                None
            } else {
                tree_budget.reserve().ok()
            };

            let allow_tools_this_step =
                matches!(reservation, Some(ExecutionTreeReservation::Iteration))
                    && steps_executed + 1 < config.max_steps
                    || (steps_executed + 1 == config.max_steps
                        && config.max_steps == 1
                        && !tool_specs.is_empty());

            // When budget is spent, run one tools-free close-out synthesis if work happened.
            if reservation.is_none() {
                let final_text = self
                    .run_closeout_summary(
                        &mut messages,
                        "Maximum tool steps reached. Provide your best final answer summarizing what was accomplished and what remains.",
                        effective_thinking,
                        &config,
                        &mut usage,
                        &events,
                        &cancel,
                    )
                    .await
                    .unwrap_or(last_text);
                events
                    .emit(AgentEvent::Usage {
                        usage: usage.clone(),
                    })
                    .await;
                events
                    .emit(AgentEvent::Finished {
                        finish_reason: AgentFinishReason::MaxStepsReached,
                        usage: usage.clone(),
                    })
                    .await;
                return Ok(AgentTurnOutcome::Completed {
                    text: final_text,
                    thinking: last_thinking,
                    finish_reason: AgentFinishReason::MaxStepsReached,
                    tool_trace,
                    usage,
                    messages,
                    steps_executed,
                });
            }

            // Re-check compaction between tool steps so long tool outputs never blow context.
            if steps_executed > 0 {
                self.maybe_compact_history(
                    &mut messages,
                    &config.compaction,
                    summary_timeout,
                    &events,
                    &cancel,
                )
                .await;
            }

            let step_tools = if allow_tools_this_step {
                tool_specs.clone()
            } else {
                Vec::new()
            };

            steps_executed += 1;
            let step_res = drive_model_step(
                &self.model,
                ModelTurnRequest {
                    messages: messages.clone(),
                    tools: step_tools,
                    thinking_level: effective_thinking,
                    max_tokens: config.max_output_tokens,
                    temperature: config.temperature,
                    session_id: config.session_id.clone(),
                },
                config.step_timeout,
                &events,
                &cancel,
            )
            .await;

            let step_output = match step_res {
                Ok(out) => out,
                Err(AgentError::Cancelled) => {
                    return Ok(self
                        .cancelled_outcome(last_text, last_thinking, tool_trace, usage, &events)
                        .await);
                }
                Err(err) => return Err(err),
            };

            usage.accumulate(&step_output.usage);
            events
                .emit(AgentEvent::Usage {
                    usage: usage.clone(),
                })
                .await;

            // Combine native thinking + inline `<think>` extraction.
            let (visible_raw, inline_thinking) = extract_thinking_blocks(&step_output.text);
            let combined_thinking = merge_thinking(step_output.thinking, inline_thinking);

            // Resolve tool calls: prefer native structured calls, otherwise invoke ZeroClaw parser.
            let (assistant_text, resolved_calls) = if !step_output.tool_calls.is_empty() {
                (
                    strip_tool_result_blocks(&visible_raw),
                    normalize_call_ids(step_output.tool_calls),
                )
            } else if !known_tool_names.is_empty() {
                let (parsed_text, parsed_calls) = parse_tool_calls_from_text(&visible_raw);
                let calls = parsed_calls
                    .into_iter()
                    .map(|c| AgentToolCall {
                        id: c
                            .tool_call_id
                            .unwrap_or_else(|| format!("zc_call_{}", Uuid::new_v4().simple())),
                        name: c.name,
                        arguments: c.arguments,
                    })
                    .collect();
                (strip_tool_result_blocks(&parsed_text), calls)
            } else {
                (strip_tool_result_blocks(&visible_raw), Vec::new())
            };

            if !assistant_text.is_empty() {
                last_text = assistant_text.clone();
            }
            if combined_thinking.is_some() {
                last_thinking = combined_thinking.clone();
            }

            // Malformed textual tool-call self-repair retry loop.
            if resolved_calls.is_empty()
                && parse_retries < config.max_parse_retries
                && let Some(parse_hint) =
                    detect_tool_call_parse_issue(&visible_raw, &known_tool_names)
            {
                parse_retries += 1;
                messages.push(AgentMessage::assistant(visible_raw));
                messages.push(AgentMessage::user(format!(
                    "{TOOL_CALL_PARSE_ERROR_PREFIX} {parse_hint}"
                )));
                continue;
            }

            // No tool calls -> either advance SOP graph or complete the turn!
            if resolved_calls.is_empty() {
                let mut final_msg = AgentMessage::assistant(&assistant_text);
                final_msg.thinking = combined_thinking.clone();
                messages.push(final_msg);

                if let (Some(runner), Some((step_id, step_title))) =
                    (sop_runner.as_mut(), active_sop_step.take())
                {
                    runner.mark_completed(step_id, assistant_text.clone());
                    events
                        .emit(AgentEvent::SopStepChanged {
                            step: step_id,
                            title: step_title,
                            state: NodeRunState::Completed,
                        })
                        .await;
                    if let Some(next_node) = runner.next_step() {
                        sop_step_counter += 1;
                        let prompt = runner.format_step_prompt(&next_node, sop_step_counter);
                        events
                            .emit(AgentEvent::SopStepChanged {
                                step: next_node.step,
                                title: next_node.title.clone(),
                                state: NodeRunState::Active,
                            })
                            .await;
                        active_sop_step = Some((next_node.step, next_node.title));
                        messages.push(AgentMessage::user(prompt));
                        continue;
                    }
                }

                events
                    .emit(AgentEvent::Finished {
                        finish_reason: AgentFinishReason::Completed,
                        usage: usage.clone(),
                    })
                    .await;
                return Ok(AgentTurnOutcome::Completed {
                    text: assistant_text,
                    thinking: last_thinking,
                    finish_reason: AgentFinishReason::Completed,
                    tool_trace,
                    usage,
                    messages,
                    steps_executed,
                });
            }

            // Record assistant tool-call message before executing calls.
            messages.push(AgentMessage::assistant_tool_calls(
                &assistant_text,
                combined_thinking.clone(),
                resolved_calls.clone(),
            ));

            // Preflight approval & loop-detector gate.
            let planned = match plan_tool_batch(
                resolved_calls,
                &spec_by_name,
                &loop_detector,
                &self.approvals,
                &config,
                &events,
                &cancel,
            )
            .await?
            {
                PlanBatchOutcome::Ready(items) => items,
                PlanBatchOutcome::Suspend {
                    request,
                    approval_id,
                    metadata,
                } => {
                    events
                        .emit(AgentEvent::Finished {
                            finish_reason: AgentFinishReason::SuspendedForApproval,
                            usage: usage.clone(),
                        })
                        .await;
                    return Ok(AgentTurnOutcome::SuspendedForApproval(Box::new(
                        ApprovalSuspension {
                            request,
                            approval_id,
                            approval_metadata: metadata,
                            partial_text: last_text,
                            partial_thinking: last_thinking,
                            tool_trace,
                            usage,
                            messages,
                        },
                    )));
                }
            };

            let Some(step_records) = execute_tool_batch(
                planned,
                &self.tools,
                &events,
                config.parallel_tool_calls,
                config.max_parallel_tools,
                &cancel,
            )
            .await
            else {
                return Ok(self
                    .cancelled_outcome(last_text, last_thinking, tool_trace, usage, &events)
                    .await);
            };

            // Append tool results & run post-round LoopDetector + RepetitionGuard.
            let mut break_reason: Option<String> = None;
            let mut loop_advisories: Vec<String> = Vec::new();

            for rec in &step_records {
                messages.push(AgentMessage::tool_result(
                    &rec.call_id,
                    &rec.tool_name,
                    &rec.output,
                ));

                match loop_detector.record(&rec.tool_name, &rec.arguments, &rec.output) {
                    LoopDetectionResult::Ok => {}
                    LoopDetectionResult::Warning(msg) => {
                        events
                            .emit(AgentEvent::LoopGuardNotice {
                                severity: LoopGuardSeverity::Warning,
                                message: msg.clone(),
                            })
                            .await;
                        loop_advisories.push(msg);
                    }
                    LoopDetectionResult::Block(msg) => {
                        events
                            .emit(AgentEvent::LoopGuardNotice {
                                severity: LoopGuardSeverity::Blocked,
                                message: msg.clone(),
                            })
                            .await;
                        loop_advisories.push(msg);
                    }
                    LoopDetectionResult::Break(msg) => {
                        events
                            .emit(AgentEvent::LoopGuardNotice {
                                severity: LoopGuardSeverity::CircuitBreaker,
                                message: msg.clone(),
                            })
                            .await;
                        break_reason = Some(msg);
                    }
                }
            }

            let evidence: Vec<ToolRoundEvidence<'_>> = step_records
                .iter()
                .map(|r| ToolRoundEvidence {
                    tool_name: r.tool_name.as_str(),
                    arguments: &r.arguments,
                    output: r.output.as_str(),
                    success: r.success,
                })
                .collect();
            let rep_disp = repetition_guard.observe_round(
                &evidence,
                &HashSet::new(),
                config.repetition_threshold,
            );
            if rep_disp.close {
                let msg = rep_disp
                    .advice
                    .unwrap_or("Repetition safety-net stopped repeated failing tool calls")
                    .to_string();
                events
                    .emit(AgentEvent::LoopGuardNotice {
                        severity: LoopGuardSeverity::CircuitBreaker,
                        message: msg.clone(),
                    })
                    .await;
                break_reason = Some(msg);
            } else if let Some(adv) = repetition_guard.undelivered_advice() {
                events
                    .emit(AgentEvent::LoopGuardNotice {
                        severity: LoopGuardSeverity::Warning,
                        message: adv.clone(),
                    })
                    .await;
                loop_advisories.push(adv);
                repetition_guard.mark_advice_delivered();
            }

            tool_trace.extend(step_records);

            if let Some(reason) = break_reason {
                let closeout_prompt = format!(
                    "Repeated tool calls were stopped by the loop detector ({reason}). \
                     Please provide your best answer based on the work completed so far."
                );
                let final_text = self
                    .run_closeout_summary(
                        &mut messages,
                        &closeout_prompt,
                        effective_thinking,
                        &config,
                        &mut usage,
                        &events,
                        &cancel,
                    )
                    .await
                    .unwrap_or(last_text);
                events
                    .emit(AgentEvent::Usage {
                        usage: usage.clone(),
                    })
                    .await;
                events
                    .emit(AgentEvent::Finished {
                        finish_reason: AgentFinishReason::LoopBroken,
                        usage: usage.clone(),
                    })
                    .await;
                return Ok(AgentTurnOutcome::Completed {
                    text: final_text,
                    thinking: last_thinking,
                    finish_reason: AgentFinishReason::LoopBroken,
                    tool_trace,
                    usage,
                    messages,
                    steps_executed,
                });
            }

            if !loop_advisories.is_empty() {
                messages.push(AgentMessage::user(format!(
                    "[Loop guard notice]\n{}",
                    loop_advisories.join("\n")
                )));
            }
        }
    }

    async fn prepare_messages(
        &self,
        config: &AgentRunConfig,
        user_input: Option<String>,
        cancel: &CancellationToken,
    ) -> AgentResult<Vec<AgentMessage>> {
        let mut messages = config.initial_messages.clone();
        let has_leading_system = leading_system_count(&messages) > 0;

        // ADR-0006: NEVER mutate an existing frozen leading `<system>` prefix!
        if !has_leading_system {
            let mut sys_parts: Vec<String> = Vec::new();
            if let Some(sys) = config
                .system_prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                sys_parts.push(sys.to_string());
            }
            if let Some(skills) = config
                .skills_prompt
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                sys_parts.push(skills.to_string());
            }
            if let Some(sid) = config.session_id.as_deref()
                && !cancel.is_cancelled()
                && let Some(opening) = self.memory.opening_memory(sid).await?
                && !opening.content.trim().is_empty()
            {
                sys_parts.push(format!(
                    "<memory rev=\"{}\">\n{}\n</memory>",
                    opening.revision,
                    opening.content.trim()
                ));
            }
            if !sys_parts.is_empty() {
                messages.insert(0, AgentMessage::system(sys_parts.join("\n\n")));
            }
        }

        // ADR-0006: Inject per-turn `<warm_patch>` strictly OUTSIDE `<system>`.
        let mut warm_patches: Vec<String> = Vec::new();
        if let Some(explicit_patch) = config
            .warm_patch
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            warm_patches.push(explicit_patch.to_string());
        }
        if let Some(sid) = config.session_id.as_deref()
            && !cancel.is_cancelled()
            && let Some(patch) = self
                .memory
                .warm_patch(sid, config.opening_memory_revision)
                .await?
            && !patch.content.trim().is_empty()
        {
            warm_patches.push(format!(
                "<warm_patch kind=\"memory\" rev=\"{}\">\n{}\n</warm_patch>",
                patch.revision,
                patch.content.trim()
            ));
        }

        if !warm_patches.is_empty() {
            messages.push(AgentMessage::user(warm_patches.join("\n")));
        }

        if let Some(input) = user_input
            && !input.trim().is_empty()
        {
            messages.push(AgentMessage::user(input));
        }

        Ok(messages)
    }

    async fn maybe_compact_history(
        &self,
        messages: &mut Vec<AgentMessage>,
        compaction: &CompactionConfig,
        summary_timeout: Duration,
        events: &Arc<dyn AgentEventSink>,
        cancel: &CancellationToken,
    ) {
        let Some(trigger) = compaction.trigger_tokens() else {
            return;
        };
        let tokens_before = estimate_messages_tokens(messages);
        if tokens_before <= trigger {
            return;
        }

        let mut summarized = false;
        let mut dropped_messages = 0usize;
        let mut dropped_turns = 0usize;

        if compaction.enable_llm_summary
            && !cancel.is_cancelled()
            && let Some((body_start, region_end)) =
                select_compaction_region(messages, compaction.keep_recent_turns)
        {
            let region_turns = messages[body_start..region_end]
                .iter()
                .filter(|m| is_turn_boundary(m))
                .count();
            let prev_summary = existing_summary_body(messages).map(ToString::to_string);
            let transcript = render_compaction_transcript(
                &messages[body_start..region_end],
                compaction.tool_result_max_chars,
                prev_summary.as_deref(),
            );
            let summary_cancel = cancel.child_token();
            match tokio::time::timeout(
                summary_timeout,
                self.model.summarize(
                    SUMMARY_SYSTEM_PROMPT.to_string(),
                    transcript,
                    summary_cancel.clone(),
                ),
            )
            .await
            {
                Ok(Ok(summary)) if !summary.trim().is_empty() => {
                    dropped_messages = install_summary_crumb(messages, region_end, &summary);
                    dropped_turns = region_turns;
                    summarized = true;
                }
                Ok(Ok(_)) => {
                    tracing::warn!(
                        tokens_before,
                        trigger,
                        "zeroclaw compaction summarize returned empty text; falling back to deterministic trimming"
                    );
                }
                Ok(Err(err)) => {
                    tracing::warn!(
                        error = %err,
                        tokens_before,
                        trigger,
                        "zeroclaw compaction summarize failed; falling back to deterministic trimming"
                    );
                }
                Err(_) => {
                    summary_cancel.cancel();
                    tracing::warn!(
                        timeout_ms = summary_timeout.as_millis() as u64,
                        tokens_before,
                        trigger,
                        "zeroclaw compaction summarize timed out; falling back to deterministic trimming"
                    );
                }
            }
        }

        // When LLM summary succeeded, enforce `max_context_tokens`; when summary failed,
        // timed out, or was disabled, deterministically trim down to `trigger` so the
        // fallback reliably compacts history while preserving `<system>` and active tool pairs.
        let trim_budget = if summarized {
            compaction.max_context_tokens
        } else {
            trigger
        };
        let trim = trim_to_recent_turns(
            std::mem::take(messages),
            trim_budget,
            compaction.keep_recent_turns,
        );
        *messages = trim.messages;
        dropped_messages = dropped_messages.saturating_add(trim.dropped_messages);
        dropped_turns = dropped_turns.saturating_add(trim.dropped_turns);
        let tokens_after = estimate_messages_tokens(messages);

        if summarized || trim.trimmed {
            events
                .emit(AgentEvent::CompactionNotice {
                    dropped_messages,
                    dropped_turns,
                    tokens_before,
                    tokens_after,
                    summarized,
                })
                .await;
        }
    }

    #[allow(clippy::too_many_arguments)] // reason: internal close-out helper passes turn state references
    async fn run_closeout_summary(
        &self,
        messages: &mut Vec<AgentMessage>,
        prompt: &str,
        thinking_level: Option<ThinkingLevel>,
        config: &AgentRunConfig,
        usage: &mut AgentUsage,
        events: &Arc<dyn AgentEventSink>,
        cancel: &CancellationToken,
    ) -> AgentResult<String> {
        if cancel.is_cancelled() {
            return Err(AgentError::Cancelled);
        }
        messages.push(AgentMessage::user(prompt));
        let resp = drive_model_step(
            &self.model,
            ModelTurnRequest {
                messages: messages.clone(),
                tools: Vec::new(),
                thinking_level,
                max_tokens: config.max_output_tokens,
                temperature: config.temperature,
                session_id: config.session_id.clone(),
            },
            config.step_timeout,
            events,
            cancel,
        )
        .await?;
        usage.accumulate(&resp.usage);
        let (clean, _) = extract_thinking_blocks(&resp.text);
        let text = strip_tool_result_blocks(&clean);
        messages.push(AgentMessage::assistant(&text));
        Ok(text)
    }

    async fn cancelled_outcome(
        &self,
        partial_text: String,
        partial_thinking: Option<String>,
        tool_trace: Vec<AgentToolExecutionRecord>,
        usage: AgentUsage,
        events: &Arc<dyn AgentEventSink>,
    ) -> AgentTurnOutcome {
        events
            .emit(AgentEvent::Finished {
                finish_reason: AgentFinishReason::Cancelled,
                usage: usage.clone(),
            })
            .await;
        AgentTurnOutcome::Cancelled {
            partial_text,
            partial_thinking,
            tool_trace,
            usage,
        }
    }
}
