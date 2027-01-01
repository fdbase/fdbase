//! Pure domain logic for `fdbase-mod-bots`:
//! - Strict bot slug validation (`^[a-z0-9][a-z0-9_-]{0,47}$`),
//! - `@slug` multi-mention & `@all` concurrent fanout + deterministic final summarizer planning,
//! - Phase 3 Bot x Plugin RBAC matrix evaluation (`owner > admin > member`, HITL enforcement),
//! - Built-in `team` task state machine transition validation.

use std::collections::{HashMap, HashSet};

use fdbase_proto::dto::bots::{
    BotPluginAccessDecision, BotPluginBindingDto, BotSummary, LocalHarnessBinding,
};
use fdbase_proto::{AppError, Role};
use uuid::Uuid;

pub use crate::trigger_domain::{
    ALLOWED_TRIGGER_EVENT_TYPES, ALLOWED_TRIGGER_KINDS, ALLOWED_TRIGGER_SOURCES,
    MAX_TRIGGER_CONTEXT_CHARS, MAX_TRIGGER_PROMPT_CHARS, TRIGGER_STATUS_FAILED,
    TRIGGER_STATUS_IDLE, TRIGGER_STATUS_RUNNING, TRIGGER_STATUS_SUCCEEDED, compute_next_cron_run,
    render_trigger_prompt, validate_cron_expr, validate_event_type, validate_trigger_kind,
    validate_trigger_source,
};

pub const MAX_SLUG_LEN: usize = 48;
pub const MAX_NAME_CHARS: usize = 120;
pub const MAX_TITLE_CHARS: usize = 200;
pub const MAX_DESCRIPTION_CHARS: usize = 2000;
pub const MAX_SYSTEM_PROMPT_CHARS: usize = 16_000;
pub const MAX_MESSAGE_CHARS: usize = 32_000;
pub const MAX_RESULT_CHARS: usize = 32_000;
pub const MAX_BINDINGS_PER_BOT: usize = 64;
pub const MAX_CAPABILITIES_PER_BINDING: usize = 64;

/// Reserved `bot_plugin_bindings.plugin_id` key used to persist a bot's [`LocalHarnessBinding`]
/// in the existing `allowed_capabilities` JSONB column without requiring a SQL migration.
pub const LOCAL_HARNESS_BINDING_PLUGIN_ID: &str = "__local_harness_binding__";

/// Maximum byte length of a compute node slug/identifier.
pub const MAX_COMPUTE_NODE_ID_LEN: usize = 64;

/// Maximum byte length of a preferred local workspace directory.
pub const MAX_WORKSPACE_DIR_BYTES: usize = 1024;

/// Allowed worktree isolation strategies for local compute-node harness bindings.
pub const ALLOWED_WORKTREE_MODES: &[&str] = &["side_by_side", "always", "off"];

/// Upper bound for `LocalHarnessBinding::max_concurrent_tasks` (`1..=16`).
pub const MAX_LOCAL_CONCURRENT_TASKS: u8 = 16;

/// Default built-in harness engine for named bots (ADR-0007).
pub const DEFAULT_HARNESS_ENGINE: &str = "zeroclaw";

/// Allowed harness engines for named bots.
pub const ALLOWED_HARNESS_ENGINES: &[&str] =
    &["zeroclaw", "react", "claude", "codex", "pi", "acp", "pty"];

/// Allowed plugin drivers for Phase 3 Bot x Plugin RBAC bindings.
pub const ALLOWED_PLUGIN_DRIVERS: &[&str] =
    &["core", "builtin", "wire", "sidecar", "wasm", "mcp", "skill"];

/// Canonical team task statuses.
pub const TEAM_TASK_STATUS_PENDING: &str = "pending";
pub const TEAM_TASK_STATUS_IN_PROGRESS: &str = "in_progress";
pub const TEAM_TASK_STATUS_COMPLETED: &str = "completed";
pub const TEAM_TASK_STATUS_FAILED: &str = "failed";
pub const TEAM_TASK_STATUS_CANCELLED: &str = "cancelled";

/// Validates and normalizes a bot slug against `^[a-z0-9][a-z0-9_-]{0,47}$`.
pub fn validate_bot_slug(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SLUG_LEN {
        return Err(AppError::BadRequest(format!(
            "bot slug must be 1..={MAX_SLUG_LEN} characters matching ^[a-z0-9][a-z0-9_-]{{0,47}}$"
        )));
    }
    if trimmed == "all" {
        return Err(AppError::BadRequest(
            "bot slug 'all' is reserved for @all broadcast mentions".into(),
        ));
    }
    let bytes = trimmed.as_bytes();
    let first = bytes[0];
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return Err(AppError::BadRequest(format!(
            "bot slug '{trimmed}' must start with a lowercase ASCII letter or digit"
        )));
    }
    if !bytes
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
    {
        return Err(AppError::BadRequest(format!(
            "bot slug '{trimmed}' must match ^[a-z0-9][a-z0-9_-]{{0,47}}$"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates a non-empty bounded text field.
pub fn validate_non_empty_text(
    raw: &str,
    field: &str,
    max_chars: usize,
) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(format!("{field} cannot be empty")));
    }
    if trimmed.chars().count() > max_chars {
        return Err(AppError::BadRequest(format!(
            "{field} exceeds maximum length of {max_chars} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates an optional bounded text field.
pub fn validate_optional_text(
    raw: Option<String>,
    field: &str,
    max_chars: usize,
) -> Result<Option<String>, AppError> {
    let Some(val) = raw else {
        return Ok(None);
    };
    let trimmed = val.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > max_chars {
        return Err(AppError::BadRequest(format!(
            "{field} exceeds maximum length of {max_chars} characters"
        )));
    }
    Ok(Some(trimmed.to_string()))
}

/// Validates and normalizes a harness engine identifier.
///
/// - Omitted / blank values default to `"zeroclaw"` (ADR-0007).
/// - Legacy `"builtin"` alias normalizes smoothly to `"zeroclaw"`.
/// - `"react"` remains valid as the lightweight fallback engine.
pub fn validate_harness_engine(raw: Option<String>) -> Result<String, AppError> {
    let raw_norm = raw
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_HARNESS_ENGINE)
        .to_ascii_lowercase();
    let engine = match raw_norm.as_str() {
        "builtin" => DEFAULT_HARNESS_ENGINE.to_string(),
        _ => raw_norm,
    };
    if !ALLOWED_HARNESS_ENGINES.contains(&engine.as_str()) {
        return Err(AppError::BadRequest(format!(
            "unsupported harness_engine '{engine}'; allowed: {}",
            ALLOWED_HARNESS_ENGINES.join(", ")
        )));
    }
    Ok(engine)
}

/// Validates and normalizes a plugin driver identifier for Bot x Plugin bindings.
pub fn validate_plugin_driver(raw: &str) -> Result<String, AppError> {
    let driver = raw.trim().to_ascii_lowercase();
    if !ALLOWED_PLUGIN_DRIVERS.contains(&driver.as_str()) {
        return Err(AppError::BadRequest(format!(
            "unsupported plugin_driver '{driver}'; allowed: {}",
            ALLOWED_PLUGIN_DRIVERS.join(", ")
        )));
    }
    Ok(driver)
}

/// Validates and normalizes a required role string (`owner`, `admin`, `member`).
pub fn validate_required_role(raw: Option<String>) -> Result<String, AppError> {
    let role_str = raw
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("member")
        .to_ascii_lowercase();
    let parsed: Role = role_str.parse()?;
    Ok(parsed.as_str().to_string())
}

/// Sanitizes and deduplicates capability identifiers.
pub fn sanitize_capabilities(raw: &[String]) -> Result<Vec<String>, AppError> {
    if raw.len() > MAX_CAPABILITIES_PER_BINDING {
        return Err(AppError::BadRequest(format!(
            "allowed_capabilities cannot exceed {MAX_CAPABILITIES_PER_BINDING} entries"
        )));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(raw.len());
    for item in raw {
        let cap = item.trim().to_ascii_lowercase();
        if cap.is_empty() || cap.len() > 128 {
            return Err(AppError::BadRequest(
                "each capability must be 1..=128 non-empty characters".into(),
            ));
        }
        if seen.insert(cap.clone()) {
            out.push(cap);
        }
    }
    Ok(out)
}

/// Default per-bot timeout (in seconds) for concurrent group fanout.
pub const DEFAULT_BOT_REPLY_TIMEOUT_SECS: u64 = 90;

/// Anti-anchoring 4-point guidance injected into blind-write parallel bots in 2+ bot turns.
pub const PARALLEL_ANTI_ANCHORING_GUIDANCE: &str = "[Group parallel turn rules]\n1. Lead with unique facts or observations specific to your role.\n2. Include at least one concrete counter-argument or risk against your own position.\n3. If required information is missing, state who or what to ask instead of guessing.\n4. This is an opinion/discussion turn, not an execution turn — do not modify files or perform mutations.";

/// Pleasantry termination rule injected into unmentioned single-bot turns so "thanks / ok"
/// never cascades `(pass)` across the whole group.
pub const SINGLE_BOT_PLEASANTRY_GUIDANCE: &str = "[Group routing rule]\nIf the user message is a brief pleasantry, acknowledgement, or sign-off (e.g. \"谢谢\", \"thanks\", \"好的\", \"ok\"), reply briefly to close the exchange and NEVER output `(pass)`. Only output `(pass)` when the request is genuinely outside your scope and another bot should answer.";

/// Final summarizer fusion guidance for 2+ bot group turns.
pub const SUMMARIZER_FUSION_GUIDANCE: &str = "Fuse your own independent perspective with the parallel bots' responses into a single concise reply (do not duplicate yourself). Lead with a direct conclusion plus at most one line of unresolved/open items, avoid unnecessary follow-up questions, and if any parallel bot timed out or failed, note it briefly without fabricating their input.";

/// How a thread message was routed across candidate bots.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GroupRoutingMode {
    /// Explicit `@slug` or `@all` mentions targeted one or more bots.
    ExplicitMention,
    /// No `@` mention was present; routed by priority (pending approval > last speaker > first bot)
    /// with `(pass)` cascade fallback.
    UnmentionedFallback,
    /// No active bots were available to handle the message.
    None,
}

/// Validates and normalizes a [`LocalHarnessBinding`] configuration.
///
/// - `compute_node_id` (when provided) must be `1..=64` ASCII `[a-z0-9][a-z0-9-_]*`.
/// - `workspace_dir` (when provided) must be `<= 1024` bytes, contain no control characters,
///   and contain no `..` path traversal segments.
pub fn validate_local_harness_binding(
    binding: &LocalHarnessBinding,
) -> Result<LocalHarnessBinding, AppError> {
    let compute_node_id = match binding.compute_node_id.as_deref() {
        None => None,
        Some(raw) => {
            let normalized = raw.trim().to_ascii_lowercase();
            if normalized.is_empty() {
                None
            } else {
                let bytes = normalized.as_bytes();
                if bytes.len() > MAX_COMPUTE_NODE_ID_LEN
                    || !bytes
                        .first()
                        .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                    || !bytes.iter().all(|b| {
                        b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-' || *b == b'_'
                    })
                {
                    return Err(AppError::BadRequest(format!(
                        "invalid compute_node_id '{normalized}'; must match ^[a-z0-9][a-z0-9-_]{{0,{}}}$",
                        MAX_COMPUTE_NODE_ID_LEN - 1
                    )));
                }
                Some(normalized)
            }
        }
    };

    let workspace_dir = match binding.workspace_dir.as_deref() {
        None => None,
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                if trimmed.len() > MAX_WORKSPACE_DIR_BYTES {
                    return Err(AppError::BadRequest(format!(
                        "workspace_dir exceeds maximum length of {MAX_WORKSPACE_DIR_BYTES} bytes"
                    )));
                }
                if trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
                    return Err(AppError::BadRequest(
                        "workspace_dir contains disallowed control characters".into(),
                    ));
                }
                if trimmed
                    .split(['/', '\\'])
                    .filter(|seg| !seg.is_empty())
                    .any(|seg| seg == "..")
                {
                    return Err(AppError::BadRequest(
                        "workspace_dir must not contain '..' path traversal segments".into(),
                    ));
                }
                Some(trimmed.to_string())
            }
        }
    };

    let worktree_mode = match binding.worktree_mode.as_deref() {
        None => None,
        Some(raw) => {
            let normalized = raw.trim().to_ascii_lowercase();
            if normalized.is_empty() {
                None
            } else if ALLOWED_WORKTREE_MODES.contains(&normalized.as_str()) {
                Some(normalized)
            } else {
                return Err(AppError::BadRequest(format!(
                    "invalid worktree_mode '{normalized}'; allowed: {}",
                    ALLOWED_WORKTREE_MODES.join(", ")
                )));
            }
        }
    };

    let max_concurrent_tasks = match binding.max_concurrent_tasks {
        None => None,
        Some(n) if (1..=MAX_LOCAL_CONCURRENT_TASKS).contains(&n) => Some(n),
        Some(n) => {
            return Err(AppError::BadRequest(format!(
                "max_concurrent_tasks '{n}' must be between 1 and {MAX_LOCAL_CONCURRENT_TASKS}"
            )));
        }
    };

    Ok(LocalHarnessBinding {
        harness: binding.harness,
        compute_node_id,
        workspace_dir,
        fallback_to_cloud: binding.fallback_to_cloud,
        worktree_mode,
        max_concurrent_tasks,
    })
}

/// Deserializes a persisted JSONB value into [`LocalHarnessBinding`], returning `None` for
/// missing/null/legacy-array rows so old database rows remain 100% backward compatible.
#[must_use]
pub fn parse_local_harness_binding_json(
    raw: Option<serde_json::Value>,
) -> Option<LocalHarnessBinding> {
    let value = raw?;
    if !value.is_object() {
        return None;
    }
    serde_json::from_value::<LocalHarnessBinding>(value).ok()
}

/// Validates and serializes a [`LocalHarnessBinding`] into JSONB for safe persistence.
pub fn encode_local_harness_binding_json(
    binding: &LocalHarnessBinding,
) -> Result<serde_json::Value, AppError> {
    let validated = validate_local_harness_binding(binding)?;
    serde_json::to_value(&validated)
        .map_err(|err| AppError::Internal(format!("serialize local_harness_binding: {err}")))
}

/// Resolved `@mention` / `@all` / unmentioned routing plan for a thread message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MentionPlan {
    /// Deduplicated normalized mention tokens extracted from the message (`"all"` or bot slugs).
    pub mentioned_slugs: Vec<String>,
    /// Enabled bots targeted for blind parallel reply generation (`N-1` when `summarizer_bot` is
    /// `Some`, `1` for single-bot turns).
    pub target_bots: Vec<BotSummary>,
    /// Ordered `(pass)` cascade chain for unmentioned turns (starts with the top-priority bot).
    pub fallback_chain: Vec<BotSummary>,
    /// Whether `@all` was present in the message.
    pub broadcast_all: bool,
    /// Deterministic final fusion summarizer bot selected when 2+ bots participate.
    /// Excluded from `target_bots` so it speaks once (fusing its own view + parallel replies).
    pub summarizer_bot: Option<BotSummary>,
    /// Routing mode chosen for this turn.
    pub routing_mode: GroupRoutingMode,
}

/// Extracts `@slug` and `@all` mentions from `content`, resolves them against `enabled_bots`,
/// and deterministically splits 2+ participating bots into `target_bots` (first `N-1` blind
/// parallel bots) + `summarizer_bot` (last explicitly `@`-mentioned bot, or `@all @B` -> `B`,
/// falling back to `preferred_summarizer_id` or canonical last slug).
#[must_use]
pub fn extract_mentions(
    content: &str,
    enabled_bots: &[BotSummary],
    preferred_summarizer_id: Option<Uuid>,
) -> MentionPlan {
    plan_group_routing(content, enabled_bots, preferred_summarizer_id, None, None)
}

/// Plans group-chat bot routing for a user message:
/// - With explicit `@slug` / `@all`: splits `2+` bots into `N-1` blind `target_bots` + 1 final
///   `summarizer_bot` (defaulting to the user's last explicit `@slug`; `@all @B` picks `B`).
/// - Without `@`: selects 1 bot by priority (`pending_approval_bot_id` > `last_speaker_bot_id` >
///   first active bot) and populates `fallback_chain` for `(pass)` cascade.
#[must_use]
pub fn plan_group_routing(
    content: &str,
    enabled_bots: &[BotSummary],
    preferred_summarizer_id: Option<Uuid>,
    pending_approval_bot_id: Option<Uuid>,
    last_speaker_bot_id: Option<Uuid>,
) -> MentionPlan {
    let active_bots: Vec<BotSummary> = enabled_bots.iter().filter(|b| b.enabled).cloned().collect();
    if active_bots.is_empty() {
        return MentionPlan {
            mentioned_slugs: Vec::new(),
            target_bots: Vec::new(),
            fallback_chain: Vec::new(),
            broadcast_all: false,
            summarizer_bot: None,
            routing_mode: GroupRoutingMode::None,
        };
    }

    let by_slug: HashMap<String, BotSummary> = active_bots
        .iter()
        .map(|b| (b.slug.to_ascii_lowercase(), b.clone()))
        .collect();

    let raw_tokens = scan_at_tokens(content);
    let mut mentioned_slugs: Vec<String> = Vec::new();
    let mut seen_slugs: HashSet<String> = HashSet::new();
    let mut participants: Vec<BotSummary> = Vec::new();
    let mut seen_bot_ids: HashSet<Uuid> = HashSet::new();
    let mut last_explicit_bot: Option<BotSummary> = None;
    let mut broadcast_all = false;

    for token in raw_tokens {
        if token == "all" {
            broadcast_all = true;
            if seen_slugs.insert("all".to_string()) {
                mentioned_slugs.push("all".to_string());
            }
            continue;
        }
        if let Some(bot) = by_slug.get(&token) {
            if seen_slugs.insert(bot.slug.clone()) {
                mentioned_slugs.push(bot.slug.clone());
            }
            last_explicit_bot = Some(bot.clone());
            if seen_bot_ids.insert(bot.id) {
                participants.push(bot.clone());
            }
        }
    }

    if broadcast_all {
        let mut sorted_active = active_bots.clone();
        sorted_active.sort_by(|a, b| a.slug.cmp(&b.slug).then_with(|| a.id.cmp(&b.id)));
        for bot in sorted_active {
            if seen_bot_ids.insert(bot.id) {
                participants.push(bot);
            }
        }
    }

    if !participants.is_empty() {
        let summarizer_bot = select_final_summarizer(
            &participants,
            last_explicit_bot.as_ref(),
            preferred_summarizer_id,
        );
        let parallel_bots = if let Some(ref sum_bot) = summarizer_bot {
            participants
                .into_iter()
                .filter(|b| b.id != sum_bot.id)
                .collect()
        } else {
            participants
        };
        return MentionPlan {
            mentioned_slugs,
            target_bots: parallel_bots,
            fallback_chain: Vec::new(),
            broadcast_all,
            summarizer_bot,
            routing_mode: GroupRoutingMode::ExplicitMention,
        };
    }

    let fallback_chain = build_unmentioned_fallback_chain(
        &active_bots,
        pending_approval_bot_id,
        last_speaker_bot_id,
    );
    let first_target = fallback_chain.first().cloned().into_iter().collect();

    MentionPlan {
        mentioned_slugs: Vec::new(),
        target_bots: first_target,
        fallback_chain,
        broadcast_all: false,
        summarizer_bot: None,
        routing_mode: GroupRoutingMode::UnmentionedFallback,
    }
}

fn select_final_summarizer(
    participants: &[BotSummary],
    last_explicit_bot: Option<&BotSummary>,
    preferred_summarizer_id: Option<Uuid>,
) -> Option<BotSummary> {
    if participants.len() < 2 {
        return None;
    }
    if let Some(explicit) = last_explicit_bot
        && participants.iter().any(|b| b.id == explicit.id)
    {
        return Some(explicit.clone());
    }
    if let Some(pref_id) = preferred_summarizer_id
        && let Some(bot) = participants.iter().find(|b| b.id == pref_id)
    {
        return Some(bot.clone());
    }
    let mut ordered: Vec<&BotSummary> = participants.iter().collect();
    ordered.sort_by(|a, b| a.slug.cmp(&b.slug).then_with(|| a.id.cmp(&b.id)));
    ordered.last().map(|b| (*b).clone())
}

fn build_unmentioned_fallback_chain(
    active_bots: &[BotSummary],
    pending_approval_bot_id: Option<Uuid>,
    last_speaker_bot_id: Option<Uuid>,
) -> Vec<BotSummary> {
    let mut chain = Vec::with_capacity(active_bots.len());
    let mut seen = HashSet::with_capacity(active_bots.len());
    for priority_id in [pending_approval_bot_id, last_speaker_bot_id]
        .into_iter()
        .flatten()
    {
        if let Some(bot) = active_bots.iter().find(|b| b.id == priority_id)
            && seen.insert(bot.id)
        {
            chain.push(bot.clone());
        }
    }
    for bot in active_bots {
        if seen.insert(bot.id) {
            chain.push(bot.clone());
        }
    }
    chain
}

/// Returns `true` when a bot reply signals `(pass)` (empty, standalone `(pass)`, or trailing
/// `(pass)` not part of a Markdown checklist line such as `- lint (pass)`).
#[must_use]
pub fn is_pass_reply(reply: &str) -> bool {
    let trimmed = reply.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("(pass)") {
        return true;
    }
    let Some(last_line) = trimmed.lines().rev().find(|l| !l.trim().is_empty()) else {
        return true;
    };
    let line = last_line.trim();
    if line.eq_ignore_ascii_case("(pass)") {
        return true;
    }
    if line.len() >= 6 && line[line.len() - 6..].eq_ignore_ascii_case("(pass)") {
        let is_list_item = line.starts_with("- ")
            || line.starts_with("* ")
            || line.starts_with("+ ")
            || line.starts_with("• ")
            || line.starts_with("[x]")
            || line.starts_with("[ ]")
            || line
                .split_once(". ")
                .is_some_and(|(num, _)| !num.is_empty() && num.bytes().all(|b| b.is_ascii_digit()));
        return !is_list_item;
    }
    false
}

/// Finds the latest active bot in `recent_history` that has a `"pending_approval"` tool trace.
#[must_use]
pub fn find_pending_approval_bot_id(
    recent_history: &[fdbase_proto::dto::bots::BotThreadMessageDto],
    candidate_bots: &[BotSummary],
) -> Option<Uuid> {
    let active_ids: HashSet<Uuid> = candidate_bots
        .iter()
        .filter(|b| b.enabled)
        .map(|b| b.id)
        .collect();
    recent_history.iter().rev().find_map(|msg| {
        (msg.sender_type == "bot" && msg.content.contains("\"status\":\"pending_approval\""))
            .then_some(msg.sender_bot_id?)
            .filter(|id| active_ids.contains(id))
    })
}

/// Finds the most recent active bot speaker in `recent_history`.
#[must_use]
pub fn find_last_speaker_bot_id(
    recent_history: &[fdbase_proto::dto::bots::BotThreadMessageDto],
    candidate_bots: &[BotSummary],
) -> Option<Uuid> {
    let active_ids: HashSet<Uuid> = candidate_bots
        .iter()
        .filter(|b| b.enabled)
        .map(|b| b.id)
        .collect();
    recent_history.iter().rev().find_map(|msg| {
        (msg.sender_type == "bot")
            .then_some(msg.sender_bot_id?)
            .filter(|id| active_ids.contains(id))
    })
}

fn scan_at_tokens(content: &str) -> Vec<String> {
    let bytes = content.as_bytes();
    let mut tokens = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'@' {
            // Ignore email addresses like `alice@example.com`: require start-of-string or
            // non-alphanumeric/underscore/hyphen boundary before `@`.
            let preceded_by_ident = i > 0 && is_slug_char(bytes[i - 1]);
            if !preceded_by_ident {
                let start = i + 1;
                let mut end = start;
                while end < bytes.len() && is_slug_char(bytes[end]) {
                    end += 1;
                }
                if end > start {
                    let raw = &content[start..end];
                    tokens.push(raw.to_ascii_lowercase());
                    i = end;
                    continue;
                }
            }
        }
        i += 1;
    }
    tokens
}

const fn is_slug_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

const fn role_rank(role: Role) -> u8 {
    match role {
        Role::Member => 1,
        Role::Admin => 2,
        Role::Owner => 3,
    }
}

/// Evaluates the Phase 3 Bot x Plugin RBAC declarative capability matrix.
///
/// Enforces:
/// 1. Binding exists for `plugin_id`.
/// 2. Binding is `enabled`.
/// 3. Caller's `principal_role` satisfies `binding.required_role` (`owner > admin > member`).
/// 4. Requested `capability` is explicitly permitted in `binding.allowed_capabilities` (or `*`).
#[must_use]
pub fn evaluate_bot_plugin_access(
    bindings: &[BotPluginBindingDto],
    principal_role: Role,
    plugin_id: &str,
    capability: &str,
) -> BotPluginAccessDecision {
    let target_plugin = plugin_id.trim();
    let target_cap = capability.trim().to_ascii_lowercase();

    if target_plugin.is_empty() || target_cap.is_empty() {
        return BotPluginAccessDecision {
            allowed: false,
            hitl_required: true,
            reason: "plugin_id and capability must be non-empty".to_string(),
        };
    }

    let Some(binding) = bindings.iter().find(|b| b.plugin_id == target_plugin) else {
        return BotPluginAccessDecision {
            allowed: false,
            hitl_required: true,
            reason: format!("no plugin binding configured for '{target_plugin}'"),
        };
    };

    if !binding.enabled {
        return BotPluginAccessDecision {
            allowed: false,
            hitl_required: binding.hitl_required,
            reason: format!("plugin binding for '{target_plugin}' is disabled"),
        };
    }

    let required_role = match binding.required_role.parse::<Role>() {
        Ok(r) => r,
        Err(_) => {
            return BotPluginAccessDecision {
                allowed: false,
                hitl_required: true,
                reason: format!(
                    "invalid required_role '{}' on plugin binding '{target_plugin}'",
                    binding.required_role
                ),
            };
        }
    };

    if role_rank(principal_role) < role_rank(required_role) {
        return BotPluginAccessDecision {
            allowed: false,
            hitl_required: binding.hitl_required,
            reason: format!(
                "role '{}' does not satisfy required_role '{}' for plugin '{target_plugin}'",
                principal_role.as_str(),
                required_role.as_str()
            ),
        };
    }

    let cap_allowed = binding.allowed_capabilities.iter().any(|c| {
        let norm = c.trim().to_ascii_lowercase();
        norm == "*" || norm == target_cap
    });

    if !cap_allowed {
        return BotPluginAccessDecision {
            allowed: false,
            hitl_required: binding.hitl_required,
            reason: format!(
                "capability '{target_cap}' is not in allowed_capabilities for plugin '{target_plugin}'"
            ),
        };
    }

    BotPluginAccessDecision {
        allowed: true,
        hitl_required: binding.hitl_required,
        reason: if binding.hitl_required {
            format!(
                "allowed for role '{}' on '{target_plugin}:{target_cap}' (HITL approval required)",
                principal_role.as_str()
            )
        } else {
            format!(
                "allowed for role '{}' on '{target_plugin}:{target_cap}' (auto-approved)",
                principal_role.as_str()
            )
        },
    }
}

/// Validates a `bot_team_tasks` status transition.
///
/// Allowed state machine:
/// - `pending` -> `in_progress` | `completed` | `failed` | `cancelled`
/// - `in_progress` -> `completed` | `failed` | `cancelled`
/// - `failed` -> `pending` (retry)
/// - `completed` / `cancelled` -> terminal (only idempotent self-transition)
pub fn validate_team_task_transition(from: &str, to: &str) -> Result<String, AppError> {
    let from_norm = normalize_team_task_status(from)?;
    let to_norm = normalize_team_task_status(to)?;

    if from_norm == to_norm {
        return Ok(to_norm.to_string());
    }

    let valid = matches!(
        (from_norm, to_norm),
        (
            TEAM_TASK_STATUS_PENDING,
            TEAM_TASK_STATUS_IN_PROGRESS
                | TEAM_TASK_STATUS_COMPLETED
                | TEAM_TASK_STATUS_FAILED
                | TEAM_TASK_STATUS_CANCELLED
        ) | (
            TEAM_TASK_STATUS_IN_PROGRESS,
            TEAM_TASK_STATUS_COMPLETED | TEAM_TASK_STATUS_FAILED | TEAM_TASK_STATUS_CANCELLED
        ) | (TEAM_TASK_STATUS_FAILED, TEAM_TASK_STATUS_PENDING)
    );

    if !valid {
        return Err(AppError::BadRequest(format!(
            "forbidden team task status transition: '{from_norm}' -> '{to_norm}'"
        )));
    }

    Ok(to_norm.to_string())
}

fn normalize_team_task_status(raw: &str) -> Result<&'static str, AppError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        TEAM_TASK_STATUS_PENDING => Ok(TEAM_TASK_STATUS_PENDING),
        TEAM_TASK_STATUS_IN_PROGRESS => Ok(TEAM_TASK_STATUS_IN_PROGRESS),
        TEAM_TASK_STATUS_COMPLETED => Ok(TEAM_TASK_STATUS_COMPLETED),
        TEAM_TASK_STATUS_FAILED => Ok(TEAM_TASK_STATUS_FAILED),
        TEAM_TASK_STATUS_CANCELLED => Ok(TEAM_TASK_STATUS_CANCELLED),
        other => Err(AppError::BadRequest(format!(
            "invalid team task status '{other}'; expected pending, in_progress, completed, failed, or cancelled"
        ))),
    }
}

/// Pure synthetic fallback reply used when no live LLM provider is configured.
#[must_use]
pub fn synthesize_bot_reply(bot: &BotSummary, user_content: &str) -> String {
    let model_label = bot.model.as_deref().unwrap_or("default");
    let preview: String = user_content.chars().take(160).collect();
    if bot.system_prompt.is_empty() {
        format!(
            "[@{} · {} / {}] Acknowledged request: \"{preview}\"",
            bot.slug, bot.harness_engine, model_label
        )
    } else {
        let role_hint: String = bot.system_prompt.chars().take(80).collect();
        format!(
            "[@{} · {} / {}] ({role_hint}) Acknowledged request: \"{preview}\"",
            bot.slug, bot.harness_engine, model_label
        )
    }
}

/// Pure synthetic fallback summary used when no live LLM provider is configured.
#[must_use]
pub fn synthesize_summary(
    summarizer: &BotSummary,
    user_content: &str,
    replies: &[(BotSummary, String)],
) -> String {
    let responders: Vec<String> = replies
        .iter()
        .map(|(b, _)| format!("@{}", b.slug))
        .collect();
    let preview: String = user_content.chars().take(120).collect();
    format!(
        "[Summary by @{}] Consolidated {} bot response(s) ({}) for: \"{preview}\"",
        summarizer.slug,
        replies.len(),
        responders.join(", "),
    )
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use fdbase_proto::{OrgId, SpaceId, UserId};

    use super::*;

    fn sample_bot(slug: &str, name: &str, enabled: bool) -> BotSummary {
        let now = Utc::now();
        BotSummary {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            space_id: SpaceId::new(),
            slug: slug.to_string(),
            name: name.to_string(),
            description: String::new(),
            avatar_emoji: None,
            system_prompt: String::new(),
            harness_engine: "react".to_string(),
            local_harness_binding: None,
            model: None,
            enabled,
            created_by: UserId::new(),
            created_at: now,
            updated_at: now,
        }
    }

    fn sample_binding(
        plugin_id: &str,
        caps: &[&str],
        required_role: &str,
        hitl_required: bool,
        enabled: bool,
    ) -> BotPluginBindingDto {
        let now = Utc::now();
        BotPluginBindingDto {
            id: Uuid::new_v4(),
            org_id: OrgId::new(),
            bot_id: Uuid::new_v4(),
            plugin_id: plugin_id.to_string(),
            plugin_driver: "core".to_string(),
            allowed_capabilities: caps.iter().map(|s| (*s).to_string()).collect(),
            required_role: required_role.to_string(),
            hitl_required,
            enabled,
            created_at: now,
            updated_at: now,
        }
    }

    #[test]
    fn slug_validation_enforces_strict_pattern_and_reserved_all() {
        assert_eq!(
            validate_bot_slug("architect").ok(),
            Some("architect".to_string())
        );
        assert_eq!(
            validate_bot_slug("qa_bot-01").ok(),
            Some("qa_bot-01".to_string())
        );
        assert_eq!(validate_bot_slug("0bot").ok(), Some("0bot".to_string()));
        assert!(validate_bot_slug(&"a".repeat(48)).is_ok());

        // Invalid cases
        assert!(validate_bot_slug("").is_err());
        assert!(validate_bot_slug("all").is_err());
        assert!(validate_bot_slug("Architect").is_err());
        assert!(validate_bot_slug("-leading-dash").is_err());
        assert!(validate_bot_slug("_leading_under").is_err());
        assert!(validate_bot_slug("has space").is_err());
        assert!(validate_bot_slug("dot.slug").is_err());
        assert!(validate_bot_slug(&"a".repeat(49)).is_err());
    }

    #[test]
    fn harness_engine_defaults_to_zeroclaw_normalizes_builtin_and_preserves_react() {
        // Default when omitted or blank -> zeroclaw
        assert_eq!(
            validate_harness_engine(None).ok(),
            Some("zeroclaw".to_string())
        );
        assert_eq!(
            validate_harness_engine(Some("   ".to_string())).ok(),
            Some("zeroclaw".to_string())
        );

        // Explicit zeroclaw & legacy builtin alias -> zeroclaw
        assert_eq!(
            validate_harness_engine(Some("zeroclaw".to_string())).ok(),
            Some("zeroclaw".to_string())
        );
        assert_eq!(
            validate_harness_engine(Some(" ZeroClaw ".to_string())).ok(),
            Some("zeroclaw".to_string())
        );
        assert_eq!(
            validate_harness_engine(Some("builtin".to_string())).ok(),
            Some("zeroclaw".to_string())
        );
        assert_eq!(
            validate_harness_engine(Some("BUILTIN".to_string())).ok(),
            Some("zeroclaw".to_string())
        );

        // Lightweight fallback react and external harnesses remain valid
        for engine in ["react", "claude", "codex", "pi", "acp", "pty"] {
            assert_eq!(
                validate_harness_engine(Some(engine.to_string())).ok(),
                Some(engine.to_string())
            );
        }

        // Unsupported engine rejected
        assert!(validate_harness_engine(Some("unknown-engine".to_string())).is_err());
    }

    #[test]
    fn mention_extraction_handles_multi_mention_all_emails_and_summarizer() {
        let arch = sample_bot("architect", "Architect", true);
        let qa = sample_bot("qa", "QA Reviewer", true);
        let disabled = sample_bot("legacy", "Legacy Bot", false);
        let bots = vec![arch.clone(), qa.clone(), disabled];

        // Single mention -> no summarizer
        let single = extract_mentions(
            "Hi @architect please review alice@qa.example.com",
            &bots,
            None,
        );
        assert_eq!(single.mentioned_slugs, vec!["architect"]);
        assert_eq!(single.target_bots.len(), 1);
        assert_eq!(single.target_bots[0].slug, "architect");
        assert!(!single.broadcast_all);
        assert!(single.summarizer_bot.is_none());

        // Multi-mention splits into N-1 blind parallel bots + last explicit @slug summarizer
        let multi = extract_mentions(
            "@qa and @architect and @QA please check @legacy",
            &bots,
            None,
        );
        assert_eq!(multi.mentioned_slugs, vec!["qa", "architect"]);
        assert_eq!(multi.target_bots.len(), 1);
        assert_eq!(multi.target_bots[0].slug, "architect");
        assert_eq!(
            multi.summarizer_bot.as_ref().map(|b| b.slug.as_str()),
            Some("qa")
        );

        // Last explicit @mention wins as summarizer (@qa @architect -> architect)
        let multi_last = extract_mentions("@qa @architect", &bots, Some(qa.id));
        assert_eq!(
            multi_last.summarizer_bot.as_ref().map(|b| b.id),
            Some(arch.id)
        );
        assert_eq!(multi_last.target_bots.len(), 1);
        assert_eq!(multi_last.target_bots[0].slug, "qa");

        // @all @architect picks architect as summarizer and runs remaining bots in parallel
        let all_override = extract_mentions("@all @architect review", &bots, Some(qa.id));
        assert!(all_override.broadcast_all);
        assert_eq!(
            all_override.summarizer_bot.as_ref().map(|b| b.id),
            Some(arch.id)
        );
        assert_eq!(all_override.target_bots.len(), 1);
        assert_eq!(all_override.target_bots[0].slug, "qa");

        // Bare @all uses preferred summarizer or canonical last slug, excluding it from parallel
        let all_plan = extract_mentions("Status update @all!", &bots, None);
        assert!(all_plan.broadcast_all);
        assert_eq!(all_plan.mentioned_slugs, vec!["all"]);
        let slugs: Vec<&str> = all_plan
            .target_bots
            .iter()
            .map(|b| b.slug.as_str())
            .collect();
        assert_eq!(slugs, vec!["architect"]);
        assert_eq!(
            all_plan.summarizer_bot.as_ref().map(|b| b.slug.as_str()),
            Some("qa")
        );
    }

    #[test]
    fn unmentioned_routing_prioritizes_pending_approval_then_last_speaker_then_first_bot() {
        let a = sample_bot("alpha", "Alpha", true);
        let b = sample_bot("beta", "Beta", true);
        let c = sample_bot("gamma", "Gamma", true);
        let bots = vec![a.clone(), b.clone(), c.clone()];

        // Priority 1: pending approval > last speaker > first
        let p1 = plan_group_routing("继续处理", &bots, None, Some(c.id), Some(b.id));
        assert_eq!(p1.routing_mode, GroupRoutingMode::UnmentionedFallback);
        assert!(p1.summarizer_bot.is_none());
        assert_eq!(p1.target_bots.len(), 1);
        assert_eq!(p1.target_bots[0].id, c.id);
        let chain1: Vec<&str> = p1.fallback_chain.iter().map(|x| x.slug.as_str()).collect();
        assert_eq!(chain1, vec!["gamma", "beta", "alpha"]);

        // Priority 2: last speaker > first
        let p2 = plan_group_routing("好的", &bots, None, None, Some(b.id));
        assert_eq!(p2.target_bots[0].id, b.id);
        let chain2: Vec<&str> = p2.fallback_chain.iter().map(|x| x.slug.as_str()).collect();
        assert_eq!(chain2, vec!["beta", "alpha", "gamma"]);

        // Priority 3: first bot when neither pending nor prior speaker exists
        let p3 = plan_group_routing("你好", &bots, None, None, None);
        assert_eq!(p3.target_bots[0].id, a.id);
        let chain3: Vec<&str> = p3.fallback_chain.iter().map(|x| x.slug.as_str()).collect();
        assert_eq!(chain3, vec!["alpha", "beta", "gamma"]);
    }

    #[test]
    fn pass_reply_detection_recognizes_pass_and_excludes_checklist_items() {
        assert!(is_pass_reply(""));
        assert!(is_pass_reply("   "));
        assert!(is_pass_reply("(pass)"));
        assert!(is_pass_reply("  (PASS)  "));
        assert!(is_pass_reply("Out of my scope. (pass)"));
        assert!(!is_pass_reply("- lint (pass)"));
        assert!(!is_pass_reply("* build (pass)"));
        assert!(!is_pass_reply("1. unit tests (pass)"));
        assert!(!is_pass_reply("All checks passed."));
    }

    #[test]
    fn rbac_matrix_enforces_roles_capabilities_hitl_and_disabled_bindings() {
        let bindings = vec![
            sample_binding("core.workspace", &["read", "search"], "member", false, true),
            sample_binding("core.workflows", &["push", "pull"], "admin", true, true),
            sample_binding("core.meetings", &["*"], "owner", true, true),
            sample_binding("core.tables", &["read"], "member", false, false),
        ];

        // Member allowed on core.workspace:read without HITL
        let d1 = evaluate_bot_plugin_access(&bindings, Role::Member, "core.workspace", "read");
        assert!(d1.allowed);
        assert!(!d1.hitl_required);

        // Member denied ungranted capability on core.workspace:write
        let d2 = evaluate_bot_plugin_access(&bindings, Role::Member, "core.workspace", "write");
        assert!(!d2.allowed);

        // Member denied admin-only core.workflows:push
        let d3 = evaluate_bot_plugin_access(&bindings, Role::Member, "core.workflows", "push");
        assert!(!d3.allowed);
        assert!(d3.hitl_required);

        // Admin allowed on core.workflows:push WITH HITL
        let d4 = evaluate_bot_plugin_access(&bindings, Role::Admin, "core.workflows", "push");
        assert!(d4.allowed);
        assert!(d4.hitl_required);

        // Owner allowed on admin & owner plugins (wildcard capability)
        let d5 = evaluate_bot_plugin_access(&bindings, Role::Owner, "core.meetings", "execute");
        assert!(d5.allowed);
        assert!(d5.hitl_required);

        // Admin denied owner-only core.meetings
        let d6 = evaluate_bot_plugin_access(&bindings, Role::Admin, "core.meetings", "execute");
        assert!(!d6.allowed);

        // Disabled binding always rejected
        let d7 = evaluate_bot_plugin_access(&bindings, Role::Owner, "core.tables", "read");
        assert!(!d7.allowed);

        // Missing binding rejected
        let d8 = evaluate_bot_plugin_access(&bindings, Role::Owner, "core.unknown", "read");
        assert!(!d8.allowed);
    }

    #[test]
    fn team_task_state_machine_transitions() {
        // Valid transitions
        assert_eq!(
            validate_team_task_transition("pending", "in_progress").ok(),
            Some("in_progress".to_string())
        );
        assert_eq!(
            validate_team_task_transition("pending", "completed").ok(),
            Some("completed".to_string())
        );
        assert_eq!(
            validate_team_task_transition("pending", "cancelled").ok(),
            Some("cancelled".to_string())
        );
        assert_eq!(
            validate_team_task_transition("in_progress", "completed").ok(),
            Some("completed".to_string())
        );
        assert_eq!(
            validate_team_task_transition("in_progress", "failed").ok(),
            Some("failed".to_string())
        );
        assert_eq!(
            validate_team_task_transition("failed", "pending").ok(),
            Some("pending".to_string())
        );
        // Idempotent self-transition
        assert_eq!(
            validate_team_task_transition("completed", "completed").ok(),
            Some("completed".to_string())
        );

        // Invalid transitions
        assert!(validate_team_task_transition("completed", "in_progress").is_err());
        assert!(validate_team_task_transition("completed", "pending").is_err());
        assert!(validate_team_task_transition("cancelled", "pending").is_err());
        assert!(validate_team_task_transition("failed", "completed").is_err());
        assert!(validate_team_task_transition("pending", "bogus").is_err());
    }

    #[test]
    fn local_harness_binding_validation_normalizes_and_rejects_unsafe_inputs() {
        use fdbase_proto::dto::bots::LocalHarnessKind;

        let valid = LocalHarnessBinding {
            harness: LocalHarnessKind::Claude,
            compute_node_id: Some("  Desktop-Mac_01  ".to_string()),
            workspace_dir: Some("  projects/fdbase  ".to_string()),
            fallback_to_cloud: true,
            worktree_mode: Some("  Side_By_Side ".to_string()),
            max_concurrent_tasks: Some(4),
        };
        let normalized = validate_local_harness_binding(&valid);
        assert_eq!(
            normalized.ok(),
            Some(LocalHarnessBinding {
                harness: LocalHarnessKind::Claude,
                compute_node_id: Some("desktop-mac_01".to_string()),
                workspace_dir: Some("projects/fdbase".to_string()),
                fallback_to_cloud: true,
                worktree_mode: Some("side_by_side".to_string()),
                max_concurrent_tasks: Some(4),
            })
        );

        // Blank optional fields collapse to None
        let blank_opts = LocalHarnessBinding {
            harness: LocalHarnessKind::Codex,
            compute_node_id: Some("   ".to_string()),
            workspace_dir: Some("   ".to_string()),
            fallback_to_cloud: false,
            worktree_mode: Some("  ".to_string()),
            max_concurrent_tasks: None,
        };
        let normalized_blank = validate_local_harness_binding(&blank_opts);
        assert_eq!(
            normalized_blank.ok(),
            Some(LocalHarnessBinding {
                harness: LocalHarnessKind::Codex,
                compute_node_id: None,
                workspace_dir: None,
                fallback_to_cloud: false,
                worktree_mode: None,
                max_concurrent_tasks: None,
            })
        );

        // Invalid node slug rejected
        let bad_slug = LocalHarnessBinding {
            harness: LocalHarnessKind::Pi,
            compute_node_id: Some("-bad slug!".to_string()),
            workspace_dir: None,
            fallback_to_cloud: true,
            worktree_mode: None,
            max_concurrent_tasks: None,
        };
        assert!(validate_local_harness_binding(&bad_slug).is_err());

        // Path traversal in workspace_dir rejected
        let traversal = LocalHarnessBinding {
            harness: LocalHarnessKind::Acp,
            compute_node_id: Some("node-1".to_string()),
            workspace_dir: Some("../etc/passwd".to_string()),
            fallback_to_cloud: true,
            worktree_mode: None,
            max_concurrent_tasks: None,
        };
        assert!(validate_local_harness_binding(&traversal).is_err());

        // Control characters in workspace_dir rejected
        let ctrl_dir = LocalHarnessBinding {
            harness: LocalHarnessKind::Zeroclaw,
            compute_node_id: Some("node-1".to_string()),
            workspace_dir: Some("repo\0evil".to_string()),
            fallback_to_cloud: true,
            worktree_mode: None,
            max_concurrent_tasks: None,
        };
        assert!(validate_local_harness_binding(&ctrl_dir).is_err());

        // Invalid worktree_mode rejected
        let bad_wt = LocalHarnessBinding {
            harness: LocalHarnessKind::Claude,
            compute_node_id: Some("node-1".to_string()),
            workspace_dir: None,
            fallback_to_cloud: true,
            worktree_mode: Some("yolo".to_string()),
            max_concurrent_tasks: None,
        };
        assert!(validate_local_harness_binding(&bad_wt).is_err());

        // Out-of-range max_concurrent_tasks rejected (0 and 17)
        let zero_tasks = LocalHarnessBinding {
            harness: LocalHarnessKind::Claude,
            compute_node_id: Some("node-1".to_string()),
            workspace_dir: None,
            fallback_to_cloud: true,
            worktree_mode: Some("always".to_string()),
            max_concurrent_tasks: Some(0),
        };
        assert!(validate_local_harness_binding(&zero_tasks).is_err());

        let too_many_tasks = LocalHarnessBinding {
            harness: LocalHarnessKind::Claude,
            compute_node_id: Some("node-1".to_string()),
            workspace_dir: None,
            fallback_to_cloud: true,
            worktree_mode: Some("off".to_string()),
            max_concurrent_tasks: Some(17),
        };
        assert!(validate_local_harness_binding(&too_many_tasks).is_err());
    }

    #[test]
    fn local_harness_binding_serde_and_legacy_jsonb_backward_compatibility() {
        use fdbase_proto::dto::bots::{CreateBotRequest, LocalHarnessKind};
        use serde_json::json;

        // Legacy JSONB rows (None, null, empty array) parse cleanly to None
        assert!(parse_local_harness_binding_json(None).is_none());
        assert!(parse_local_harness_binding_json(Some(json!(null))).is_none());
        assert!(parse_local_harness_binding_json(Some(json!([]))).is_none());

        // Minimal JSON object defaults fallback_to_cloud to true and optional fields to None
        let parsed = parse_local_harness_binding_json(Some(json!({
            "harness": "claude",
            "compute_node_id": "mac-mini"
        })));
        assert_eq!(
            parsed,
            Some(LocalHarnessBinding {
                harness: LocalHarnessKind::Claude,
                compute_node_id: Some("mac-mini".to_string()),
                workspace_dir: None,
                fallback_to_cloud: true,
                worktree_mode: None,
                max_concurrent_tasks: None,
            })
        );

        // Round-trip encode -> parse preserves fields
        let binding = LocalHarnessBinding {
            harness: LocalHarnessKind::Codex,
            compute_node_id: Some("workstation-01".to_string()),
            workspace_dir: Some("src/backend".to_string()),
            fallback_to_cloud: false,
            worktree_mode: Some("always".to_string()),
            max_concurrent_tasks: Some(8),
        };
        let encoded = encode_local_harness_binding_json(&binding).ok();
        assert_eq!(parse_local_harness_binding_json(encoded), Some(binding));

        // Legacy CreateBotRequest payload without local_harness_binding deserializes cleanly
        let legacy_req: Result<CreateBotRequest, _> = serde_json::from_value(json!({
            "slug": "legacy-bot",
            "name": "Legacy Bot"
        }));
        assert!(legacy_req.is_ok());
        assert_eq!(legacy_req.ok().and_then(|r| r.local_harness_binding), None);
    }
}
