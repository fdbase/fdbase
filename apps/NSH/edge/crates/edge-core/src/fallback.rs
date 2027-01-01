//! Cross-agent / cross-profile fallback routing with shared cooldowns (ADR-0001).
//!
//! Implements failure-semantics classification, lossless turn handoff prompts,
//! `0600` atomically persisted per-machine cooldown state (`<data_dir>/fallback-cooldowns.json`),
//! and priority-ordered fallback routing with automatic primary switchback after quota reset.

use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, RwLock};

use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::discovery::default_edge_data_dir;
use crate::error::{EdgeError, EdgeResult};

/// Persisted filename inside the edge data directory.
pub const FALLBACK_COOLDOWNS_FILENAME: &str = "fallback-cooldowns.json";

const FALLBACK_COOLDOWNS_SCHEMA_VERSION: u32 = 1;

/// Default quota cooldown when upstream does not provide a reset timestamp (30 minutes).
pub const DEFAULT_QUOTA_COOLDOWN_SECS: u64 = 30 * 60;

/// Default maximum transient retries on the same profile before temporary handoff.
pub const DEFAULT_MAX_TRANSIENT_RETRIES: u32 = 3;

/// Default base exponential backoff in milliseconds for transient overloads.
pub const DEFAULT_BASE_BACKOFF_MS: u64 = 500;

/// Default upper bound in milliseconds for transient retry backoff.
pub const DEFAULT_MAX_BACKOFF_MS: u64 = 10_000;

/// Fast TCP probe timeout (`3s`) before recording a cooldown to avoid penalizing local offline blips.
pub const OFFLINE_PROBE_TIMEOUT_MS: u64 = 3_000;

/// Recovery wait interval (`5s`) after detecting offline state before retrying from top of chain.
pub const OFFLINE_RECOVERY_WAIT_MS: u64 = 5_000;

/// Window (`30m`) of recent cooldowns cleared as false positives when recovering from offline state.
pub const OFFLINE_FALSE_COOLDOWN_WINDOW_SECS: i64 = 30 * 60;

/// Recurrence window (`10m`) after cooldown recovery that triggers anti-oscillation doubling.
pub const RECURRENCE_DOUBLING_WINDOW_SECS: i64 = 10 * 60;

/// Maximum cooldown cap (`7d`) under recurrence anti-oscillation doubling.
pub const MAX_COOLDOWN_SECS: i64 = 7 * 24 * 60 * 60;

/// Rate-limit ladder in seconds (`1m -> 5m -> 25m -> 60m`).
pub const RATE_LIMIT_LADDER_SECS: [u64; 4] = [60, 300, 1500, 3600];

/// Maximum number of modified files retained in a rule-based [`HandoverLedger`].
pub const MAX_HANDOVER_MODIFIED_FILES: usize = 10;

/// Maximum number of commands retained in a rule-based [`HandoverLedger`].
pub const MAX_HANDOVER_COMMANDS: usize = 6;

/// Hard upper token budget for a rendered [`HandoverLedger`] (`20K` tokens).
pub const MAX_HANDOVER_TOKENS: usize = 20_000;

/// Builds a dual-granularity cooldown key (`profile_id::model` when model is present).
pub fn profile_model_key(profile_id: &str, model: Option<&str>) -> String {
    match model.map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => format!("{profile_id}::{m}"),
        None => profile_id.to_string(),
    }
}

/// Returns the rate-limit ladder cooldown in seconds (`1m -> 5m -> 25m -> 60m`).
pub fn rate_limit_ladder_cooldown_secs(failure_count: u32) -> u64 {
    let idx = usize::try_from(failure_count.saturating_sub(1))
        .unwrap_or(RATE_LIMIT_LADDER_SECS.len() - 1)
        .min(RATE_LIMIT_LADDER_SECS.len() - 1);
    RATE_LIMIT_LADDER_SECS[idx]
}

/// Constructs the built-in `zeroclaw` tail fallback profile.
pub fn builtin_zeroclaw_fallback_profile(priority: u32) -> FallbackProfile {
    FallbackProfile {
        id: "builtin-zeroclaw".to_string(),
        engine: "zeroclaw".to_string(),
        label: "ZeroClaw (Built-in Fallback)".to_string(),
        model: None,
        billing_mode: Some("local".to_string()),
        priority,
        enabled: true,
    }
}

/// Ensures a built-in `zeroclaw` profile exists at the tail of the fallback chain.
pub fn ensure_zeroclaw_tail(mut profiles: Vec<FallbackProfile>) -> Vec<FallbackProfile> {
    if profiles
        .iter()
        .any(|p| p.engine.eq_ignore_ascii_case("zeroclaw"))
    {
        return profiles;
    }
    let next_priority = profiles
        .iter()
        .map(|p| p.priority)
        .max()
        .map(|p| p.saturating_add(1))
        .unwrap_or(100);
    profiles.push(builtin_zeroclaw_fallback_profile(next_priority));
    profiles
}

/// Single command entry tracked by [`HandoverLedger`] with deduplicated repeat count.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoverCommandEntry {
    pub command: String,
    pub failed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_snippet: Option<String>,
    pub count: u32,
}

/// Zero-LLM rule-based execution ledger carried across runtime turn fallbacks.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoverLedger {
    #[serde(default)]
    pub modified_files: Vec<String>,
    #[serde(default)]
    pub commands: Vec<HandoverCommandEntry>,
}

impl HandoverLedger {
    /// Records a modified file path, keeping the latest `<= 10` distinct files.
    pub fn record_modified_file(&mut self, path: &str) {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Some(pos) = self.modified_files.iter().position(|p| p == trimmed) {
            self.modified_files.remove(pos);
        }
        self.modified_files.push(trimmed.to_string());
        if self.modified_files.len() > MAX_HANDOVER_MODIFIED_FILES {
            let drain_count = self.modified_files.len() - MAX_HANDOVER_MODIFIED_FILES;
            self.modified_files.drain(0..drain_count);
        }
    }

    /// Records a command execution, deduplicating consecutive/matching commands with `(×N)`.
    pub fn record_command(&mut self, command: &str, failed: bool, error_snippet: Option<&str>) {
        let trimmed = command.trim();
        if trimmed.is_empty() {
            return;
        }
        let snippet = error_snippet
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(160).collect::<String>());
        if let Some(existing) = self
            .commands
            .iter_mut()
            .find(|c| c.command == trimmed && c.failed == failed)
        {
            existing.count = existing.count.saturating_add(1);
            if snippet.is_some() {
                existing.error_snippet = snippet;
            }
            return;
        }
        self.commands.push(HandoverCommandEntry {
            command: trimmed.to_string(),
            failed,
            error_snippet: snippet,
            count: 1,
        });
    }

    /// Renders a bounded handover ledger section (`<= 10` files, `<= 6` commands with failures
    /// prioritized, capped at `min(context_window / 10, 20K tokens)` with CJK at `3 bytes/token`).
    pub fn render_section(&self, context_window_tokens: Option<usize>) -> String {
        if self.modified_files.is_empty() && self.commands.is_empty() {
            return String::new();
        }
        let budget_tokens = context_window_tokens
            .map(|w| (w / 10).max(256))
            .unwrap_or(MAX_HANDOVER_TOKENS)
            .min(MAX_HANDOVER_TOKENS);

        let mut out = String::from("\nHandover Ledger (Zero-LLM Rule Summary):\n");
        if !self.modified_files.is_empty() {
            out.push_str("Modified Files:\n");
            for path in self.modified_files.iter().take(MAX_HANDOVER_MODIFIED_FILES) {
                out.push_str(&format!("- {path}\n"));
            }
        }
        if !self.commands.is_empty() {
            out.push_str("Recent Commands:\n");
            let mut prioritized: Vec<&HandoverCommandEntry> =
                self.commands.iter().filter(|c| c.failed).collect();
            for cmd in self.commands.iter().filter(|c| !c.failed) {
                if prioritized.len() >= MAX_HANDOVER_COMMANDS {
                    break;
                }
                prioritized.push(cmd);
            }
            for cmd in prioritized.into_iter().take(MAX_HANDOVER_COMMANDS) {
                let status = if cmd.failed { "FAILED" } else { "OK" };
                let repeat = if cmd.count > 1 {
                    format!(" (×{})", cmd.count)
                } else {
                    String::new()
                };
                match &cmd.error_snippet {
                    Some(err) => {
                        out.push_str(&format!("- [{status}] {}{repeat}: {err}\n", cmd.command))
                    }
                    None => out.push_str(&format!("- [{status}] {}{repeat}\n", cmd.command)),
                }
            }
        }
        truncate_to_token_budget(&out, budget_tokens)
    }
}

/// Estimates token count using CJK `3 bytes/token` and ASCII `4 bytes/token`.
pub fn estimate_handover_tokens(text: &str) -> usize {
    let mut non_ascii_bytes = 0usize;
    let mut ascii_bytes = 0usize;
    for ch in text.chars() {
        if ch.is_ascii() {
            ascii_bytes += 1;
        } else {
            non_ascii_bytes += ch.len_utf8();
        }
    }
    ascii_bytes.div_ceil(4) + non_ascii_bytes.div_ceil(3)
}

fn truncate_to_token_budget(text: &str, max_tokens: usize) -> String {
    if estimate_handover_tokens(text) <= max_tokens {
        return text.to_string();
    }
    let mut out = String::new();
    let mut ascii_bytes = 0usize;
    let mut non_ascii_bytes = 0usize;
    for ch in text.chars() {
        let next_ascii = ascii_bytes + usize::from(ch.is_ascii());
        let next_non_ascii = non_ascii_bytes + if ch.is_ascii() { 0 } else { ch.len_utf8() };
        if next_ascii.div_ceil(4) + next_non_ascii.div_ceil(3) > max_tokens {
            break;
        }
        out.push(ch);
        ascii_bytes = next_ascii;
        non_ascii_bytes = next_non_ascii;
    }
    out
}

/// Semantic failure classification driving fallback cooldown and handoff policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FailureClass {
    /// Subscription quota, credit balance, or usage window exhausted.
    QuotaExhausted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reset_at: Option<DateTime<Utc>>,
        reason: String,
    },
    /// Short-lived rate limit (429), upstream 5xx, overload, timeout, or transient disconnect.
    TransientOverload {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        retry_after_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        http_status: Option<u16>,
        reason: String,
    },
    /// Authentication, authorization, missing CLI binary, or configuration error.
    AuthOrConfigError { code: String, remediation: String },
    /// Non-recoverable logic, invalid request, or user-aborted error.
    Fatal { code: String, message: String },
}

impl fmt::Display for FailureClass {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::QuotaExhausted { reset_at, reason } => match reset_at {
                Some(ts) => write!(
                    f,
                    "quota_exhausted (resets at {}): {reason}",
                    ts.to_rfc3339()
                ),
                None => write!(f, "quota_exhausted: {reason}"),
            },
            Self::TransientOverload {
                retry_after_ms,
                http_status,
                reason,
            } => {
                write!(f, "transient_overload")?;
                if let Some(status) = http_status {
                    write!(f, " (HTTP {status})")?;
                }
                if let Some(ms) = retry_after_ms {
                    write!(f, " [retry_after={ms}ms]")?;
                }
                write!(f, ": {reason}")
            }
            Self::AuthOrConfigError { code, remediation } => {
                write!(f, "auth_or_config_error ({code}): {remediation}")
            }
            Self::Fatal { code, message } => write!(f, "fatal ({code}): {message}"),
        }
    }
}

/// Metadata-only agent/account profile participating in a fallback chain.
///
/// Never stores plaintext credentials or API keys.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FallbackProfile {
    pub id: String,
    pub engine: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<String>,
    /// Lower numeric value means higher priority (`0` is highest).
    pub priority: u32,
    pub enabled: bool,
}

/// Single failed attempt recorded during a turn for auditability and handoff prompts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FallbackAttemptRecord {
    pub profile_id: String,
    pub engine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub attempt: u32,
    pub failure: FailureClass,
    pub occurred_at: DateTime<Utc>,
}

/// Turn-scoped context carried across fallback handoffs so the next profile can continue seamlessly.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HandoffContext {
    pub thread_id: String,
    pub original_prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_diff_summary: Option<String>,
    #[serde(default)]
    pub attempt_history: Vec<FallbackAttemptRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handover_ledger: Option<HandoverLedger>,
}

impl HandoffContext {
    /// Renders a concise, lossless handoff prompt for the next fallback profile.
    pub fn render_handoff_prompt(&self) -> String {
        let mut out = String::new();
        out.push_str("[Fallback Handoff Context]\n");
        out.push_str(&format!("Thread ID: {}\n", self.thread_id.trim()));

        if let Some(wt) = self
            .worktree_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.push_str(&format!("Worktree: {wt}\n"));
        }

        if let Some(summary) = self
            .conversation_summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.push_str("\nConversation Summary:\n");
            out.push_str(summary);
            out.push('\n');
        }

        if let Some(diff) = self
            .last_diff_summary
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            out.push_str("\nLatest Workspace Changes:\n");
            out.push_str(diff);
            out.push('\n');
        }

        if let Some(ledger) = &self.handover_ledger {
            let section = ledger.render_section(None);
            if !section.is_empty() {
                out.push_str(&section);
            }
        }

        if !self.attempt_history.is_empty() {
            out.push_str("\nPrior Failed Attempts (do not repeat completed work):\n");
            for rec in &self.attempt_history {
                let model_suffix = rec
                    .model
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|m| format!("/{m}"))
                    .unwrap_or_default();
                out.push_str(&format!(
                    "- profile={} ({}{}) attempt={} at {}: {}\n",
                    rec.profile_id,
                    rec.engine,
                    model_suffix,
                    rec.attempt,
                    rec.occurred_at.to_rfc3339(),
                    rec.failure
                ));
            }
        }

        out.push_str("\nOriginal User Request (continue seamlessly from current state):\n");
        out.push_str(&self.original_prompt);
        out
    }
}

/// Outcome returned by [`FallbackRouter::record_failure`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum FallbackDecision {
    /// Retry the same profile after `backoff_ms` (used for transient overloads under retry cap).
    RetrySame {
        profile_id: String,
        backoff_ms: u64,
        attempt: u32,
    },
    /// Hand off the turn to the next healthy profile in priority order.
    HandoffTo {
        next_profile: FallbackProfile,
        handoff_prompt: String,
        recorded_global_cooldown: bool,
        skipped_reason: String,
    },
    /// No healthy profile remains (or a fatal non-recoverable error occurred).
    Exhausted {
        attempts: Vec<FallbackAttemptRecord>,
        remediation_hints: Vec<String>,
    },
}

/// Persisted health state for a single fallback profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum ProfileHealthState {
    Healthy,
    QuotaCooldown {
        cooldown_until: DateTime<Utc>,
        reason: String,
        recorded_at: DateTime<Utc>,
    },
    AuthBlocked {
        code: String,
        remediation: String,
        since: DateTime<Utc>,
    },
}

/// Point-in-time status snapshot for a profile in the fallback chain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProfileHealthSnapshot {
    pub profile: FallbackProfile,
    pub health: ProfileHealthState,
    pub is_available: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cooldown_remaining_secs: Option<i64>,
    #[serde(default)]
    pub recovered: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovered_at: Option<DateTime<Utc>>,
}

/// Configurable retry and cooldown bounds for [`FallbackRouter`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FallbackPolicy {
    pub default_quota_cooldown_secs: u64,
    pub max_transient_retries: u32,
    pub base_backoff_ms: u64,
    pub max_backoff_ms: u64,
}

impl Default for FallbackPolicy {
    fn default() -> Self {
        Self {
            default_quota_cooldown_secs: DEFAULT_QUOTA_COOLDOWN_SECS,
            max_transient_retries: DEFAULT_MAX_TRANSIENT_RETRIES,
            base_backoff_ms: DEFAULT_BASE_BACKOFF_MS,
            max_backoff_ms: DEFAULT_MAX_BACKOFF_MS,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct CooldownMeta {
    last_cooldown_secs: i64,
    last_cooldown_until: DateTime<Utc>,
    recurrence_count: u32,
    last_recorded_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedCooldowns {
    version: u32,
    profiles: BTreeMap<String, ProfileHealthState>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    meta: BTreeMap<String, CooldownMeta>,
}

/// Thread-safe, `0600` atomically persisted per-machine store for profile cooldowns and auth blocks.
pub struct CooldownStore {
    file_path: PathBuf,
    entries: RwLock<BTreeMap<String, ProfileHealthState>>,
    meta: RwLock<BTreeMap<String, CooldownMeta>>,
}

impl CooldownStore {
    /// Opens (or initializes) `<data_dir>/fallback-cooldowns.json`.
    pub fn open(data_dir: impl AsRef<Path>) -> EdgeResult<Self> {
        let dir = data_dir.as_ref();
        ensure_private_dir(dir)?;
        let file_path = dir.join(FALLBACK_COOLDOWNS_FILENAME);
        let store = Self {
            file_path,
            entries: RwLock::new(BTreeMap::new()),
            meta: RwLock::new(BTreeMap::new()),
        };
        store.reload_from_disk()?;
        Ok(store)
    }

    /// Opens the default `<default_edge_data_dir()>/fallback-cooldowns.json` store.
    pub fn open_default() -> EdgeResult<Self> {
        Self::open(default_edge_data_dir())
    }

    /// Returns the backing JSON file path (`<data_dir>/fallback-cooldowns.json`).
    pub fn store_path(&self) -> &Path {
        &self.file_path
    }

    /// Reloads persisted cooldowns from disk, replacing in-memory state.
    pub fn reload_from_disk(&self) -> EdgeResult<()> {
        if !self.file_path.exists() {
            return Ok(());
        }
        let raw = std::fs::read_to_string(&self.file_path)?;
        if raw.trim().is_empty() {
            return Ok(());
        }
        let persisted: PersistedCooldowns = serde_json::from_str(&raw)?;
        let mut guard = self.write_lock()?;
        let mut meta_guard = self.meta_write_lock()?;
        guard.clear();
        for (id, state) in persisted.profiles {
            if !matches!(state, ProfileHealthState::Healthy) {
                guard.insert(id, state);
            }
        }
        *meta_guard = persisted.meta;
        Ok(())
    }

    /// Returns the effective health state of `profile_id` at `now`.
    ///
    /// Expired `QuotaCooldown` entries automatically evaluate as [`ProfileHealthState::Healthy`].
    pub fn effective_health(&self, profile_id: &str, now: DateTime<Utc>) -> ProfileHealthState {
        self.effective_health_for(profile_id, None, now)
    }

    /// Dual-granularity health lookup checking `(profile_id, model)` first, then `profile_id`.
    pub fn effective_health_for(
        &self,
        profile_id: &str,
        model: Option<&str>,
        now: DateTime<Utc>,
    ) -> ProfileHealthState {
        let guard = match self.entries.read() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let eval = |key: &str| match guard.get(key) {
            Some(ProfileHealthState::QuotaCooldown { cooldown_until, .. })
                if now >= *cooldown_until =>
            {
                ProfileHealthState::Healthy
            }
            Some(state) => state.clone(),
            None => ProfileHealthState::Healthy,
        };
        if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
            let scoped_key = profile_model_key(profile_id, Some(m));
            let scoped = eval(&scoped_key);
            if !matches!(scoped, ProfileHealthState::Healthy) {
                return scoped;
            }
        }
        eval(profile_id)
    }

    /// Returns `true` when `profile_id` is neither in an active quota cooldown nor auth-blocked.
    pub fn is_available(&self, profile_id: &str, now: DateTime<Utc>) -> bool {
        self.is_available_for(profile_id, None, now)
    }

    /// Dual-granularity availability check for `(profile_id, model)`.
    pub fn is_available_for(
        &self,
        profile_id: &str,
        model: Option<&str>,
        now: DateTime<Utc>,
    ) -> bool {
        matches!(
            self.effective_health_for(profile_id, model, now),
            ProfileHealthState::Healthy
        )
    }

    /// Returns the timestamp at which a previously cooled-down profile recovered (`now >= cooldown_until`).
    pub fn recovery_info(
        &self,
        profile_id: &str,
        model: Option<&str>,
        now: DateTime<Utc>,
    ) -> Option<DateTime<Utc>> {
        if !self.is_available_for(profile_id, model, now) {
            return None;
        }
        let scoped_key = profile_model_key(profile_id, model);
        let meta_guard = match self.meta.read() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(meta) = meta_guard
            .get(&scoped_key)
            .or_else(|| meta_guard.get(profile_id))
            && now >= meta.last_cooldown_until
        {
            return Some(meta.last_cooldown_until);
        }
        let guard = match self.entries.read() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        for key in [scoped_key.as_str(), profile_id] {
            if let Some(ProfileHealthState::QuotaCooldown { cooldown_until, .. }) = guard.get(key)
                && now >= *cooldown_until
            {
                return Some(*cooldown_until);
            }
        }
        None
    }

    /// Persists a shared per-machine quota cooldown for `profile_id`.
    pub fn set_quota_cooldown(
        &self,
        profile_id: &str,
        cooldown_until: DateTime<Utc>,
        reason: String,
        now: DateTime<Utc>,
    ) -> EdgeResult<()> {
        let state = ProfileHealthState::QuotaCooldown {
            cooldown_until,
            reason,
            recorded_at: now,
        };
        self.upsert_state(profile_id, state)
    }

    /// Persists a dual-granularity `(profile_id, model)` quota cooldown with 10-minute recurrence
    /// anti-oscillation doubling (capped at 7 days).
    pub fn set_quota_cooldown_with_recurrence(
        &self,
        profile_id: &str,
        model: Option<&str>,
        base_cooldown_until: DateTime<Utc>,
        reason: String,
        now: DateTime<Utc>,
    ) -> EdgeResult<DateTime<Utc>> {
        let key = profile_model_key(profile_id, model);
        let base_secs = (base_cooldown_until - now)
            .num_seconds()
            .clamp(1, MAX_COOLDOWN_SECS);

        let mut guard = self.write_lock()?;
        let mut meta_guard = self.meta_write_lock()?;

        let prev_meta = meta_guard.get(&key).cloned();
        let (effective_secs, recurrence_count) = match &prev_meta {
            Some(prev)
                if now >= prev.last_cooldown_until
                    && (now - prev.last_cooldown_until).num_seconds()
                        <= RECURRENCE_DOUBLING_WINDOW_SECS =>
            {
                let doubled = prev
                    .last_cooldown_secs
                    .max(base_secs)
                    .saturating_mul(2)
                    .min(MAX_COOLDOWN_SECS);
                (doubled, prev.recurrence_count.saturating_add(1))
            }
            _ => (base_secs, 1),
        };

        let cooldown_until = now + Duration::seconds(effective_secs);
        let state = ProfileHealthState::QuotaCooldown {
            cooldown_until,
            reason,
            recorded_at: now,
        };
        let next_meta = CooldownMeta {
            last_cooldown_secs: effective_secs,
            last_cooldown_until: cooldown_until,
            recurrence_count,
            last_recorded_at: now,
        };

        let prev_state = guard.insert(key.clone(), state);
        meta_guard.insert(key.clone(), next_meta);

        if let Err(err) = self.persist_locked(&guard, &meta_guard) {
            match prev_state {
                Some(old) => {
                    guard.insert(key.clone(), old);
                }
                None => {
                    guard.remove(&key);
                }
            }
            match prev_meta {
                Some(old) => {
                    meta_guard.insert(key, old);
                }
                None => {
                    meta_guard.remove(&key);
                }
            }
            return Err(err);
        }
        Ok(cooldown_until)
    }

    /// Clears `QuotaCooldown` entries recorded at or after `since` (used after offline recovery).
    pub fn clear_recent_cooldowns(&self, since: DateTime<Utc>) -> EdgeResult<usize> {
        let mut guard = self.write_lock()?;
        let mut meta_guard = self.meta_write_lock()?;
        let to_remove: Vec<(String, ProfileHealthState)> = guard
            .iter()
            .filter_map(|(id, st)| match st {
                ProfileHealthState::QuotaCooldown { recorded_at, .. } if *recorded_at >= since => {
                    Some((id.clone(), st.clone()))
                }
                _ => None,
            })
            .collect();
        if to_remove.is_empty() {
            return Ok(0);
        }
        let mut removed_meta = Vec::new();
        for (id, _) in &to_remove {
            guard.remove(id);
            if let Some(m) = meta_guard.remove(id) {
                removed_meta.push((id.clone(), m));
            }
        }
        if let Err(err) = self.persist_locked(&guard, &meta_guard) {
            for (id, st) in to_remove {
                guard.insert(id, st);
            }
            for (id, m) in removed_meta {
                meta_guard.insert(id, m);
            }
            return Err(err);
        }
        Ok(to_remove.len())
    }

    /// Persists an `AuthBlocked` marker for `profile_id` until manually cleared or repaired.
    pub fn set_auth_blocked(
        &self,
        profile_id: &str,
        code: String,
        remediation: String,
        since: DateTime<Utc>,
    ) -> EdgeResult<()> {
        let state = ProfileHealthState::AuthBlocked {
            code,
            remediation,
            since,
        };
        self.upsert_state(profile_id, state)
    }

    /// Clears any recorded cooldown or auth block for `profile_id` (including `(profile_id, model)` keys).
    ///
    /// Returns `Ok(true)` if an entry existed and was removed, `Ok(false)` otherwise.
    pub fn clear_profile_health(&self, profile_id: &str) -> EdgeResult<bool> {
        let prefix = format!("{profile_id}::");
        let mut guard = self.write_lock()?;
        let mut meta_guard = self.meta_write_lock()?;

        let keys: Vec<String> = guard
            .keys()
            .filter(|k| k.as_str() == profile_id || k.starts_with(&prefix))
            .cloned()
            .collect();
        let meta_keys: Vec<String> = meta_guard
            .keys()
            .filter(|k| k.as_str() == profile_id || k.starts_with(&prefix))
            .cloned()
            .collect();
        if keys.is_empty() && meta_keys.is_empty() {
            return Ok(false);
        }

        let mut removed_states = Vec::new();
        for k in &keys {
            if let Some(st) = guard.remove(k) {
                removed_states.push((k.clone(), st));
            }
        }
        let mut removed_meta = Vec::new();
        for k in &meta_keys {
            if let Some(m) = meta_guard.remove(k) {
                removed_meta.push((k.clone(), m));
            }
        }
        if let Err(err) = self.persist_locked(&guard, &meta_guard) {
            for (k, st) in removed_states {
                guard.insert(k, st);
            }
            for (k, m) in removed_meta {
                meta_guard.insert(k, m);
            }
            return Err(err);
        }
        Ok(!removed_states.is_empty() || !removed_meta.is_empty())
    }

    /// Removes expired quota cooldown entries from memory and disk, returning how many were pruned.
    pub fn prune_expired(&self, now: DateTime<Utc>) -> EdgeResult<usize> {
        let mut guard = self.write_lock()?;
        let meta_guard = self.meta_write_lock()?;
        let expired: Vec<(String, ProfileHealthState)> = guard
            .iter()
            .filter_map(|(id, st)| match st {
                ProfileHealthState::QuotaCooldown { cooldown_until, .. }
                    if now >= *cooldown_until =>
                {
                    Some((id.clone(), st.clone()))
                }
                _ => None,
            })
            .collect();

        if expired.is_empty() {
            return Ok(0);
        }

        for (id, _) in &expired {
            guard.remove(id);
        }
        if let Err(err) = self.persist_locked(&guard, &meta_guard) {
            for (id, st) in expired {
                guard.insert(id, st);
            }
            return Err(err);
        }
        Ok(expired.len())
    }

    fn upsert_state(&self, profile_id: &str, state: ProfileHealthState) -> EdgeResult<()> {
        let mut guard = self.write_lock()?;
        let meta_guard = self.meta_write_lock()?;
        let previous = guard.insert(profile_id.to_string(), state);
        if let Err(err) = self.persist_locked(&guard, &meta_guard) {
            match previous {
                Some(old) => {
                    guard.insert(profile_id.to_string(), old);
                }
                None => {
                    guard.remove(profile_id);
                }
            }
            return Err(err);
        }
        Ok(())
    }

    fn persist_locked(
        &self,
        map: &BTreeMap<String, ProfileHealthState>,
        meta: &BTreeMap<String, CooldownMeta>,
    ) -> EdgeResult<()> {
        let payload = PersistedCooldowns {
            version: FALLBACK_COOLDOWNS_SCHEMA_VERSION,
            profiles: map.clone(),
            meta: meta.clone(),
        };
        let json = serde_json::to_vec_pretty(&payload)?;
        atomic_write_private_file(&self.file_path, &json)
    }

    fn write_lock(
        &self,
    ) -> EdgeResult<std::sync::RwLockWriteGuard<'_, BTreeMap<String, ProfileHealthState>>> {
        self.entries.write().map_err(|_| EdgeError::Harness {
            code: "FALLBACK_LOCK_POISONED",
            message: "fallback cooldown store lock poisoned".to_string(),
        })
    }

    fn meta_write_lock(
        &self,
    ) -> EdgeResult<std::sync::RwLockWriteGuard<'_, BTreeMap<String, CooldownMeta>>> {
        self.meta.write().map_err(|_| EdgeError::Harness {
            code: "FALLBACK_LOCK_POISONED",
            message: "fallback cooldown meta lock poisoned".to_string(),
        })
    }
}

/// Priority-ordered cross-agent / cross-account fallback router backed by [`CooldownStore`].
pub struct FallbackRouter {
    profiles: Vec<FallbackProfile>,
    store: Arc<CooldownStore>,
    policy: FallbackPolicy,
}

impl FallbackRouter {
    /// Creates a router from a list of profiles, shared cooldown store, and policy.
    ///
    /// Profiles are deterministically sorted by `(priority, id)` ascending.
    pub fn new(
        mut profiles: Vec<FallbackProfile>,
        store: Arc<CooldownStore>,
        policy: FallbackPolicy,
    ) -> Self {
        profiles.sort_by(|a, b| a.priority.cmp(&b.priority).then_with(|| a.id.cmp(&b.id)));
        Self {
            profiles,
            store,
            policy,
        }
    }

    /// Opens a [`CooldownStore`] under `data_dir` and creates a router around it.
    pub fn open(
        data_dir: impl AsRef<Path>,
        profiles: Vec<FallbackProfile>,
        policy: FallbackPolicy,
    ) -> EdgeResult<Self> {
        let store = Arc::new(CooldownStore::open(data_dir)?);
        Ok(Self::new(profiles, store, policy))
    }

    /// Returns the underlying shared [`CooldownStore`].
    pub fn store(&self) -> &Arc<CooldownStore> {
        &self.store
    }

    /// Returns the priority-sorted profiles configured on this router.
    pub fn profiles(&self) -> &[FallbackProfile] {
        &self.profiles
    }

    /// Returns the active [`FallbackPolicy`].
    pub fn policy(&self) -> &FallbackPolicy {
        &self.policy
    }

    /// Selects the highest-priority enabled and currently healthy profile at `now`.
    ///
    /// Automatically switches back to a higher-priority profile as soon as its quota cooldown
    /// has expired (`now >= cooldown_until`).
    pub fn select_primary(&self, now: DateTime<Utc>) -> Option<FallbackProfile> {
        self.profiles
            .iter()
            .find(|p| p.enabled && self.store.is_available_for(&p.id, p.model.as_deref(), now))
            .cloned()
    }

    /// Records a failure on `profile_id` and returns the routing decision (`RetrySame`,
    /// `HandoffTo`, or `Exhausted`).
    pub fn record_failure(
        &self,
        profile_id: &str,
        class: FailureClass,
        attempt: u32,
        ctx: &HandoffContext,
        now: DateTime<Utc>,
    ) -> EdgeResult<FallbackDecision> {
        let mut updated_ctx = ctx.clone();
        let profile_meta = self.profiles.iter().find(|p| p.id == profile_id);
        let engine = profile_meta
            .map(|p| p.engine.clone())
            .unwrap_or_else(|| "unknown".to_string());
        let model = profile_meta.and_then(|p| p.model.clone());

        let already_recorded = updated_ctx.attempt_history.last().is_some_and(|last| {
            last.profile_id == profile_id && last.attempt == attempt && last.occurred_at == now
        });
        if !already_recorded {
            updated_ctx.attempt_history.push(FallbackAttemptRecord {
                profile_id: profile_id.to_string(),
                engine,
                model: model.clone(),
                attempt,
                failure: class.clone(),
                occurred_at: now,
            });
        }

        let mut tried_ids: HashSet<String> = updated_ctx
            .attempt_history
            .iter()
            .map(|rec| rec.profile_id.clone())
            .collect();
        tried_ids.insert(profile_id.to_string());

        match class {
            FailureClass::QuotaExhausted { reset_at, reason } => {
                let default_secs =
                    i64::try_from(self.policy.default_quota_cooldown_secs).unwrap_or(i64::MAX);
                let base_cooldown_until = reset_at
                    .filter(|ts| *ts > now)
                    .unwrap_or_else(|| now + Duration::seconds(default_secs));

                let cooldown_until = self.store.set_quota_cooldown_with_recurrence(
                    profile_id,
                    model.as_deref(),
                    base_cooldown_until,
                    reason.clone(),
                    now,
                )?;

                let skipped_reason = format!(
                    "quota exhausted on '{profile_id}' (cooldown until {}): {reason}",
                    cooldown_until.to_rfc3339()
                );

                if let Some(next_profile) = self.select_next_candidate(&tried_ids, now) {
                    Ok(FallbackDecision::HandoffTo {
                        next_profile,
                        handoff_prompt: updated_ctx.render_handoff_prompt(),
                        recorded_global_cooldown: true,
                        skipped_reason,
                    })
                } else {
                    let remediation_hints =
                        self.collect_remediation_hints(&updated_ctx.attempt_history, now);
                    Ok(FallbackDecision::Exhausted {
                        attempts: updated_ctx.attempt_history,
                        remediation_hints,
                    })
                }
            }
            FailureClass::TransientOverload {
                retry_after_ms,
                http_status,
                reason,
            } => {
                if attempt < self.policy.max_transient_retries {
                    let backoff_ms = compute_transient_backoff_ms(
                        self.policy.base_backoff_ms,
                        self.policy.max_backoff_ms,
                        attempt,
                        retry_after_ms,
                    );
                    return Ok(FallbackDecision::RetrySame {
                        profile_id: profile_id.to_string(),
                        backoff_ms,
                        attempt: attempt.saturating_add(1),
                    });
                }

                // Temporary handoff for this turn ONLY — do NOT pollute global cooldown store.
                let status_label = http_status
                    .map(|s| format!(" (HTTP {s})"))
                    .unwrap_or_default();
                let skipped_reason = format!(
                    "transient overload on '{profile_id}'{status_label} after {attempt} retries: {reason}"
                );

                if let Some(next_profile) = self.select_next_candidate(&tried_ids, now) {
                    Ok(FallbackDecision::HandoffTo {
                        next_profile,
                        handoff_prompt: updated_ctx.render_handoff_prompt(),
                        recorded_global_cooldown: false,
                        skipped_reason,
                    })
                } else {
                    let remediation_hints =
                        self.collect_remediation_hints(&updated_ctx.attempt_history, now);
                    Ok(FallbackDecision::Exhausted {
                        attempts: updated_ctx.attempt_history,
                        remediation_hints,
                    })
                }
            }
            FailureClass::AuthOrConfigError { code, remediation } => {
                self.store
                    .set_auth_blocked(profile_id, code.clone(), remediation.clone(), now)?;

                let skipped_reason =
                    format!("auth/config error ({code}) on '{profile_id}': {remediation}");

                if let Some(next_profile) = self.select_next_candidate(&tried_ids, now) {
                    Ok(FallbackDecision::HandoffTo {
                        next_profile,
                        handoff_prompt: updated_ctx.render_handoff_prompt(),
                        recorded_global_cooldown: false,
                        skipped_reason,
                    })
                } else {
                    let remediation_hints =
                        self.collect_remediation_hints(&updated_ctx.attempt_history, now);
                    Ok(FallbackDecision::Exhausted {
                        attempts: updated_ctx.attempt_history,
                        remediation_hints,
                    })
                }
            }
            FailureClass::Fatal { .. } => {
                let remediation_hints =
                    self.collect_remediation_hints(&updated_ctx.attempt_history, now);
                Ok(FallbackDecision::Exhausted {
                    attempts: updated_ctx.attempt_history,
                    remediation_hints,
                })
            }
        }
    }

    /// Marks `profile_id` as healthy after a successful turn, clearing any stale cooldown/block.
    pub fn record_success(&self, profile_id: &str) -> EdgeResult<()> {
        let _ = self.store.clear_profile_health(profile_id)?;
        Ok(())
    }

    /// Clears false cooldowns recorded within 30 minutes of offline detection and selects the
    /// highest-priority available profile from the top of the chain.
    pub fn handle_offline_recovery(
        &self,
        offline_detected_at: DateTime<Utc>,
        recovered_at: DateTime<Utc>,
    ) -> EdgeResult<Option<FallbackProfile>> {
        let cutoff = offline_detected_at - Duration::seconds(OFFLINE_FALSE_COOLDOWN_WINDOW_SECS);
        let _ = self.store.clear_recent_cooldowns(cutoff)?;
        Ok(self.select_primary(recovered_at))
    }

    /// Returns a point-in-time health snapshot for every configured profile in priority order.
    pub fn status_snapshot(&self, now: DateTime<Utc>) -> Vec<ProfileHealthSnapshot> {
        self.profiles
            .iter()
            .map(|profile| {
                let health =
                    self.store
                        .effective_health_for(&profile.id, profile.model.as_deref(), now);
                let cooldown_remaining_secs = match &health {
                    ProfileHealthState::QuotaCooldown { cooldown_until, .. } => {
                        Some((*cooldown_until - now).num_seconds().max(0))
                    }
                    _ => None,
                };
                let is_available = profile.enabled && matches!(health, ProfileHealthState::Healthy);
                let recovered_at = if is_available {
                    self.store
                        .recovery_info(&profile.id, profile.model.as_deref(), now)
                } else {
                    None
                };
                ProfileHealthSnapshot {
                    profile: profile.clone(),
                    health,
                    is_available,
                    cooldown_remaining_secs,
                    recovered: recovered_at.is_some(),
                    recovered_at,
                }
            })
            .collect()
    }

    /// Clears any recorded cooldown or `AuthBlocked` state for `profile_id`.
    pub fn clear_profile_health(&self, profile_id: &str) -> EdgeResult<bool> {
        self.store.clear_profile_health(profile_id)
    }

    fn select_next_candidate(
        &self,
        tried_ids: &HashSet<String>,
        now: DateTime<Utc>,
    ) -> Option<FallbackProfile> {
        self.profiles
            .iter()
            .find(|p| {
                p.enabled
                    && !tried_ids.contains(&p.id)
                    && self.store.is_available_for(&p.id, p.model.as_deref(), now)
            })
            .cloned()
    }

    fn collect_remediation_hints(
        &self,
        attempts: &[FallbackAttemptRecord],
        now: DateTime<Utc>,
    ) -> Vec<String> {
        let mut hints = Vec::new();
        let mut seen = HashSet::new();
        let mut push_unique = |hint: String| {
            if seen.insert(hint.clone()) {
                hints.push(hint);
            }
        };

        for rec in attempts {
            match &rec.failure {
                FailureClass::AuthOrConfigError { code, remediation } => {
                    push_unique(format!(
                        "Profile '{}' ({code}): {remediation}",
                        rec.profile_id
                    ));
                }
                FailureClass::QuotaExhausted { reset_at, reason } => {
                    if let Some(ts) = reset_at {
                        push_unique(format!(
                            "Profile '{}' quota exhausted (resets at {}): {reason}",
                            rec.profile_id,
                            ts.to_rfc3339()
                        ));
                    } else {
                        push_unique(format!(
                            "Profile '{}' quota exhausted: {reason}",
                            rec.profile_id
                        ));
                    }
                }
                FailureClass::TransientOverload {
                    http_status,
                    reason,
                    ..
                } => {
                    let status_label = http_status
                        .map(|s| format!(" (HTTP {s})"))
                        .unwrap_or_default();
                    push_unique(format!(
                        "Profile '{}' experienced transient overload{status_label}; retry shortly: {reason}",
                        rec.profile_id
                    ));
                }
                FailureClass::Fatal { code, message } => {
                    push_unique(format!(
                        "Profile '{}' stopped with non-recoverable error ({code}): {message}",
                        rec.profile_id
                    ));
                }
            }
        }

        for profile in &self.profiles {
            if !profile.enabled {
                continue;
            }
            match self
                .store
                .effective_health_for(&profile.id, profile.model.as_deref(), now)
            {
                ProfileHealthState::AuthBlocked {
                    code, remediation, ..
                } => {
                    push_unique(format!("Profile '{}' ({code}): {remediation}", profile.id));
                }
                ProfileHealthState::QuotaCooldown { cooldown_until, .. } => {
                    push_unique(format!(
                        "Profile '{}' is in quota cooldown until {}",
                        profile.id,
                        cooldown_until.to_rfc3339()
                    ));
                }
                ProfileHealthState::Healthy => {}
            }
        }

        if hints.is_empty() {
            hints.push(
                "No enabled fallback profiles are available. Configure or enable at least one agent profile."
                    .to_string(),
            );
        }

        hints
    }
}

/// Detects quota / usage limit phrases embedded in streaming assistant text deltas.
pub fn detect_streaming_quota_or_limit_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    const PATTERNS: &[&str] = &[
        "usage limit",
        "rate limit exceeded",
        "quota exceeded",
        "credit balance is too low",
        "insufficient_quota",
        "hit your limit",
        "reached your limit",
        "5-hour limit",
        "weekly limit",
        "out of credits",
        "额度已用完",
        "配额已用尽",
    ];
    if PATTERNS.iter().any(|pat| lower.contains(pat)) {
        Some(trimmed.chars().take(240).collect())
    } else {
        None
    }
}

/// Fast TCP reachability probe (`<= 3s`) to distinguish local network outage from provider quota errors.
pub async fn probe_network_connectivity(timeout: std::time::Duration) -> bool {
    const PROBE_TARGETS: &[&str] = &["1.1.1.1:443", "8.8.8.8:443", "api.anthropic.com:443"];
    for target in PROBE_TARGETS {
        let probe = tokio::time::timeout(timeout, tokio::net::TcpStream::connect(target)).await;
        if matches!(probe, Ok(Ok(_))) {
            return true;
        }
    }
    false
}

/// Classifies a harness/provider failure into [`FailureClass`] using explicit error code,
/// optional HTTP status, and error message text.
///
/// Relative `retry-after` durations are anchored to `now`.
pub fn classify_failure(
    code: Option<&str>,
    http_status: Option<u16>,
    message: &str,
    now: DateTime<Utc>,
) -> FailureClass {
    let trimmed_msg = message.trim();
    let msg_lower = trimmed_msg.to_ascii_lowercase();
    let code_upper = code
        .map(|c| c.trim().to_ascii_uppercase())
        .filter(|c| !c.is_empty());
    let detected_status = http_status.or_else(|| extract_http_status(&msg_lower));

    // 1. Explicit auth / config error codes take highest precedence.
    if let Some(ref c) = code_upper
        && let Some(remediation) = auth_remediation_for_code(c)
    {
        return FailureClass::AuthOrConfigError {
            code: c.clone(),
            remediation,
        };
    }

    // 2. Quota / credit / subscription window exhaustion (checked before generic HTTP 429
    //    because several providers return 429 with `insufficient_quota` or reset timestamps).
    if is_quota_exhausted(code_upper.as_deref(), detected_status, &msg_lower) {
        let reset_at = extract_reset_timestamp(trimmed_msg, &msg_lower, now);
        let reason = if trimmed_msg.is_empty() {
            code_upper
                .clone()
                .unwrap_or_else(|| "quota exhausted".to_string())
        } else {
            trimmed_msg.to_string()
        };
        return FailureClass::QuotaExhausted { reset_at, reason };
    }

    // 3. Auth / config errors inferred from HTTP 401/403 or message signals.
    if let Some((auth_code, remediation)) =
        detect_auth_or_config_error(code_upper.as_deref(), detected_status, &msg_lower)
    {
        return FailureClass::AuthOrConfigError {
            code: auth_code,
            remediation,
        };
    }

    // 4. Transient overloads: HTTP 429/408/5xx/529, timeouts, connection resets.
    if is_transient_overload(code_upper.as_deref(), detected_status, &msg_lower) {
        let retry_after_ms = extract_retry_after_ms(trimmed_msg, &msg_lower, now);
        let reason = if trimmed_msg.is_empty() {
            code_upper
                .clone()
                .unwrap_or_else(|| "transient upstream overload".to_string())
        } else {
            trimmed_msg.to_string()
        };
        return FailureClass::TransientOverload {
            retry_after_ms,
            http_status: detected_status,
            reason,
        };
    }

    // 5. Fallback to non-recoverable fatal error.
    FailureClass::Fatal {
        code: code_upper.unwrap_or_else(|| "FATAL_ERROR".to_string()),
        message: if trimmed_msg.is_empty() {
            "unclassified fatal error".to_string()
        } else {
            trimmed_msg.to_string()
        },
    }
}

/// Convenience wrapper classifying an [`EdgeError`] directly into a [`FailureClass`].
pub fn classify_edge_error(err: &EdgeError, now: DateTime<Utc>) -> FailureClass {
    match err {
        EdgeError::Auth(msg) => classify_failure(Some("AUTH_ERROR"), Some(401), msg, now),
        EdgeError::InvalidConfig(msg) => classify_failure(Some("INVALID_CONFIG"), None, msg, now),
        EdgeError::Timeout(msg) => classify_failure(Some("TIMEOUT"), Some(504), msg, now),
        EdgeError::Harness { code, message } => classify_failure(Some(code), None, message, now),
        EdgeError::TaskExecutor { code, message } => {
            classify_failure(Some(code), None, message, now)
        }
        EdgeError::Io(io_err) => {
            let msg = io_err.to_string();
            classify_failure(None, None, &msg, now)
        }
        other => {
            let msg = other.to_string();
            classify_failure(None, None, &msg, now)
        }
    }
}

fn compute_transient_backoff_ms(
    base_ms: u64,
    max_backoff_ms: u64,
    attempt: u32,
    retry_after_ms: Option<u64>,
) -> u64 {
    let shift = attempt.min(63);
    let multiplier = 1u64.checked_shl(shift).unwrap_or(u64::MAX);
    let exp_backoff = base_ms.saturating_mul(multiplier);
    let bounded = match retry_after_ms {
        Some(hint) => exp_backoff.max(hint),
        None => exp_backoff,
    };
    bounded.min(max_backoff_ms)
}

fn auth_remediation_for_code(code_upper: &str) -> Option<String> {
    match code_upper {
        "BINARY_NOT_FOUND" => Some(
            "Install the required agent CLI binary or update PATH in FDBase settings.".to_string(),
        ),
        "CLAUDE_BYOK_REQUIRED" => {
            Some("Configure a valid Anthropic API key (BYOK) or sign in to Claude CLI.".to_string())
        }
        "PERMISSION_DENIED" | "FOLDER_UNTRUSTED" => Some(
            "Grant the required filesystem or workspace permission for this agent profile."
                .to_string(),
        ),
        "INVALID_API_KEY" => Some(
            "Replace the invalid API key in FDBase credentials or environment settings."
                .to_string(),
        ),
        "AUTH_EXPIRED" | "LOGIN_EXPIRED" | "AUTH_ERROR" | "UNAUTHORIZED" => Some(
            "Re-authenticate this agent profile (CLI login or refresh API credentials)."
                .to_string(),
        ),
        "FORBIDDEN" => Some(
            "Verify account entitlement, organization access, and model permissions.".to_string(),
        ),
        "INVALID_CONFIG" => Some(
            "Review and fix the profile configuration (engine, model, or billing mode)."
                .to_string(),
        ),
        _ => None,
    }
}

fn is_quota_exhausted(code_upper: Option<&str>, http_status: Option<u16>, msg_lower: &str) -> bool {
    if matches!(
        code_upper,
        Some(
            "QUOTA_EXHAUSTED"
                | "INSUFFICIENT_QUOTA"
                | "CREDIT_DEPLETED"
                | "BILLING_HARD_LIMIT"
                | "USAGE_LIMIT_REACHED"
                | "SUBSCRIPTION_LIMIT"
        )
    ) {
        return true;
    }

    if http_status == Some(402) {
        return true;
    }

    const QUOTA_PATTERNS: &[&str] = &[
        "quota_exhausted",
        "insufficient_quota",
        "quota exceeded",
        "exceeded your current quota",
        "quota exhausted",
        "out of quota",
        "credit balance is too low",
        "credits depleted",
        "credit depleted",
        "out of credits",
        "insufficient credits",
        "billing hard limit",
        "spend limit reached",
        "usage limit reached",
        "reached your usage limit",
        "usage limit",
        "hit your limit",
        "reached your limit",
        "subscription limit",
        "plan limit",
        "5-hour limit",
        "weekly limit",
        "session limit reached",
        "limit resets",
        "resets at",
        "quota resets",
        "额度已用完",
        "配额已用尽",
    ];

    QUOTA_PATTERNS.iter().any(|pat| msg_lower.contains(pat))
}

fn detect_auth_or_config_error(
    code_upper: Option<&str>,
    http_status: Option<u16>,
    msg_lower: &str,
) -> Option<(String, String)> {
    if msg_lower.contains("claude_byok_required") || msg_lower.contains("byok required") {
        return Some((
            "CLAUDE_BYOK_REQUIRED".to_string(),
            "Configure a valid Anthropic API key (BYOK) or sign in to Claude CLI.".to_string(),
        ));
    }

    if msg_lower.contains("binary_not_found")
        || msg_lower.contains("binary not found")
        || msg_lower.contains("command not found")
        || msg_lower.contains("executable file not found")
        || msg_lower.contains("enoent")
    {
        return Some((
            "BINARY_NOT_FOUND".to_string(),
            "Install the required agent CLI binary or update PATH in FDBase settings.".to_string(),
        ));
    }

    if msg_lower.contains("permission_denied") || msg_lower.contains("permission denied") {
        return Some((
            "PERMISSION_DENIED".to_string(),
            "Grant the required filesystem or workspace permission for this agent profile."
                .to_string(),
        ));
    }

    if msg_lower.contains("invalid api key")
        || msg_lower.contains("incorrect api key")
        || msg_lower.contains("invalid_api_key")
        || msg_lower.contains("api key not valid")
        || msg_lower.contains("api_key_invalid")
    {
        return Some((
            "INVALID_API_KEY".to_string(),
            "Replace the invalid API key in FDBase credentials or environment settings."
                .to_string(),
        ));
    }

    if msg_lower.contains("expired login")
        || msg_lower.contains("login expired")
        || msg_lower.contains("session expired")
        || msg_lower.contains("token expired")
        || msg_lower.contains("not logged in")
        || msg_lower.contains("please log in")
        || msg_lower.contains("authentication failed")
    {
        return Some((
            "AUTH_EXPIRED".to_string(),
            "Re-authenticate this agent profile (CLI login or refresh API credentials)."
                .to_string(),
        ));
    }

    if http_status == Some(401) || msg_lower.contains("unauthorized") {
        return Some((
            code_upper.unwrap_or("HTTP_401").to_string(),
            "Re-authenticate this agent profile or verify its API credentials.".to_string(),
        ));
    }

    if http_status == Some(403)
        || msg_lower.contains("forbidden")
        || msg_lower.contains("access denied")
    {
        return Some((
            code_upper.unwrap_or("HTTP_403").to_string(),
            "Verify account entitlement, organization access, and model permissions.".to_string(),
        ));
    }

    None
}

fn is_transient_overload(
    code_upper: Option<&str>,
    http_status: Option<u16>,
    msg_lower: &str,
) -> bool {
    if matches!(
        code_upper,
        Some(
            "RATE_LIMITED"
                | "TRANSIENT_OVERLOAD"
                | "OVERLOADED"
                | "TIMEOUT"
                | "UPSTREAM_TIMEOUT"
                | "UPSTREAM_UNAVAILABLE"
                | "CONNECTION_RESET"
        )
    ) {
        return true;
    }

    if matches!(
        http_status,
        Some(408 | 429 | 500 | 502 | 503 | 504 | 520 | 522 | 524 | 529)
    ) {
        return true;
    }

    const TRANSIENT_PATTERNS: &[&str] = &[
        "too many requests",
        "rate limit",
        "rate_limit",
        "overloaded",
        "service unavailable",
        "temporarily unavailable",
        "bad gateway",
        "gateway timeout",
        "internal server error",
        "timed out",
        "timeout",
        "connection reset",
        "econnreset",
        "broken pipe",
        "connection refused",
        "unexpected eof",
        "try again later",
        "upstream connect error",
    ];

    TRANSIENT_PATTERNS.iter().any(|pat| msg_lower.contains(pat))
}

fn extract_http_status(msg_lower: &str) -> Option<u16> {
    static HTTP_STATUS_RE: OnceLock<Option<Regex>> = OnceLock::new();
    let re = HTTP_STATUS_RE
        .get_or_init(|| {
            Regex::new(r"\b(?:http(?:/\d(?:\.\d)?)?\s*|status(?:\s+code)?\s*[:=]?\s*|error\s+)([45]\d{2})\b")
                .ok()
        })
        .as_ref()?;

    if let Some(cap) = re.captures(msg_lower)
        && let Some(m) = cap.get(1)
        && let Ok(code) = m.as_str().parse::<u16>()
    {
        return Some(code);
    }

    // Fallback for bare well-known HTTP codes like "429 Too Many Requests" or "503 Service Unavailable".
    static BARE_STATUS_RE: OnceLock<Option<Regex>> = OnceLock::new();
    let bare = BARE_STATUS_RE
        .get_or_init(|| Regex::new(r"\b(401|402|403|408|429|500|502|503|504|529)\b").ok())
        .as_ref()?;
    bare.captures(msg_lower)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u16>().ok())
}

fn extract_iso8601_timestamp(raw: &str) -> Option<DateTime<Utc>> {
    static ISO_RE: OnceLock<Option<Regex>> = OnceLock::new();
    let re = ISO_RE
        .get_or_init(|| {
            Regex::new(
                r"\b\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})\b",
            )
            .ok()
        })
        .as_ref()?;

    let m = re.find(raw)?;
    let normalized = m.as_str().replace(' ', "T");
    DateTime::parse_from_rfc3339(&normalized)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
}

fn extract_retry_duration(msg_lower: &str) -> Option<Duration> {
    // Explicit milliseconds: `retry_after_ms=1500`, `retry after 250ms`
    static MS_RE: OnceLock<Option<Regex>> = OnceLock::new();
    if let Some(re) = MS_RE
        .get_or_init(|| {
            Regex::new(
                r"\b(?:retry[-_ ]after[-_ ]ms\s*[:=]?\s*(\d+)|(?:retry|try again|resets?)\s+(?:after|in)\s+(\d+)\s*(?:ms|milliseconds?))\b",
            )
            .ok()
        })
        .as_ref()
        && let Some(cap) = re.captures(msg_lower)
        && let Some(val) = cap.get(1).or_else(|| cap.get(2))
        && let Ok(ms) = val.as_str().parse::<i64>()
    {
        return Some(Duration::milliseconds(ms));
    }

    // `retry-after: 120`, `retry_after=60`, `retry after 30s`, `resets in 45m`, `try again in 2 hours`
    static UNIT_RE: OnceLock<Option<Regex>> = OnceLock::new();
    if let Some(re) = UNIT_RE
        .get_or_init(|| {
            Regex::new(
                r"\b(?:retry[-_ ]after\s*[:=]?\s*|try again in\s+|retry in\s+|resets?\s+in\s+)(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)?\b",
            )
            .ok()
        })
        .as_ref()
        && let Some(cap) = re.captures(msg_lower)
        && let Some(num_match) = cap.get(1)
        && let Ok(amount) = num_match.as_str().parse::<i64>()
    {
        let unit = cap.get(2).map(|u| u.as_str()).unwrap_or("s");
        let dur = match unit {
            "h" | "hr" | "hrs" | "hour" | "hours" => Duration::hours(amount),
            "m" | "min" | "mins" | "minute" | "minutes" => Duration::minutes(amount),
            _ => Duration::seconds(amount),
        };
        return Some(dur);
    }

    None
}

fn extract_reset_timestamp(
    raw: &str,
    msg_lower: &str,
    now: DateTime<Utc>,
) -> Option<DateTime<Utc>> {
    if let Some(ts) = extract_iso8601_timestamp(raw) {
        return Some(ts);
    }
    extract_retry_duration(msg_lower).map(|dur| now + dur)
}

fn extract_retry_after_ms(raw: &str, msg_lower: &str, now: DateTime<Utc>) -> Option<u64> {
    if let Some(dur) = extract_retry_duration(msg_lower) {
        let ms = dur.num_milliseconds();
        if ms > 0 {
            return u64::try_from(ms).ok();
        }
    }
    if let Some(ts) = extract_iso8601_timestamp(raw) {
        let delta_ms = (ts - now).num_milliseconds();
        if delta_ms > 0 {
            return u64::try_from(delta_ms).ok();
        }
    }
    None
}

fn ensure_private_dir(dir: &Path) -> EdgeResult<()> {
    let existed = dir.exists();
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    if !existed {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = existed;
    Ok(())
}

fn atomic_write_private_file(target: &Path, bytes: &[u8]) -> EdgeResult<()> {
    let parent = target.parent().ok_or_else(|| EdgeError::Harness {
        code: "INVALID_FALLBACK_STORE_PATH",
        message: format!(
            "fallback cooldown store path has no parent: {}",
            target.display()
        ),
    })?;
    ensure_private_dir(parent)?;

    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(FALLBACK_COOLDOWNS_FILENAME);
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}", Uuid::new_v4().simple()));

    let write_result = (|| -> EdgeResult<()> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)?
        };
        #[cfg(not(unix))]
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;

        file.write_all(bytes)?;
        file.sync_all()?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
        }
        drop(file);
        std::fs::rename(&tmp_path, target)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_profiles() -> Vec<FallbackProfile> {
        vec![
            FallbackProfile {
                id: "codex-work".to_string(),
                engine: "codex".to_string(),
                label: "Codex Work".to_string(),
                model: Some("gpt-5.2-codex".to_string()),
                billing_mode: Some("subscription".to_string()),
                priority: 1,
                enabled: true,
            },
            FallbackProfile {
                id: "claude-primary".to_string(),
                engine: "claude".to_string(),
                label: "Claude Primary".to_string(),
                model: Some("claude-sonnet-4".to_string()),
                billing_mode: Some("subscription".to_string()),
                priority: 0,
                enabled: true,
            },
            FallbackProfile {
                id: "claude-byok".to_string(),
                engine: "claude".to_string(),
                label: "Claude BYOK".to_string(),
                model: Some("claude-sonnet-4".to_string()),
                billing_mode: Some("byok".to_string()),
                priority: 2,
                enabled: true,
            },
            FallbackProfile {
                id: "disabled-backup".to_string(),
                engine: "gemini".to_string(),
                label: "Disabled Backup".to_string(),
                model: None,
                billing_mode: None,
                priority: 3,
                enabled: false,
            },
        ]
    }

    fn sample_handoff_context() -> HandoffContext {
        HandoffContext {
            thread_id: "thr_01abc".to_string(),
            original_prompt: "Implement the retry-aware fallback router and unit tests."
                .to_string(),
            conversation_summary: Some(
                "Reviewed ADR-0001 and agreed on 4 failure classes.".to_string(),
            ),
            worktree_path: Some("/tmp/wt-fallback".to_string()),
            last_diff_summary: Some("Modified fallback.rs (+120 -0)".to_string()),
            attempt_history: Vec::new(),
            handover_ledger: None,
        }
    }

    fn fixed_now() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-12-31T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    #[test]
    fn classifies_quota_exhausted_with_iso8601_and_retry_after() {
        let now = fixed_now();

        let iso_class = classify_failure(
            None,
            Some(429),
            "You hit your 5-hour limit; quota resets at 2026-12-31T15:30:00Z.",
            now,
        );
        match iso_class {
            FailureClass::QuotaExhausted { reset_at, reason } => {
                assert_eq!(
                    reset_at,
                    Some(
                        DateTime::parse_from_rfc3339("2026-12-31T15:30:00Z")
                            .unwrap()
                            .with_timezone(&Utc)
                    )
                );
                assert!(reason.contains("5-hour limit"));
            }
            other => panic!("expected QuotaExhausted, got {other:?}"),
        }

        let rel_class = classify_failure(
            Some("insufficient_quota"),
            Some(429),
            "Credits depleted, retry-after: 3600",
            now,
        );
        match rel_class {
            FailureClass::QuotaExhausted { reset_at, .. } => {
                assert_eq!(reset_at, Some(now + Duration::seconds(3600)));
            }
            other => panic!("expected QuotaExhausted, got {other:?}"),
        }

        let payment_class = classify_failure(None, Some(402), "Billing hard limit reached", now);
        assert!(matches!(
            payment_class,
            FailureClass::QuotaExhausted { reset_at: None, .. }
        ));
    }

    #[test]
    fn classifies_transient_overload_statuses_and_retry_hints() {
        let now = fixed_now();

        let rate_limited =
            classify_failure(None, Some(429), "Too Many Requests; retry-after: 12", now);
        assert_eq!(
            rate_limited,
            FailureClass::TransientOverload {
                retry_after_ms: Some(12_000),
                http_status: Some(429),
                reason: "Too Many Requests; retry-after: 12".to_string(),
            }
        );

        for status in [500u16, 502, 503, 504] {
            let class = classify_failure(None, Some(status), "upstream overloaded", now);
            assert!(
                matches!(
                    class,
                    FailureClass::TransientOverload {
                        http_status: Some(s),
                        ..
                    } if s == status
                ),
                "expected TransientOverload for HTTP {status}, got {class:?}"
            );
        }

        let conn_reset =
            classify_failure(None, None, "transport error: connection reset by peer", now);
        assert!(matches!(
            conn_reset,
            FailureClass::TransientOverload {
                retry_after_ms: None,
                http_status: None,
                ..
            }
        ));
    }

    #[test]
    fn classifies_auth_or_config_errors_and_fatal_errors() {
        let now = fixed_now();

        for (code, status, msg, expected_code) in [
            (
                None,
                Some(401),
                "Invalid API key provided",
                "INVALID_API_KEY",
            ),
            (None, Some(403), "Forbidden for this org", "HTTP_403"),
            (
                Some("BINARY_NOT_FOUND"),
                None,
                "claude not in PATH",
                "BINARY_NOT_FOUND",
            ),
            (
                Some("CLAUDE_BYOK_REQUIRED"),
                None,
                "BYOK required for headless mode",
                "CLAUDE_BYOK_REQUIRED",
            ),
            (
                Some("PERMISSION_DENIED"),
                None,
                "EACCES",
                "PERMISSION_DENIED",
            ),
            (
                None,
                None,
                "Session expired: please log in again",
                "AUTH_EXPIRED",
            ),
        ] {
            let class = classify_failure(code, status, msg, now);
            match class {
                FailureClass::AuthOrConfigError { code, remediation } => {
                    assert_eq!(code, expected_code);
                    assert!(!remediation.is_empty());
                }
                other => panic!("expected AuthOrConfigError for {msg}, got {other:?}"),
            }
        }

        let fatal = classify_failure(
            Some("USER_ABORTED"),
            Some(400),
            "User cancelled turn execution",
            now,
        );
        assert_eq!(
            fatal,
            FailureClass::Fatal {
                code: "USER_ABORTED".to_string(),
                message: "User cancelled turn execution".to_string(),
            }
        );
    }

    #[test]
    fn quota_cooldown_persists_0600_reloads_and_auto_switches_back_after_expiry() {
        let dir = tempdir().unwrap();
        let now = fixed_now();
        let reset_at = now + Duration::minutes(15);

        let router =
            FallbackRouter::open(dir.path(), sample_profiles(), FallbackPolicy::default()).unwrap();
        assert_eq!(
            router.select_primary(now).unwrap().id,
            "claude-primary",
            "priority 0 profile should be selected first"
        );

        let ctx = sample_handoff_context();
        let decision = router
            .record_failure(
                "claude-primary",
                FailureClass::QuotaExhausted {
                    reset_at: Some(reset_at),
                    reason: "5-hour subscription window exhausted".to_string(),
                },
                0,
                &ctx,
                now,
            )
            .unwrap();

        match decision {
            FallbackDecision::HandoffTo {
                next_profile,
                handoff_prompt,
                recorded_global_cooldown,
                skipped_reason,
            } => {
                assert_eq!(next_profile.id, "codex-work");
                assert!(recorded_global_cooldown);
                assert!(skipped_reason.contains("quota exhausted"));
                assert!(handoff_prompt.contains("thr_01abc"));
                assert!(handoff_prompt.contains("claude-primary"));
                assert!(handoff_prompt.contains(&ctx.original_prompt));
            }
            other => panic!("expected HandoffTo, got {other:?}"),
        }

        // Verify 0600 permissions on Unix
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(router.store().store_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(
                mode, 0o600,
                "fallback-cooldowns.json must have 0600 permissions"
            );
        }

        // Reload fresh router from disk — cooldown must still be active before reset_at
        let reloaded =
            FallbackRouter::open(dir.path(), sample_profiles(), FallbackPolicy::default()).unwrap();
        let mid_window = now + Duration::minutes(10);
        assert_eq!(
            reloaded.select_primary(mid_window).unwrap().id,
            "codex-work"
        );

        let snap_mid = reloaded.status_snapshot(mid_window);
        let primary_mid = snap_mid
            .iter()
            .find(|s| s.profile.id == "claude-primary")
            .unwrap();
        assert!(!primary_mid.is_available);
        assert_eq!(primary_mid.cooldown_remaining_secs, Some(300));

        // Once now >= reset_at, router automatically switches back to claude-primary
        assert_eq!(
            reloaded.select_primary(reset_at).unwrap().id,
            "claude-primary"
        );
        let snap_after = reloaded.status_snapshot(reset_at);
        let primary_after = snap_after
            .iter()
            .find(|s| s.profile.id == "claude-primary")
            .unwrap();
        assert!(primary_after.is_available);
        assert_eq!(primary_after.health, ProfileHealthState::Healthy);
        assert_eq!(primary_after.cooldown_remaining_secs, None);
    }

    #[test]
    fn transient_overload_backs_off_then_hands_off_without_global_cooldown() {
        let dir = tempdir().unwrap();
        let now = fixed_now();
        let policy = FallbackPolicy {
            default_quota_cooldown_secs: 1800,
            max_transient_retries: 2,
            base_backoff_ms: 500,
            max_backoff_ms: 1500,
        };
        let router = FallbackRouter::open(dir.path(), sample_profiles(), policy).unwrap();
        let ctx = sample_handoff_context();

        // attempt 0 -> RetrySame(500ms, attempt=1)
        let d0 = router
            .record_failure(
                "claude-primary",
                FailureClass::TransientOverload {
                    retry_after_ms: None,
                    http_status: Some(503),
                    reason: "service unavailable".to_string(),
                },
                0,
                &ctx,
                now,
            )
            .unwrap();
        assert_eq!(
            d0,
            FallbackDecision::RetrySame {
                profile_id: "claude-primary".to_string(),
                backoff_ms: 500,
                attempt: 1,
            }
        );

        // attempt 1 -> RetrySame(1000ms, attempt=2), capped at max_backoff_ms=1500 if retry_after is huge
        let d1 = router
            .record_failure(
                "claude-primary",
                FailureClass::TransientOverload {
                    retry_after_ms: Some(9_000),
                    http_status: Some(429),
                    reason: "rate limited".to_string(),
                },
                1,
                &ctx,
                now,
            )
            .unwrap();
        assert_eq!(
            d1,
            FallbackDecision::RetrySame {
                profile_id: "claude-primary".to_string(),
                backoff_ms: 1500,
                attempt: 2,
            }
        );

        // attempt 2 (>= max_transient_retries) -> temporary HandoffTo WITHOUT global cooldown
        let d2 = router
            .record_failure(
                "claude-primary",
                FailureClass::TransientOverload {
                    retry_after_ms: None,
                    http_status: Some(503),
                    reason: "still overloaded".to_string(),
                },
                2,
                &ctx,
                now,
            )
            .unwrap();
        match d2 {
            FallbackDecision::HandoffTo {
                next_profile,
                recorded_global_cooldown,
                ..
            } => {
                assert_eq!(next_profile.id, "codex-work");
                assert!(!recorded_global_cooldown);
            }
            other => panic!("expected temporary HandoffTo, got {other:?}"),
        }

        // Primary profile remains globally healthy for the next turn
        assert_eq!(
            router.select_primary(now).unwrap().id,
            "claude-primary",
            "transient overload must not pollute global cooldown store"
        );
    }

    #[test]
    fn auth_error_blocks_profile_skips_immediately_and_recovers_on_manual_clear() {
        let dir = tempdir().unwrap();
        let now = fixed_now();
        let router =
            FallbackRouter::open(dir.path(), sample_profiles(), FallbackPolicy::default()).unwrap();
        let ctx = sample_handoff_context();

        let decision = router
            .record_failure(
                "claude-primary",
                FailureClass::AuthOrConfigError {
                    code: "CLAUDE_BYOK_REQUIRED".to_string(),
                    remediation: "Configure Anthropic API key.".to_string(),
                },
                0,
                &ctx,
                now,
            )
            .unwrap();

        match decision {
            FallbackDecision::HandoffTo {
                next_profile,
                recorded_global_cooldown,
                skipped_reason,
                ..
            } => {
                assert_eq!(next_profile.id, "codex-work");
                assert!(!recorded_global_cooldown);
                assert!(skipped_reason.contains("CLAUDE_BYOK_REQUIRED"));
            }
            other => panic!("expected HandoffTo, got {other:?}"),
        }

        // AuthBlocked does NOT auto-expire even hours later
        let much_later = now + Duration::hours(24);
        assert_eq!(router.select_primary(much_later).unwrap().id, "codex-work");

        // Reloading from disk preserves AuthBlocked
        let reloaded =
            FallbackRouter::open(dir.path(), sample_profiles(), FallbackPolicy::default()).unwrap();
        assert_eq!(
            reloaded.select_primary(much_later).unwrap().id,
            "codex-work"
        );

        // Manual clear restores claude-primary
        assert!(reloaded.clear_profile_health("claude-primary").unwrap());
        assert!(!reloaded.clear_profile_health("claude-primary").unwrap());
        assert_eq!(
            reloaded.select_primary(much_later).unwrap().id,
            "claude-primary"
        );
    }

    #[test]
    fn exhausted_chain_reports_all_attempts_and_remediation_hints() {
        let dir = tempdir().unwrap();
        let now = fixed_now();
        let two_profiles = vec![
            FallbackProfile {
                id: "p1".to_string(),
                engine: "claude".to_string(),
                label: "P1".to_string(),
                model: Some("sonnet".to_string()),
                billing_mode: Some("subscription".to_string()),
                priority: 0,
                enabled: true,
            },
            FallbackProfile {
                id: "p2".to_string(),
                engine: "codex".to_string(),
                label: "P2".to_string(),
                model: Some("codex".to_string()),
                billing_mode: Some("byok".to_string()),
                priority: 1,
                enabled: true,
            },
        ];

        let router =
            FallbackRouter::open(dir.path(), two_profiles, FallbackPolicy::default()).unwrap();
        let mut ctx = sample_handoff_context();

        // Fail p1 with quota exhausted -> handoff to p2
        let f1 = FailureClass::QuotaExhausted {
            reset_at: Some(now + Duration::minutes(30)),
            reason: "quota reached".to_string(),
        };
        let d1 = router
            .record_failure("p1", f1.clone(), 0, &ctx, now)
            .unwrap();
        assert!(matches!(d1, FallbackDecision::HandoffTo { .. }));

        // Record p1 attempt into turn context before trying p2
        ctx.attempt_history.push(FallbackAttemptRecord {
            profile_id: "p1".to_string(),
            engine: "claude".to_string(),
            model: Some("sonnet".to_string()),
            attempt: 0,
            failure: f1,
            occurred_at: now,
        });

        // Fail p2 with auth error -> chain exhausted
        let f2 = FailureClass::AuthOrConfigError {
            code: "INVALID_API_KEY".to_string(),
            remediation: "Rotate OpenAI API key.".to_string(),
        };
        let d2 = router
            .record_failure("p2", f2, 0, &ctx, now + Duration::seconds(5))
            .unwrap();

        match d2 {
            FallbackDecision::Exhausted {
                attempts,
                remediation_hints,
            } => {
                assert_eq!(attempts.len(), 2);
                assert_eq!(attempts[0].profile_id, "p1");
                assert_eq!(attempts[1].profile_id, "p2");
                assert!(remediation_hints.iter().any(|h| h.contains("p1")));
                assert!(
                    remediation_hints
                        .iter()
                        .any(|h| h.contains("Rotate OpenAI API key."))
                );
            }
            other => panic!("expected Exhausted, got {other:?}"),
        }

        // record_success on p2 clears its block and makes it selectable again
        router.record_success("p2").unwrap();
        assert_eq!(
            router
                .select_primary(now + Duration::seconds(10))
                .unwrap()
                .id,
            "p2"
        );
    }

    #[test]
    fn handoff_prompt_preserves_all_context_sections() {
        let mut ctx = sample_handoff_context();
        ctx.attempt_history.push(FallbackAttemptRecord {
            profile_id: "claude-primary".to_string(),
            engine: "claude".to_string(),
            model: Some("claude-sonnet-4".to_string()),
            attempt: 0,
            failure: FailureClass::QuotaExhausted {
                reset_at: Some(fixed_now() + Duration::hours(1)),
                reason: "usage limit reached".to_string(),
            },
            occurred_at: fixed_now(),
        });

        let prompt = ctx.render_handoff_prompt();
        assert!(prompt.contains("Thread ID: thr_01abc"));
        assert!(prompt.contains("Worktree: /tmp/wt-fallback"));
        assert!(prompt.contains("Reviewed ADR-0001"));
        assert!(prompt.contains("Modified fallback.rs (+120 -0)"));
        assert!(prompt.contains("profile=claude-primary (claude/claude-sonnet-4)"));
        assert!(prompt.contains("usage limit reached"));
        assert!(prompt.contains(&ctx.original_prompt));
    }

    #[test]
    fn runtime_quota_error_auto_switches_to_backup_with_handover_ledger() {
        let dir = tempfile::tempdir().unwrap();
        let router =
            FallbackRouter::open(dir.path(), sample_profiles(), FallbackPolicy::default()).unwrap();
        let now = fixed_now();

        let matched = detect_streaming_quota_or_limit_text(
            "You've reached your usage limit for this 5-hour window. Please try again later.",
        );
        assert!(matched.is_some());

        let mut ledger = HandoverLedger::default();
        for i in 0..12 {
            ledger.record_modified_file(&format!("src/file_{i}.rs"));
        }
        ledger.record_command("cargo test", true, Some("assertion failed: expected 1"));
        ledger.record_command("cargo test", true, Some("assertion failed: expected 1"));
        ledger.record_command("git status", false, None);

        let mut ctx = sample_handoff_context();
        ctx.handover_ledger = Some(ledger);

        let class = classify_failure(None, Some(429), matched.as_deref().unwrap_or(""), now);
        assert!(matches!(class, FailureClass::QuotaExhausted { .. }));

        let decision = router
            .record_failure("claude-primary", class, 0, &ctx, now)
            .unwrap();
        match decision {
            FallbackDecision::HandoffTo {
                next_profile,
                handoff_prompt,
                recorded_global_cooldown,
                ..
            } => {
                assert_eq!(next_profile.id, "codex-work");
                assert!(recorded_global_cooldown);
                assert!(handoff_prompt.contains("Handover Ledger"));
                assert!(handoff_prompt.contains("src/file_11.rs"));
                assert!(!handoff_prompt.contains("src/file_0.rs"));
                assert!(handoff_prompt.contains("cargo test (×2)"));
            }
            other => panic!("expected HandoffTo, got {other:?}"),
        }
    }

    #[test]
    fn offline_records_zero_cooldown_and_resends_from_top_of_chain_on_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let router =
            FallbackRouter::open(dir.path(), sample_profiles(), FallbackPolicy::default()).unwrap();
        let now = fixed_now();

        // Simulate a false cooldown recorded 10 minutes before offline detection.
        let false_ts = now - Duration::minutes(10);
        router
            .store()
            .set_quota_cooldown(
                "claude-primary",
                false_ts + Duration::minutes(30),
                "transient network blip".to_string(),
                false_ts,
            )
            .unwrap();
        assert!(!router.store().is_available("claude-primary", now));

        // Offline recovery clears false cooldowns within 30 minutes and selects top of chain.
        let recovered_at = now + Duration::seconds(5);
        let top = router
            .handle_offline_recovery(now, recovered_at)
            .unwrap()
            .expect("top profile should be available after offline recovery");
        assert_eq!(top.id, "claude-primary");
        assert!(router.store().is_available("claude-primary", recovered_at));
    }

    #[test]
    fn recurrence_within_10m_doubles_cooldown_up_to_7d_and_tracks_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let router =
            FallbackRouter::open(dir.path(), sample_profiles(), FallbackPolicy::default()).unwrap();
        let t0 = fixed_now();

        // First quota cooldown: 30m default.
        let first_until = router
            .store()
            .set_quota_cooldown_with_recurrence(
                "claude-primary",
                Some("claude-sonnet-4"),
                t0 + Duration::minutes(30),
                "quota exhausted".to_string(),
                t0,
            )
            .unwrap();
        assert_eq!((first_until - t0).num_seconds(), 30 * 60);

        // After cooldown expires, status_snapshot marks profile as recovered.
        let t_recovered = first_until + Duration::minutes(2);
        let snap = router.status_snapshot(t_recovered);
        let primary_snap = snap
            .iter()
            .find(|s| s.profile.id == "claude-primary")
            .unwrap();
        assert!(primary_snap.is_available);
        assert!(primary_snap.recovered);
        assert_eq!(primary_snap.recovered_at, Some(first_until));

        // Recurrence within 10 minutes of recovery doubles cooldown (30m -> 60m).
        let second_until = router
            .store()
            .set_quota_cooldown_with_recurrence(
                "claude-primary",
                Some("claude-sonnet-4"),
                t_recovered + Duration::minutes(30),
                "quota exhausted again".to_string(),
                t_recovered,
            )
            .unwrap();
        assert_eq!((second_until - t_recovered).num_seconds(), 60 * 60);

        // Repeated recurrences cap at 7 days.
        let mut cursor = second_until + Duration::minutes(1);
        let mut last_duration = 0;
        for _ in 0..12 {
            let until = router
                .store()
                .set_quota_cooldown_with_recurrence(
                    "claude-primary",
                    Some("claude-sonnet-4"),
                    cursor + Duration::minutes(30),
                    "repeated quota".to_string(),
                    cursor,
                )
                .unwrap();
            last_duration = (until - cursor).num_seconds();
            cursor = until + Duration::minutes(1);
        }
        assert_eq!(last_duration, MAX_COOLDOWN_SECS);
    }

    #[test]
    fn dual_granularity_cooldown_and_zeroclaw_tail_work() {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(CooldownStore::open(dir.path()).unwrap());
        let now = fixed_now();

        // Cooldown only claude-sonnet-4 on claude-primary, not claude-haiku-4.
        store
            .set_quota_cooldown_with_recurrence(
                "claude-primary",
                Some("claude-sonnet-4"),
                now + Duration::minutes(30),
                "sonnet quota".to_string(),
                now,
            )
            .unwrap();
        assert!(!store.is_available_for("claude-primary", Some("claude-sonnet-4"), now));
        assert!(store.is_available_for("claude-primary", Some("claude-haiku-4"), now));

        assert_eq!(rate_limit_ladder_cooldown_secs(1), 60);
        assert_eq!(rate_limit_ladder_cooldown_secs(2), 300);
        assert_eq!(rate_limit_ladder_cooldown_secs(3), 1500);
        assert_eq!(rate_limit_ladder_cooldown_secs(4), 3600);
        assert_eq!(rate_limit_ladder_cooldown_secs(9), 3600);

        let with_tail = ensure_zeroclaw_tail(sample_profiles());
        assert_eq!(
            with_tail.last().map(|p| p.engine.as_str()),
            Some("zeroclaw")
        );
    }
}
