//! Zero-inference-call Usage Limits passive collector and local ledger (ADR-0001).
//!
//! # Strict Privacy & Cost Invariants
//! - **Zero inference calls**: Never performs outbound HTTP requests or spawns CLI subprocesses.
//! - **Zero secret access**: Never reads OAuth tokens, API keys, `auth.json`, or raw conversation
//!   content; extracts only numeric token counts, timestamps, model names, and rate-limit windows.
//! - **Bounded I/O**: Every file read is strictly bounded by [`MAX_STATS_FILE_BYTES`] (4 MiB) and
//!   directory scans are capped at [`MAX_SCANNED_SESSION_FILES`] (64) files per directory tree.

use std::collections::{BTreeSet, HashMap};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock};
use std::time::{Duration, SystemTime};

use chrono::{DateTime, NaiveDate, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::EdgeResult;
use crate::harness::types::LocalHarnessUsage;

/// Maximum bytes read from any single passive stats or session metadata file (4 MiB).
pub const MAX_STATS_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// Maximum number of session metadata files scanned under a provider directory.
pub const MAX_SCANNED_SESSION_FILES: usize = 64;
/// Maximum ledger file size before automatic rotation (8 MiB).
pub const MAX_LEDGER_FILE_BYTES: u64 = 8 * 1024 * 1024;
/// Maximum directory recursion depth when scanning passive session metadata.
const MAX_SCAN_DEPTH: usize = 4;
/// Maximum single line length accepted when streaming JSONL files (512 KiB).
const MAX_JSONL_LINE_BYTES: usize = 512 * 1024;
/// Duration after which passive cache data without recent updates is marked stale (24h).
const STALE_CACHE_SECONDS: i64 = 24 * 3600;
/// Duration after which passive HTTP rate-limit headers without a reset timestamp are marked stale (1h).
const STALE_HEADER_SECONDS: i64 = 3600;

const WINDOW_5H_SECS: u64 = 5 * 3600;
const WINDOW_24H_SECS: u64 = 24 * 3600;
const WINDOW_7D_SECS: u64 = 7 * 24 * 3600;

const LEDGER_FILENAME: &str = "usage-ledger.jsonl";
const LEDGER_ROTATED_FILENAME: &str = "usage-ledger.jsonl.1";

/// Aggregated or rate-limit-reported usage within a single rolling or fixed time window.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub window_name: String,
    pub window_seconds: u64,
    pub used_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit_tokens: Option<u64>,
    pub used_requests: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit_requests: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub utilization_pct: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<String>,
}

/// Status label applied when a subscription usage refresh fails and previous windows are retained.
pub const OUT_OF_DATE_STATUS: &str = "Out of date";

/// Timeout for Codex `account/rateLimits/read` JSON-RPC calls (seconds).
pub const CODEX_RATE_LIMITS_TIMEOUT_SECS: u64 = 20;

/// Six Claude routing/override environment variables cleared via `--settings` when probing `/usage`
/// so subscription quota is queried directly without BYOK relay interference, while preserving
/// proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `ALL_PROXY`).
pub const CLAUDE_USAGE_CLEARED_ROUTING_VARS: [&str; 6] = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_CUSTOM_HEADERS",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
];

/// Proxy environment variables preserved when constructing zero-inference CLI probe commands.
const PRESERVED_PROXY_ENV_VARS: [&str; 8] = [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "NO_PROXY",
    "no_proxy",
    "ALL_PROXY",
    "all_proxy",
];

/// Declarative command specification for a zero-inference subscription usage probe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionProbeCommand {
    pub program: String,
    pub args: Vec<String>,
    pub env_overrides: HashMap<String, String>,
    pub env_removals: Vec<String>,
}

/// Primary passive or zero-inference data source backing a [`ProviderUsageSnapshot`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum UsageDataSource {
    ClaudeStatsCache,
    CodexSessionMetadata,
    LocalEdgeLedger,
    PassiveRateLimitHeader,
    ClaudeUsageCli,
    ClaudeRateLimitInfo,
    CodexRateLimitsRpc,
    AgyUsageCli,
}

/// Point-in-time usage and rate-limit snapshot for a single provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsageSnapshot {
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    pub available: bool,
    pub source: UsageDataSource,
    pub windows: Vec<UsageWindow>,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub total_cache_read_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_cost_usd: Option<f64>,
    pub collected_at: String,
    pub stale: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_label: Option<String>,
}

/// Append-only record stored in `<data_dir>/usage-ledger.jsonl`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageLedgerRecord {
    pub ts_ms: i64,
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<String>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

impl UsageLedgerRecord {
    /// Builds a ledger record from a [`LocalHarnessUsage`] event payload.
    pub fn from_harness_usage(
        ts_ms: i64,
        provider: impl Into<String>,
        profile_id: Option<String>,
        model: Option<String>,
        billing_mode: Option<String>,
        usage: &LocalHarnessUsage,
        cost_usd: Option<f64>,
    ) -> Self {
        Self {
            ts_ms,
            provider: normalize_provider_name(&provider.into()),
            profile_id,
            model,
            billing_mode,
            input_tokens: usage.input_tokens.unwrap_or(0),
            output_tokens: usage.output_tokens.unwrap_or(0),
            cache_read_tokens: usage.cache_read_tokens.unwrap_or(0),
            cache_write_tokens: usage.cache_write_tokens.unwrap_or(0),
            cost_usd,
        }
    }

    fn total_tokens(&self) -> u64 {
        self.input_tokens
            .saturating_add(self.output_tokens)
            .saturating_add(self.cache_read_tokens)
            .saturating_add(self.cache_write_tokens)
    }
}

/// Summary totals aggregated from [`UsageLedger`] for one provider.
#[derive(Debug, Clone, Default)]
struct LedgerProviderSummary {
    record_count: u64,
    profile_id: Option<String>,
    total_input_tokens: u64,
    total_output_tokens: u64,
    total_cache_read_tokens: u64,
    total_cost_usd: Option<f64>,
    latest_ts_ms: Option<i64>,
}

/// Append-only `0600` local JSONL ledger with automatic 8 MiB rotation.
pub struct UsageLedger {
    data_dir: PathBuf,
    max_file_bytes: u64,
    write_lock: Mutex<()>,
}

impl UsageLedger {
    /// Creates a ledger rooted at `data_dir` (`<data_dir>/usage-ledger.jsonl`) with the default
    /// 8 MiB rotation limit.
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            max_file_bytes: MAX_LEDGER_FILE_BYTES,
            write_lock: Mutex::new(()),
        }
    }

    /// Creates a ledger with a custom rotation threshold (clamped to at least 1 byte and at most
    /// [`MAX_LEDGER_FILE_BYTES`]).
    pub fn with_max_bytes(data_dir: impl Into<PathBuf>, max_file_bytes: u64) -> Self {
        Self {
            data_dir: data_dir.into(),
            max_file_bytes: max_file_bytes.clamp(1, MAX_LEDGER_FILE_BYTES),
            write_lock: Mutex::new(()),
        }
    }

    /// Path to the active JSONL ledger file.
    pub fn ledger_path(&self) -> PathBuf {
        self.data_dir.join(LEDGER_FILENAME)
    }

    /// Path to the single rotated backup file.
    pub fn rotated_path(&self) -> PathBuf {
        self.data_dir.join(LEDGER_ROTATED_FILENAME)
    }

    /// Appends a single usage record to the `0600` JSONL ledger, rotating to `.1` if writing would
    /// exceed the configured byte ceiling.
    pub fn record(&self, rec: &UsageLedgerRecord) -> EdgeResult<()> {
        let _guard = match self.write_lock.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };

        fs::create_dir_all(&self.data_dir)?;
        let active_path = self.ledger_path();

        let mut normalized = rec.clone();
        normalized.provider = normalize_provider_name(&rec.provider);
        let mut line = serde_json::to_string(&normalized)?;
        line.push('\n');
        let line_bytes = line.as_bytes();

        if let Ok(meta) = fs::metadata(&active_path)
            && meta.len().saturating_add(line_bytes.len() as u64) > self.max_file_bytes
        {
            let rotated = self.rotated_path();
            if rotated.exists() {
                let _ = fs::remove_file(&rotated);
            }
            fs::rename(&active_path, &rotated)?;
            set_owner_only_permissions(&rotated);
        }

        let mut file = open_append_private(&active_path)?;
        file.write_all(line_bytes)?;
        file.flush()?;
        set_owner_only_permissions(&active_path);
        Ok(())
    }

    /// Aggregates rolling `5h`, `24h`, and `7d` usage windows for `provider` anchored at `now_ms`.
    pub fn aggregate_windows(&self, provider: &str, now_ms: i64) -> Vec<UsageWindow> {
        let target = normalize_provider_name(provider);
        let records = self.read_records_bounded();

        let specs: [(&str, u64); 3] = [
            ("5h", WINDOW_5H_SECS),
            ("24h", WINDOW_24H_SECS),
            ("7d", WINDOW_7D_SECS),
        ];

        specs
            .into_iter()
            .map(|(name, secs)| {
                let window_ms = i64::try_from(secs.saturating_mul(1000)).unwrap_or(i64::MAX);
                let cutoff_ms = now_ms.saturating_sub(window_ms);
                let mut used_tokens = 0u64;
                let mut used_requests = 0u64;

                for rec in &records {
                    if rec.provider == target && rec.ts_ms >= cutoff_ms && rec.ts_ms <= now_ms {
                        used_tokens = used_tokens.saturating_add(rec.total_tokens());
                        used_requests = used_requests.saturating_add(1);
                    }
                }

                UsageWindow {
                    window_name: name.to_string(),
                    window_seconds: secs,
                    used_tokens,
                    limit_tokens: None,
                    used_requests,
                    limit_requests: None,
                    utilization_pct: None,
                    reset_at: None,
                }
            })
            .collect()
    }

    /// Returns deduplicated normalized provider names recorded in the ledger.
    pub fn known_providers(&self) -> Vec<String> {
        let mut providers = BTreeSet::new();
        for rec in self.read_records_bounded() {
            if !rec.provider.is_empty() {
                providers.insert(rec.provider);
            }
        }
        providers.into_iter().collect()
    }

    fn summarize_provider(&self, provider: &str) -> LedgerProviderSummary {
        let target = normalize_provider_name(provider);
        let mut summary = LedgerProviderSummary::default();
        let mut cost_sum = 0.0f64;
        let mut has_cost = false;

        for rec in self.read_records_bounded() {
            if rec.provider != target {
                continue;
            }
            summary.record_count = summary.record_count.saturating_add(1);
            summary.total_input_tokens =
                summary.total_input_tokens.saturating_add(rec.input_tokens);
            summary.total_output_tokens = summary
                .total_output_tokens
                .saturating_add(rec.output_tokens);
            summary.total_cache_read_tokens = summary
                .total_cache_read_tokens
                .saturating_add(rec.cache_read_tokens);
            if let Some(cost) = rec.cost_usd
                && cost.is_finite()
                && cost >= 0.0
            {
                cost_sum += cost;
                has_cost = true;
            }
            if summary.latest_ts_ms.is_none_or(|prev| rec.ts_ms >= prev) {
                summary.latest_ts_ms = Some(rec.ts_ms);
                if rec.profile_id.is_some() {
                    summary.profile_id = rec.profile_id;
                }
            }
        }

        if has_cost {
            summary.total_cost_usd = Some(cost_sum);
        }
        summary
    }

    fn read_records_bounded(&self) -> Vec<UsageLedgerRecord> {
        let mut records = Vec::new();
        // Read rotated archive first, then active ledger so records are in chronological order.
        for path in [self.rotated_path(), self.ledger_path()] {
            read_ledger_file_into(
                &path,
                self.max_file_bytes.max(MAX_LEDGER_FILE_BYTES),
                &mut records,
            );
        }
        records
    }
}

fn read_ledger_file_into(path: &Path, max_bytes: u64, out: &mut Vec<UsageLedgerRecord>) {
    let Ok(meta) = fs::metadata(path) else {
        return;
    };
    if !meta.is_file() || meta.len() == 0 || meta.len() > max_bytes {
        return;
    }
    let Ok(file) = File::open(path) else {
        return;
    };
    let mut reader = BufReader::new(file.take(max_bytes));
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if n > MAX_JSONL_LINE_BYTES {
                    continue;
                }
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(mut rec) = serde_json::from_str::<UsageLedgerRecord>(trimmed) {
                    rec.provider = normalize_provider_name(&rec.provider);
                    out.push(rec);
                }
            }
        }
    }
}

#[derive(Debug, Clone)]
struct PassiveHeaderSnapshot {
    windows: Vec<UsageWindow>,
    observed_at: DateTime<Utc>,
}

/// Builds the zero-inference `claude -p /usage` command specification: clears all 6 routing env
/// vars via `--settings` and child env removals, isolates MCP via `--strict-mcp-config`, and
/// preserves `HTTPS_PROXY` / proxy settings from `parent_env`.
pub fn build_claude_usage_command_spec(
    parent_env: &HashMap<String, String>,
) -> SubscriptionProbeCommand {
    let mut cleared_env = serde_json::Map::new();
    for key in CLAUDE_USAGE_CLEARED_ROUTING_VARS {
        cleared_env.insert(key.to_string(), Value::String(String::new()));
    }
    let settings_json = serde_json::json!({ "env": cleared_env }).to_string();

    let mut env_overrides = HashMap::new();
    for proxy_key in PRESERVED_PROXY_ENV_VARS {
        if let Some(val) = parent_env.get(proxy_key) {
            env_overrides.insert(proxy_key.to_string(), val.clone());
        }
    }

    SubscriptionProbeCommand {
        program: "claude".to_string(),
        args: vec![
            "-p".to_string(),
            "/usage".to_string(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--no-session-persistence".to_string(),
            "--strict-mcp-config".to_string(),
            "--mcp-config".to_string(),
            "{\"mcpServers\":{}}".to_string(),
            "--settings".to_string(),
            settings_json,
        ],
        env_overrides,
        env_removals: CLAUDE_USAGE_CLEARED_ROUTING_VARS
            .iter()
            .map(|s| (*s).to_string())
            .collect(),
    }
}

/// Builds the JSON-RPC request for Codex `account/rateLimits/read` (20s timeout).
pub fn build_codex_rate_limits_request() -> Value {
    serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "account/rateLimits/read",
        "params": {}
    })
}

/// Builds the zero-inference `agy usage --json` command specification with `BROWSER=true`.
pub fn build_agy_usage_command_spec(
    parent_env: &HashMap<String, String>,
) -> SubscriptionProbeCommand {
    let mut env_overrides = HashMap::new();
    env_overrides.insert("BROWSER".to_string(), "true".to_string());
    for proxy_key in PRESERVED_PROXY_ENV_VARS {
        if let Some(val) = parent_env.get(proxy_key) {
            env_overrides.insert(proxy_key.to_string(), val.clone());
        }
    }
    SubscriptionProbeCommand {
        program: "agy".to_string(),
        args: vec!["usage".to_string(), "--json".to_string()],
        env_overrides,
        env_removals: Vec::new(),
    }
}

/// Parses Claude conversation or `/usage` stream-json `rate_limit_info` (`unifiedWindows`)
/// into normalized [`UsageWindow`] entries.
pub fn parse_claude_rate_limit_info(val: &Value, now: DateTime<Utc>) -> Vec<UsageWindow> {
    let info = val
        .get("rate_limit_info")
        .or_else(|| val.get("rateLimitInfo"))
        .unwrap_or(val);
    let mut windows = Vec::new();

    if let Some(unified) = info
        .get("unifiedWindows")
        .or_else(|| info.get("unified_windows"))
    {
        extract_rate_limit_windows(unified, &mut windows);
    }
    if windows.is_empty()
        && let Some(rl) = info.get("windows").or_else(|| info.get("rate_limits"))
    {
        extract_rate_limit_windows(rl, &mut windows);
    }
    if windows.is_empty() {
        extract_rate_limit_windows(info, &mut windows);
    }
    filter_unexpired_windows(windows, now)
}

/// Parses newline-delimited stream-json output from `claude -p /usage`.
pub fn parse_claude_usage_stream_json(stdout: &str, now: DateTime<Utc>) -> Vec<UsageWindow> {
    let mut windows = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            for w in parse_claude_rate_limit_info(&val, now) {
                merge_or_push_window(&mut windows, w);
            }
        }
    }
    windows
}

/// Parses Codex `account/rateLimits/read` JSON-RPC response, dropping any expired windows.
pub fn parse_codex_rate_limits_response(val: &Value, now: DateTime<Utc>) -> Vec<UsageWindow> {
    let target = val
        .get("result")
        .and_then(|r| {
            r.get("rateLimits")
                .or_else(|| r.get("rate_limits"))
                .or(Some(r))
        })
        .or_else(|| val.get("rateLimits").or_else(|| val.get("rate_limits")))
        .unwrap_or(val);
    let mut windows = Vec::new();
    extract_rate_limit_windows(target, &mut windows);
    filter_unexpired_windows(windows, now)
}

/// Parses `agy usage --json` output into normalized [`UsageWindow`] entries.
pub fn parse_agy_usage_json(stdout: &str, now: DateTime<Utc>) -> Vec<UsageWindow> {
    let Ok(val) = serde_json::from_str::<Value>(stdout.trim()) else {
        return Vec::new();
    };
    let target = val
        .get("windows")
        .or_else(|| val.get("quotas"))
        .or_else(|| val.get("rate_limits"))
        .unwrap_or(&val);
    let mut windows = Vec::new();
    extract_rate_limit_windows(target, &mut windows);
    filter_unexpired_windows(windows, now)
}

fn filter_unexpired_windows(windows: Vec<UsageWindow>, now: DateTime<Utc>) -> Vec<UsageWindow> {
    windows
        .into_iter()
        .filter(|w| {
            w.reset_at
                .as_deref()
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .is_none_or(|dt| dt.with_timezone(&Utc) > now)
        })
        .collect()
}

/// Zero-inference-call Usage Limits collector combining passive local provider caches/metadata,
/// the local append-only [`UsageLedger`], passively observed HTTP rate-limit response headers,
/// and stale-preserving subscription window probes.
pub struct UsageLimitsCollector {
    ledger: UsageLedger,
    passive_headers: RwLock<HashMap<String, PassiveHeaderSnapshot>>,
    last_good_snapshots: RwLock<HashMap<String, ProviderUsageSnapshot>>,
}

impl UsageLimitsCollector {
    /// Creates a new collector backed by a [`UsageLedger`] inside `data_dir`.
    pub fn new(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            ledger: UsageLedger::new(data_dir),
            passive_headers: RwLock::new(HashMap::new()),
            last_good_snapshots: RwLock::new(HashMap::new()),
        }
    }

    /// Creates a new collector backed by an existing [`UsageLedger`].
    pub fn with_ledger(ledger: UsageLedger) -> Self {
        Self {
            ledger,
            passive_headers: RwLock::new(HashMap::new()),
            last_good_snapshots: RwLock::new(HashMap::new()),
        }
    }

    /// Records live `rate_limit_info` emitted on a normal Claude conversation stream without any
    /// extra CLI or API call.
    pub fn record_claude_rate_limit_info(
        &self,
        payload: &Value,
        now: DateTime<Utc>,
    ) -> Option<ProviderUsageSnapshot> {
        let windows = parse_claude_rate_limit_info(payload, now);
        if windows.is_empty() {
            return None;
        }
        Some(self.apply_subscription_probe_result(
            "claude",
            UsageDataSource::ClaudeRateLimitInfo,
            Ok(windows),
            now,
        ))
    }

    /// Applies the result of a zero-inference subscription window probe (`claude /usage`, Codex
    /// `account/rateLimits/read`, or `agy usage --json`).
    ///
    /// On failure (or empty windows), **retains the previous good windows verbatim** and marks
    /// `stale = true` with `status_label = Some("Out of date")` — never clearing old windows.
    pub fn apply_subscription_probe_result(
        &self,
        provider: &str,
        source: UsageDataSource,
        probe_result: Result<Vec<UsageWindow>, String>,
        now: DateTime<Utc>,
    ) -> ProviderUsageSnapshot {
        let key = normalize_provider_name(provider);
        let mut guard = match self.last_good_snapshots.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };

        match probe_result {
            Ok(windows) if !windows.is_empty() => {
                let snap = ProviderUsageSnapshot {
                    provider: key.clone(),
                    profile_id: guard.get(&key).and_then(|prev| prev.profile_id.clone()),
                    available: true,
                    source,
                    windows,
                    total_input_tokens: guard.get(&key).map_or(0, |p| p.total_input_tokens),
                    total_output_tokens: guard.get(&key).map_or(0, |p| p.total_output_tokens),
                    total_cache_read_tokens: guard
                        .get(&key)
                        .map_or(0, |p| p.total_cache_read_tokens),
                    total_cost_usd: guard.get(&key).and_then(|p| p.total_cost_usd),
                    collected_at: now.to_rfc3339(),
                    stale: false,
                    status_label: None,
                };
                guard.insert(key, snap.clone());
                snap
            }
            _ => {
                if let Some(prev) = guard.get_mut(&key) {
                    prev.stale = true;
                    prev.status_label = Some(OUT_OF_DATE_STATUS.to_string());
                    prev.clone()
                } else {
                    ProviderUsageSnapshot {
                        provider: key,
                        profile_id: None,
                        available: false,
                        source,
                        windows: Vec::new(),
                        total_input_tokens: 0,
                        total_output_tokens: 0,
                        total_cache_read_tokens: 0,
                        total_cost_usd: None,
                        collected_at: now.to_rfc3339(),
                        stale: true,
                        status_label: Some(OUT_OF_DATE_STATUS.to_string()),
                    }
                }
            }
        }
    }

    /// Returns a reference to the underlying local [`UsageLedger`].
    pub fn ledger(&self) -> &UsageLedger {
        &self.ledger
    }

    /// Records HTTP `x-ratelimit-*` and `anthropic-ratelimit-*` headers observed on normal API
    /// traffic to update in-memory rate-limit windows without making extra API calls.
    pub fn record_passive_rate_limit_headers(
        &self,
        provider: &str,
        headers: &HashMap<String, String>,
    ) {
        self.record_passive_rate_limit_headers_at(provider, headers, Utc::now());
    }

    /// Same as [`Self::record_passive_rate_limit_headers`] with an explicit observation timestamp
    /// (useful for deterministic testing).
    pub fn record_passive_rate_limit_headers_at(
        &self,
        provider: &str,
        headers: &HashMap<String, String>,
        observed_at: DateTime<Utc>,
    ) {
        let windows = parse_rate_limit_headers(headers, observed_at);
        if windows.is_empty() {
            return;
        }
        let key = normalize_provider_name(provider);
        let mut guard = match self.passive_headers.write() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.insert(
            key,
            PassiveHeaderSnapshot {
                windows,
                observed_at,
            },
        );
    }

    /// Passively collects Claude usage from `<home>/.claude/stats-cache.json` (if present and
    /// within [`MAX_STATS_FILE_BYTES`]) and merges it with [`UsageLedger`] and passive headers.
    pub fn collect_claude_passive(
        &self,
        home_dir: Option<&Path>,
        now: DateTime<Utc>,
    ) -> ProviderUsageSnapshot {
        let provider = "claude";
        let ledger_summary = self.ledger.summarize_provider(provider);
        let mut windows = self
            .ledger
            .aggregate_windows(provider, now.timestamp_millis());
        let header_snap = self.get_passive_header(provider);

        let parsed_cache = home_dir
            .map(|h| h.join(".claude").join("stats-cache.json"))
            .and_then(|p| parse_claude_stats_cache(&p, now));

        let mut total_input = ledger_summary.total_input_tokens;
        let mut total_output = ledger_summary.total_output_tokens;
        let mut total_cache_read = ledger_summary.total_cache_read_tokens;
        let mut total_cost = ledger_summary.total_cost_usd;

        let mut available = ledger_summary.record_count > 0;
        let mut source = UsageDataSource::LocalEdgeLedger;
        let mut stale = false;

        if let Some(cache) = parsed_cache {
            available = true;
            source = UsageDataSource::ClaudeStatsCache;
            // Use the max/combined totals so local ledger runs not yet flushed into stats-cache
            // are preserved without double-counting when stats-cache already exceeds the ledger.
            total_input = total_input.max(cache.total_input_tokens);
            total_output = total_output.max(cache.total_output_tokens);
            total_cache_read = total_cache_read.max(cache.total_cache_read_tokens);
            total_cost = merge_optional_cost(total_cost, cache.total_cost_usd);

            for cw in cache.windows {
                merge_or_push_window(&mut windows, cw);
            }

            let ledger_is_fresh = ledger_summary.latest_ts_ms.is_some_and(|ts| {
                now.timestamp_millis().saturating_sub(ts) <= STALE_CACHE_SECONDS * 1000
            });
            stale = cache.stale && !ledger_is_fresh;
        }

        if let Some(hs) = header_snap {
            available = true;
            if source == UsageDataSource::LocalEdgeLedger && ledger_summary.record_count == 0 {
                source = UsageDataSource::PassiveRateLimitHeader;
            }
            let header_stale = is_header_snapshot_stale(&hs, now);
            for hw in hs.windows {
                merge_or_push_window(&mut windows, hw);
            }
            if source == UsageDataSource::PassiveRateLimitHeader {
                stale = header_stale;
            } else if !header_stale {
                stale = false;
            }
        }

        ProviderUsageSnapshot {
            provider: provider.to_string(),
            profile_id: ledger_summary.profile_id,
            available,
            source,
            windows,
            total_input_tokens: total_input,
            total_output_tokens: total_output,
            total_cache_read_tokens: total_cache_read,
            total_cost_usd: total_cost,
            collected_at: now.to_rfc3339(),
            stale,
            status_label: stale.then(|| OUT_OF_DATE_STATUS.to_string()),
        }
    }

    /// Passively collects Codex usage from bounded metadata files under `<home>/.codex/sessions/`
    /// (and `<home>/.codex/usage.json` if present) without ever reading `~/.codex/auth.json`.
    pub fn collect_codex_passive(
        &self,
        home_dir: Option<&Path>,
        now: DateTime<Utc>,
    ) -> ProviderUsageSnapshot {
        let provider = "codex";
        let ledger_summary = self.ledger.summarize_provider(provider);
        let mut windows = self
            .ledger
            .aggregate_windows(provider, now.timestamp_millis());
        let header_snap = self.get_passive_header(provider);

        let parsed_codex = home_dir.and_then(|h| parse_codex_passive_metadata(h, now));

        let mut total_input = ledger_summary.total_input_tokens;
        let mut total_output = ledger_summary.total_output_tokens;
        let mut total_cache_read = ledger_summary.total_cache_read_tokens;
        let mut total_cost = ledger_summary.total_cost_usd;

        let mut available = ledger_summary.record_count > 0;
        let mut source = UsageDataSource::LocalEdgeLedger;
        let mut stale = false;

        if let Some(codex) = parsed_codex {
            available = true;
            source = UsageDataSource::CodexSessionMetadata;
            total_input = total_input.max(codex.total_input_tokens);
            total_output = total_output.max(codex.total_output_tokens);
            total_cache_read = total_cache_read.max(codex.total_cache_read_tokens);
            total_cost = merge_optional_cost(total_cost, codex.total_cost_usd);

            for cw in codex.windows {
                merge_or_push_window(&mut windows, cw);
            }

            let ledger_is_fresh = ledger_summary.latest_ts_ms.is_some_and(|ts| {
                now.timestamp_millis().saturating_sub(ts) <= STALE_CACHE_SECONDS * 1000
            });
            stale = codex.stale && !ledger_is_fresh;
        }

        if let Some(hs) = header_snap {
            available = true;
            if source == UsageDataSource::LocalEdgeLedger && ledger_summary.record_count == 0 {
                source = UsageDataSource::PassiveRateLimitHeader;
            }
            let header_stale = is_header_snapshot_stale(&hs, now);
            for hw in hs.windows {
                merge_or_push_window(&mut windows, hw);
            }
            if source == UsageDataSource::PassiveRateLimitHeader {
                stale = header_stale;
            } else if !header_stale {
                stale = false;
            }
        }

        ProviderUsageSnapshot {
            provider: provider.to_string(),
            profile_id: ledger_summary.profile_id,
            available,
            source,
            windows,
            total_input_tokens: total_input,
            total_output_tokens: total_output,
            total_cache_read_tokens: total_cache_read,
            total_cost_usd: total_cost,
            collected_at: now.to_rfc3339(),
            stale,
            status_label: stale.then(|| OUT_OF_DATE_STATUS.to_string()),
        }
    }

    /// Collects passive usage snapshots for `claude`, `codex`, `pi`, and any additional providers
    /// recorded in [`UsageLedger`] or observed via passive HTTP rate-limit headers.
    pub fn collect_all(
        &self,
        home_dir: Option<&Path>,
        now: DateTime<Utc>,
    ) -> Vec<ProviderUsageSnapshot> {
        let mut snapshots = Vec::new();
        snapshots.push(self.collect_claude_passive(home_dir, now));
        snapshots.push(self.collect_codex_passive(home_dir, now));
        snapshots.push(self.collect_ledger_provider("pi", now));

        let mut extra = BTreeSet::new();
        for p in self.ledger.known_providers() {
            if !matches!(p.as_str(), "claude" | "codex" | "pi") {
                extra.insert(p);
            }
        }
        {
            let guard = match self.passive_headers.read() {
                Ok(g) => g,
                Err(poisoned) => poisoned.into_inner(),
            };
            for p in guard.keys() {
                if !matches!(p.as_str(), "claude" | "codex" | "pi") {
                    extra.insert(p.clone());
                }
            }
        }

        for provider in extra {
            snapshots.push(self.collect_ledger_provider(&provider, now));
        }
        snapshots
    }

    fn collect_ledger_provider(&self, provider: &str, now: DateTime<Utc>) -> ProviderUsageSnapshot {
        let normalized = normalize_provider_name(provider);
        let summary = self.ledger.summarize_provider(&normalized);
        let mut windows = self
            .ledger
            .aggregate_windows(&normalized, now.timestamp_millis());
        let header_snap = self.get_passive_header(&normalized);

        let mut available = summary.record_count > 0;
        let mut source = UsageDataSource::LocalEdgeLedger;
        let mut stale = false;

        if let Some(hs) = header_snap {
            available = true;
            if summary.record_count == 0 {
                source = UsageDataSource::PassiveRateLimitHeader;
                stale = is_header_snapshot_stale(&hs, now);
            }
            for hw in hs.windows {
                merge_or_push_window(&mut windows, hw);
            }
        }

        ProviderUsageSnapshot {
            provider: normalized,
            profile_id: summary.profile_id,
            available,
            source,
            windows,
            total_input_tokens: summary.total_input_tokens,
            total_output_tokens: summary.total_output_tokens,
            total_cache_read_tokens: summary.total_cache_read_tokens,
            total_cost_usd: summary.total_cost_usd,
            collected_at: now.to_rfc3339(),
            stale,
            status_label: stale.then(|| OUT_OF_DATE_STATUS.to_string()),
        }
    }

    fn get_passive_header(&self, provider: &str) -> Option<PassiveHeaderSnapshot> {
        let key = normalize_provider_name(provider);
        let guard = match self.passive_headers.read() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        guard.get(&key).cloned()
    }
}

#[derive(Debug, Default)]
struct ParsedProviderData {
    total_input_tokens: u64,
    total_output_tokens: u64,
    total_cache_read_tokens: u64,
    total_cost_usd: Option<f64>,
    windows: Vec<UsageWindow>,
    stale: bool,
}

/// Parses `<home>/.claude/stats-cache.json` tolerating schema variations and unknown fields.
fn parse_claude_stats_cache(path: &Path, now: DateTime<Utc>) -> Option<ParsedProviderData> {
    let (bytes, mtime) = read_bounded_file(path, MAX_STATS_FILE_BYTES)?;
    let root: Value = serde_json::from_slice(&bytes).ok()?;
    let obj = root.as_object()?;

    let mut data = ParsedProviderData::default();
    let mut cost_sum = 0.0f64;
    let mut has_cost = false;

    // 1. Parse `modelUsage` / `model_usage` map: { "<model>": { inputTokens, outputTokens, ... } }
    if let Some(model_usage) = obj
        .get("modelUsage")
        .or_else(|| obj.get("model_usage"))
        .and_then(Value::as_object)
    {
        for entry in model_usage.values() {
            let Some(m) = entry.as_object() else {
                continue;
            };
            data.total_input_tokens = data
                .total_input_tokens
                .saturating_add(extract_u64(m, &["inputTokens", "input_tokens"]).unwrap_or(0));
            data.total_output_tokens = data
                .total_output_tokens
                .saturating_add(extract_u64(m, &["outputTokens", "output_tokens"]).unwrap_or(0));
            data.total_cache_read_tokens = data.total_cache_read_tokens.saturating_add(
                extract_u64(
                    m,
                    &[
                        "cacheReadInputTokens",
                        "cacheReadTokens",
                        "cache_read_input_tokens",
                        "cache_read_tokens",
                    ],
                )
                .unwrap_or(0),
            );
            if let Some(cost) = extract_f64(m, &["costUSD", "costUsd", "cost_usd"])
                && cost.is_finite()
                && cost >= 0.0
            {
                cost_sum += cost;
                has_cost = true;
            }
        }
    }

    // 2. Fallback to top-level totals if `modelUsage` was absent or empty.
    if data.total_input_tokens == 0
        && let Some(v) = extract_u64(obj, &["totalInputTokens", "total_input_tokens"])
    {
        data.total_input_tokens = v;
    }
    if data.total_output_tokens == 0
        && let Some(v) = extract_u64(obj, &["totalOutputTokens", "total_output_tokens"])
    {
        data.total_output_tokens = v;
    }
    if data.total_cache_read_tokens == 0
        && let Some(v) = extract_u64(
            obj,
            &[
                "totalCacheReadTokens",
                "totalCacheReadInputTokens",
                "total_cache_read_tokens",
            ],
        )
    {
        data.total_cache_read_tokens = v;
    }
    if !has_cost
        && let Some(cost) = extract_f64(obj, &["totalCostUSD", "totalCostUsd", "total_cost_usd"])
        && cost.is_finite()
        && cost >= 0.0
    {
        cost_sum = cost;
        has_cost = true;
    }
    if has_cost {
        data.total_cost_usd = Some(cost_sum);
    }

    // 3. Roll up `dailyModelTokens` + `dailyActivity` into 24h and 7d windows when available.
    let mut tokens_24h = 0u64;
    let mut tokens_7d = 0u64;
    let mut has_daily_tokens = false;
    let today = now.date_naive();

    if let Some(daily) = obj
        .get("dailyModelTokens")
        .or_else(|| obj.get("daily_model_tokens"))
        .and_then(Value::as_array)
    {
        for item in daily {
            let Some(day_obj) = item.as_object() else {
                continue;
            };
            let Some(date_str) = day_obj.get("date").and_then(Value::as_str) else {
                continue;
            };
            let Ok(date) = NaiveDate::parse_from_str(date_str, "%Y-%m-%d") else {
                continue;
            };
            let age_days = (today - date).num_days();
            if !(0..=7).contains(&age_days) {
                continue;
            }
            let day_tokens = sum_tokens_by_model(
                day_obj
                    .get("tokensByModel")
                    .or_else(|| day_obj.get("tokens_by_model")),
            );
            has_daily_tokens = true;
            if age_days <= 1 {
                tokens_24h = tokens_24h.saturating_add(day_tokens);
            }
            if age_days < 7 {
                tokens_7d = tokens_7d.saturating_add(day_tokens);
            }
        }
    }

    let mut reqs_24h = 0u64;
    let mut reqs_7d = 0u64;
    let mut has_daily_activity = false;
    if let Some(activity) = obj
        .get("dailyActivity")
        .or_else(|| obj.get("daily_activity"))
        .and_then(Value::as_array)
    {
        for item in activity {
            let Some(day_obj) = item.as_object() else {
                continue;
            };
            let Some(date_str) = day_obj.get("date").and_then(Value::as_str) else {
                continue;
            };
            let Ok(date) = NaiveDate::parse_from_str(date_str, "%Y-%m-%d") else {
                continue;
            };
            let age_days = (today - date).num_days();
            if !(0..=7).contains(&age_days) {
                continue;
            }
            let count = extract_u64(
                day_obj,
                &["messageCount", "message_count", "sessionCount", "requests"],
            )
            .unwrap_or(0);
            has_daily_activity = true;
            if age_days <= 1 {
                reqs_24h = reqs_24h.saturating_add(count);
            }
            if age_days < 7 {
                reqs_7d = reqs_7d.saturating_add(count);
            }
        }
    }

    if has_daily_tokens || has_daily_activity {
        data.windows.push(UsageWindow {
            window_name: "24h".to_string(),
            window_seconds: WINDOW_24H_SECS,
            used_tokens: tokens_24h,
            limit_tokens: None,
            used_requests: reqs_24h,
            limit_requests: None,
            utilization_pct: None,
            reset_at: None,
        });
        data.windows.push(UsageWindow {
            window_name: "7d".to_string(),
            window_seconds: WINDOW_7D_SECS,
            used_tokens: tokens_7d,
            limit_tokens: None,
            used_requests: reqs_7d,
            limit_requests: None,
            utilization_pct: None,
            reset_at: None,
        });
    }

    // 4. Optional rate-limit window metadata if present in stats-cache.
    if let Some(rl) = obj.get("rateLimits").or_else(|| obj.get("rate_limits")) {
        extract_rate_limit_windows(rl, &mut data.windows);
    }

    // Determine staleness from `lastComputedDate` / `updatedAt` or file mtime.
    data.stale = compute_cache_staleness(obj, mtime, now);
    Some(data)
}

/// Scans `<home>/.codex/usage.json` and bounded recent files under `<home>/.codex/sessions/`
/// for numeric `token_usage` and `rate_limits` metadata. Never reads `auth.json` or message text.
fn parse_codex_passive_metadata(home_dir: &Path, now: DateTime<Utc>) -> Option<ParsedProviderData> {
    let codex_dir = home_dir.join(".codex");
    if !codex_dir.is_dir() {
        return None;
    }

    let mut data = ParsedProviderData::default();
    let mut found_any = false;
    let mut latest_mtime: Option<SystemTime> = None;

    // 1. Optional `<home>/.codex/usage.json`
    let usage_json = codex_dir.join("usage.json");
    if let Some((bytes, mtime)) = read_bounded_file(&usage_json, MAX_STATS_FILE_BYTES)
        && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
        && apply_codex_json_value(&val, &mut data)
    {
        found_any = true;
        update_latest_mtime(&mut latest_mtime, mtime);
    }

    // 2. Bounded scan of `<home>/.codex/sessions/` (newest `MAX_SCANNED_SESSION_FILES` files)
    let sessions_dir = codex_dir.join("sessions");
    if sessions_dir.is_dir() {
        let candidates = collect_bounded_session_files(&sessions_dir, MAX_SCANNED_SESSION_FILES);
        let mut latest_rate_limits: Option<(SystemTime, Vec<UsageWindow>)> = None;

        for (file_path, mtime) in candidates {
            if let Some(session_parsed) = parse_codex_session_file(&file_path) {
                found_any = true;
                update_latest_mtime(&mut latest_mtime, Some(mtime));
                data.total_input_tokens = data
                    .total_input_tokens
                    .saturating_add(session_parsed.total_input_tokens);
                data.total_output_tokens = data
                    .total_output_tokens
                    .saturating_add(session_parsed.total_output_tokens);
                data.total_cache_read_tokens = data
                    .total_cache_read_tokens
                    .saturating_add(session_parsed.total_cache_read_tokens);
                data.total_cost_usd =
                    merge_optional_cost(data.total_cost_usd, session_parsed.total_cost_usd);

                if !session_parsed.windows.is_empty()
                    && latest_rate_limits
                        .as_ref()
                        .is_none_or(|(prev_t, _)| mtime >= *prev_t)
                {
                    latest_rate_limits = Some((mtime, session_parsed.windows));
                }
            }
        }

        if let Some((_, rl_windows)) = latest_rate_limits {
            for w in rl_windows {
                merge_or_push_window(&mut data.windows, w);
            }
        }
    }

    if !found_any {
        return None;
    }

    data.stale = latest_mtime.is_some_and(|t| is_system_time_stale(t, now, STALE_CACHE_SECONDS));
    Some(data)
}

/// Parses a single Codex session JSONL (or JSON) file, extracting ONLY numeric `token_usage` and
/// `rate_limits` metadata. Skips oversized files without loading them into memory.
fn parse_codex_session_file(path: &Path) -> Option<ParsedProviderData> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_STATS_FILE_BYTES {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file.take(MAX_STATS_FILE_BYTES));

    // Track per-session cumulative totals (using max for monotonic `total_token_usage` snapshots
    // and summing for incremental `last_token_usage` / standalone `token_usage` entries).
    let mut max_total_in = 0u64;
    let mut max_total_out = 0u64;
    let mut max_total_cache = 0u64;
    let mut sum_inc_in = 0u64;
    let mut sum_inc_out = 0u64;
    let mut sum_inc_cache = 0u64;
    let mut has_total_snapshot = false;
    let mut cost_sum = 0.0f64;
    let mut has_cost = false;
    let mut latest_windows: Vec<UsageWindow> = Vec::new();
    let mut found_any = false;

    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if n > MAX_JSONL_LINE_BYTES {
                    continue;
                }
                // Fast pre-filter: skip lines that cannot contain token or rate-limit metadata so
                // we never even deserialize message/conversation payloads.
                if !line.contains("token_usage")
                    && !line.contains("tokenUsage")
                    && !line.contains("rate_limits")
                    && !line.contains("rateLimits")
                    && !line.contains("token_count")
                {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };

                // Look inside `payload` (Codex `event_msg` format) or root object.
                let container = val.get("payload").unwrap_or(&val);
                let info = container.get("info").unwrap_or(container);

                if let Some(total_tu) = info
                    .get("total_token_usage")
                    .or_else(|| info.get("totalTokenUsage"))
                    .and_then(Value::as_object)
                {
                    has_total_snapshot = true;
                    found_any = true;
                    let (i, o, c, cost) = extract_token_usage_fields(total_tu);
                    max_total_in = max_total_in.max(i);
                    max_total_out = max_total_out.max(o);
                    max_total_cache = max_total_cache.max(c);
                    if let Some(usd) = cost {
                        cost_sum = cost_sum.max(usd);
                        has_cost = true;
                    }
                } else if let Some(tu) = info
                    .get("token_usage")
                    .or_else(|| info.get("tokenUsage"))
                    .or_else(|| info.get("last_token_usage"))
                    .and_then(Value::as_object)
                {
                    found_any = true;
                    let (i, o, c, cost) = extract_token_usage_fields(tu);
                    sum_inc_in = sum_inc_in.saturating_add(i);
                    sum_inc_out = sum_inc_out.saturating_add(o);
                    sum_inc_cache = sum_inc_cache.saturating_add(c);
                    if let Some(usd) = cost {
                        cost_sum += usd;
                        has_cost = true;
                    }
                }

                if let Some(rl) = container
                    .get("rate_limits")
                    .or_else(|| container.get("rateLimits"))
                    .or_else(|| info.get("rate_limits"))
                    .or_else(|| info.get("rateLimits"))
                {
                    let mut parsed_windows = Vec::new();
                    extract_rate_limit_windows(rl, &mut parsed_windows);
                    if !parsed_windows.is_empty() {
                        found_any = true;
                        latest_windows = parsed_windows;
                    }
                }
            }
        }
    }

    if !found_any {
        return None;
    }

    let (total_in, total_out, total_cache) = if has_total_snapshot {
        (max_total_in, max_total_out, max_total_cache)
    } else {
        (sum_inc_in, sum_inc_out, sum_inc_cache)
    };

    Some(ParsedProviderData {
        total_input_tokens: total_in,
        total_output_tokens: total_out,
        total_cache_read_tokens: total_cache,
        total_cost_usd: if has_cost { Some(cost_sum) } else { None },
        windows: latest_windows,
        stale: false,
    })
}

fn apply_codex_json_value(val: &Value, data: &mut ParsedProviderData) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    let mut found = false;

    if let Some(tu) = obj
        .get("token_usage")
        .or_else(|| obj.get("tokenUsage"))
        .or_else(|| obj.get("total_token_usage"))
        .and_then(Value::as_object)
    {
        let (i, o, c, cost) = extract_token_usage_fields(tu);
        data.total_input_tokens = data.total_input_tokens.saturating_add(i);
        data.total_output_tokens = data.total_output_tokens.saturating_add(o);
        data.total_cache_read_tokens = data.total_cache_read_tokens.saturating_add(c);
        data.total_cost_usd = merge_optional_cost(data.total_cost_usd, cost);
        found = true;
    }

    if let Some(rl) = obj.get("rate_limits").or_else(|| obj.get("rateLimits")) {
        let before = data.windows.len();
        extract_rate_limit_windows(rl, &mut data.windows);
        if data.windows.len() > before {
            found = true;
        }
    }

    found
}

fn extract_token_usage_fields(
    obj: &serde_json::Map<String, Value>,
) -> (u64, u64, u64, Option<f64>) {
    let input = extract_u64(obj, &["input_tokens", "inputTokens", "prompt_tokens"]).unwrap_or(0);
    let output =
        extract_u64(obj, &["output_tokens", "outputTokens", "completion_tokens"]).unwrap_or(0);
    let cache_read = extract_u64(
        obj,
        &[
            "cached_input_tokens",
            "cache_read_input_tokens",
            "cache_read_tokens",
            "cacheReadTokens",
            "cacheReadInputTokens",
        ],
    )
    .unwrap_or(0);
    let cost = extract_f64(obj, &["cost_usd", "costUsd", "costUSD"])
        .filter(|c| c.is_finite() && *c >= 0.0);
    (input, output, cache_read, cost)
}

fn extract_rate_limit_windows(rl: &Value, out: &mut Vec<UsageWindow>) {
    if let Some(arr) = rl.as_array() {
        for item in arr {
            if let Some(w) = parse_single_rate_limit_obj(item, None) {
                merge_or_push_window(out, w);
            }
        }
        return;
    }
    let Some(obj) = rl.as_object() else {
        return;
    };

    // Handle named slots such as Codex `primary` (5h) / `secondary` (7d) or arbitrary window keys.
    let mut matched_nested = false;
    for (key, val) in obj {
        if val.is_object()
            && let Some(w) = parse_single_rate_limit_obj(val, Some(key.as_str()))
        {
            merge_or_push_window(out, w);
            matched_nested = true;
        }
    }
    if !matched_nested && let Some(w) = parse_single_rate_limit_obj(rl, None) {
        merge_or_push_window(out, w);
    }
}

fn parse_single_rate_limit_obj(val: &Value, slot_name: Option<&str>) -> Option<UsageWindow> {
    let obj = val.as_object()?;
    let window_seconds = extract_u64(obj, &["window_seconds", "windowSeconds"])
        .or_else(|| {
            extract_u64(obj, &["window_minutes", "windowMinutes"]).map(|m| m.saturating_mul(60))
        })
        .unwrap_or(match slot_name {
            Some("primary") => WINDOW_5H_SECS,
            Some("secondary") => WINDOW_7D_SECS,
            _ => WINDOW_5H_SECS,
        });

    let window_name = obj
        .get("window_name")
        .or_else(|| obj.get("windowName"))
        .and_then(Value::as_str)
        .map(ToString::to_string)
        .unwrap_or_else(|| format_window_name(window_seconds, slot_name));

    let used_tokens = extract_u64(obj, &["used_tokens", "usedTokens"]).unwrap_or(0);
    let limit_tokens = extract_u64(obj, &["limit_tokens", "limitTokens"]);
    let used_requests = extract_u64(obj, &["used_requests", "usedRequests"]).unwrap_or(0);
    let limit_requests = extract_u64(obj, &["limit_requests", "limitRequests"]);

    let utilization_pct = extract_f64(
        obj,
        &[
            "used_percent",
            "usedPercent",
            "utilization_pct",
            "utilizationPct",
            "utilization",
        ],
    )
    .filter(|v| v.is_finite() && *v >= 0.0)
    .map(|v| {
        // Normalize 0.0..=1.0 fractional utilization when key is `utilization` (not `*_percent`/`*_pct`).
        if v <= 1.0 && obj.contains_key("utilization") && !obj.contains_key("used_percent") {
            (v * 100.0).clamp(0.0, 100.0)
        } else {
            v.clamp(0.0, 100.0)
        }
    })
    .or_else(|| compute_utilization_pct(used_tokens, limit_tokens, used_requests, limit_requests));

    let reset_at = extract_reset_timestamp(obj, &["resets_at", "resetsAt", "reset_at", "resetAt"]);

    // Ignore empty objects that do not carry any rate-limit signal.
    if used_tokens == 0
        && limit_tokens.is_none()
        && used_requests == 0
        && limit_requests.is_none()
        && utilization_pct.is_none()
        && reset_at.is_none()
    {
        return None;
    }

    Some(UsageWindow {
        window_name,
        window_seconds,
        used_tokens,
        limit_tokens,
        used_requests,
        limit_requests,
        utilization_pct,
        reset_at,
    })
}

/// Parses standard `anthropic-ratelimit-*` and `x-ratelimit-*` HTTP headers into [`UsageWindow`]s.
fn parse_rate_limit_headers(
    headers: &HashMap<String, String>,
    observed_at: DateTime<Utc>,
) -> Vec<UsageWindow> {
    let lower: HashMap<String, &str> = headers
        .iter()
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim()))
        .collect();

    let mut windows = Vec::new();

    // 1. Standard Anthropic & OpenAI/generic per-minute / token / request rate-limit headers.
    let limit_tokens = header_u64(
        &lower,
        &[
            "anthropic-ratelimit-tokens-limit",
            "x-ratelimit-limit-tokens",
            "x-ratelimit-tokens-limit",
        ],
    );
    let remaining_tokens = header_u64(
        &lower,
        &[
            "anthropic-ratelimit-tokens-remaining",
            "x-ratelimit-remaining-tokens",
            "x-ratelimit-tokens-remaining",
        ],
    );
    let reset_tokens = header_reset_rfc3339(
        &lower,
        &[
            "anthropic-ratelimit-tokens-reset",
            "x-ratelimit-reset-tokens",
            "x-ratelimit-tokens-reset",
        ],
        observed_at,
    );

    let limit_requests = header_u64(
        &lower,
        &[
            "anthropic-ratelimit-requests-limit",
            "x-ratelimit-limit-requests",
            "x-ratelimit-requests-limit",
            "x-ratelimit-limit",
        ],
    );
    let remaining_requests = header_u64(
        &lower,
        &[
            "anthropic-ratelimit-requests-remaining",
            "x-ratelimit-remaining-requests",
            "x-ratelimit-requests-remaining",
            "x-ratelimit-remaining",
        ],
    );
    let reset_requests = header_reset_rfc3339(
        &lower,
        &[
            "anthropic-ratelimit-requests-reset",
            "x-ratelimit-reset-requests",
            "x-ratelimit-requests-reset",
            "x-ratelimit-reset",
        ],
        observed_at,
    );

    if limit_tokens.is_some()
        || remaining_tokens.is_some()
        || limit_requests.is_some()
        || remaining_requests.is_some()
    {
        let used_tokens = match (limit_tokens, remaining_tokens) {
            (Some(lim), Some(rem)) => lim.saturating_sub(rem),
            _ => 0,
        };
        let used_requests = match (limit_requests, remaining_requests) {
            (Some(lim), Some(rem)) => lim.saturating_sub(rem),
            _ => 0,
        };
        let utilization_pct =
            compute_utilization_pct(used_tokens, limit_tokens, used_requests, limit_requests);
        let reset_at = reset_tokens.or(reset_requests);

        windows.push(UsageWindow {
            window_name: "rate_limit".to_string(),
            window_seconds: 60,
            used_tokens,
            limit_tokens,
            used_requests,
            limit_requests,
            utilization_pct,
            reset_at,
        });
    }

    // 2. Unified subscription rolling-window headers (e.g. `anthropic-ratelimit-unified-5h-*`).
    for (slot, window_name, secs) in [("5h", "5h", WINDOW_5H_SECS), ("7d", "7d", WINDOW_7D_SECS)] {
        let util_key = format!("anthropic-ratelimit-unified-{slot}-utilization");
        let reset_key = format!("anthropic-ratelimit-unified-{slot}-reset");
        let util = lower
            .get(&util_key)
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| {
                if v <= 1.0 {
                    (v * 100.0).clamp(0.0, 100.0)
                } else {
                    v.clamp(0.0, 100.0)
                }
            });
        let reset = lower
            .get(&reset_key)
            .and_then(|v| parse_reset_value_str(v, observed_at));

        if util.is_some() || reset.is_some() {
            windows.push(UsageWindow {
                window_name: window_name.to_string(),
                window_seconds: secs,
                used_tokens: 0,
                limit_tokens: None,
                used_requests: 0,
                limit_requests: None,
                utilization_pct: util,
                reset_at: reset,
            });
        }
    }

    windows
}

/// Collects up to `max_files` most recently modified `.jsonl` / `.json` metadata files under
/// `root`, skipping any secret-bearing filenames (e.g. `auth.json`, `*token*`, `*secret*`).
fn collect_bounded_session_files(root: &Path, max_files: usize) -> Vec<(PathBuf, SystemTime)> {
    let mut found: Vec<(PathBuf, SystemTime)> = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    // Hard cap on total directory entries visited to keep latency <50ms even on huge trees.
    let mut visited_entries = 0usize;
    const MAX_VISITED_ENTRIES: usize = 2048;

    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited_entries += 1;
            if visited_entries > MAX_VISITED_ENTRIES {
                break;
            }
            let path = entry.path();
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if depth < MAX_SCAN_DEPTH {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            if !is_safe_metadata_filename(&path) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() == 0 || meta.len() > MAX_STATS_FILE_BYTES {
                continue;
            }
            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            found.push((path, mtime));
        }
    }

    // Sort newest first and cap to `max_files`.
    found.sort_by_key(|a| std::cmp::Reverse(a.1));
    found.truncate(max_files);
    found
}

fn is_safe_metadata_filename(path: &Path) -> bool {
    let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
        return false;
    };
    if !matches!(ext.to_ascii_lowercase().as_str(), "jsonl" | "json") {
        return false;
    }
    let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
        return false;
    };
    let lower = stem.to_ascii_lowercase();
    !lower.contains("auth")
        && !lower.contains("cred")
        && !lower.contains("secret")
        && !lower.contains("apikey")
        && !lower.contains("api_key")
        && !lower.contains("oauth")
}

/// Reads a regular file strictly bounded by `max_bytes` (returns `None` if missing, non-file, or
/// larger than `max_bytes`).
fn read_bounded_file(path: &Path, max_bytes: u64) -> Option<(Vec<u8>, Option<SystemTime>)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    let mtime = meta.modified().ok();
    let file = File::open(path).ok()?;
    let mut buf = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0).min(64 * 1024));
    let read_limit = max_bytes.saturating_add(1);
    file.take(read_limit).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > max_bytes {
        return None;
    }
    Some((buf, mtime))
}

fn merge_or_push_window(windows: &mut Vec<UsageWindow>, incoming: UsageWindow) {
    if let Some(existing) = windows
        .iter_mut()
        .find(|w| w.window_name == incoming.window_name)
    {
        existing.used_tokens = existing.used_tokens.max(incoming.used_tokens);
        if incoming.limit_tokens.is_some() {
            existing.limit_tokens = incoming.limit_tokens;
        }
        existing.used_requests = existing.used_requests.max(incoming.used_requests);
        if incoming.limit_requests.is_some() {
            existing.limit_requests = incoming.limit_requests;
        }
        if incoming.utilization_pct.is_some() {
            existing.utilization_pct = incoming.utilization_pct;
        } else if existing.utilization_pct.is_none() {
            existing.utilization_pct = compute_utilization_pct(
                existing.used_tokens,
                existing.limit_tokens,
                existing.used_requests,
                existing.limit_requests,
            );
        }
        if incoming.reset_at.is_some() {
            existing.reset_at = incoming.reset_at;
        }
    } else {
        windows.push(incoming);
    }
}

fn compute_utilization_pct(
    used_tokens: u64,
    limit_tokens: Option<u64>,
    used_requests: u64,
    limit_requests: Option<u64>,
) -> Option<f64> {
    let tok_pct = limit_tokens
        .filter(|&lim| lim > 0)
        .map(|lim| ((used_tokens as f64) / (lim as f64) * 100.0).clamp(0.0, 100.0));
    let req_pct = limit_requests
        .filter(|&lim| lim > 0)
        .map(|lim| ((used_requests as f64) / (lim as f64) * 100.0).clamp(0.0, 100.0));

    match (tok_pct, req_pct) {
        (Some(t), Some(r)) => Some(t.max(r)),
        (Some(t), None) => Some(t),
        (None, Some(r)) => Some(r),
        (None, None) => None,
    }
}

fn merge_optional_cost(a: Option<f64>, b: Option<f64>) -> Option<f64> {
    match (a, b) {
        (Some(x), Some(y)) => Some(x.max(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

fn sum_tokens_by_model(val: Option<&Value>) -> u64 {
    let Some(map) = val.and_then(Value::as_object) else {
        return 0;
    };
    let mut sum = 0u64;
    for v in map.values() {
        if let Some(n) = v.as_u64() {
            sum = sum.saturating_add(n);
        } else if let Some(inner) = v.as_object() {
            let (i, o, c, _) = extract_token_usage_fields(inner);
            sum = sum.saturating_add(i).saturating_add(o).saturating_add(c);
        }
    }
    sum
}

fn extract_u64(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<u64> {
    for key in keys {
        if let Some(v) = obj.get(*key) {
            if let Some(n) = v.as_u64() {
                return Some(n);
            }
            if let Some(s) = v.as_str()
                && let Ok(n) = s.trim().parse::<u64>()
            {
                return Some(n);
            }
        }
    }
    None
}

fn extract_f64(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<f64> {
    for key in keys {
        if let Some(v) = obj.get(*key) {
            if let Some(n) = v.as_f64() {
                return Some(n);
            }
            if let Some(s) = v.as_str()
                && let Ok(n) = s.trim().parse::<f64>()
            {
                return Some(n);
            }
        }
    }
    None
}

fn extract_reset_timestamp(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<String> {
    for key in keys {
        let Some(v) = obj.get(*key) else {
            continue;
        };
        if let Some(secs) = v.as_i64()
            && let Some(dt) = epoch_to_utc(secs)
        {
            return Some(dt.to_rfc3339());
        }
        if let Some(s) = v.as_str() {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
                    return Some(dt.with_timezone(&Utc).to_rfc3339());
                }
                if let Ok(secs) = trimmed.parse::<i64>()
                    && let Some(dt) = epoch_to_utc(secs)
                {
                    return Some(dt.to_rfc3339());
                }
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn header_u64(headers: &HashMap<String, &str>, keys: &[&str]) -> Option<u64> {
    for key in keys {
        if let Some(val) = headers.get(*key)
            && let Ok(n) = val.parse::<u64>()
        {
            return Some(n);
        }
    }
    None
}

fn header_reset_rfc3339(
    headers: &HashMap<String, &str>,
    keys: &[&str],
    observed_at: DateTime<Utc>,
) -> Option<String> {
    for key in keys {
        if let Some(val) = headers.get(*key)
            && let Some(parsed) = parse_reset_value_str(val, observed_at)
        {
            return Some(parsed);
        }
    }
    None
}

fn parse_reset_value_str(raw: &str, observed_at: DateTime<Utc>) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Utc).to_rfc3339());
    }
    if let Ok(secs) = trimmed.parse::<i64>() {
        // Large integer -> Unix epoch seconds (or milliseconds); small positive -> relative seconds.
        if secs >= 1_000_000_000 {
            return epoch_to_utc(secs).map(|dt| dt.to_rfc3339());
        }
        if secs >= 0 {
            return Some((observed_at + chrono::Duration::seconds(secs)).to_rfc3339());
        }
    }
    if let Some(dur) = parse_compact_duration(trimmed)
        && let Ok(cdur) = chrono::Duration::from_std(dur)
    {
        return Some((observed_at + cdur).to_rfc3339());
    }
    Some(trimmed.to_string())
}

/// Parses compact duration strings like `"12s"`, `"500ms"`, `"1m30s"`, `"2h5m"`.
fn parse_compact_duration(input: &str) -> Option<Duration> {
    let bytes = input.as_bytes();
    let mut i = 0usize;
    let mut total_ms = 0u64;
    let mut matched = false;

    while i < bytes.len() {
        let num_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == num_start {
            return None;
        }
        let val: u64 = input[num_start..i].parse().ok()?;
        let unit_start = i;
        while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
        let unit = &input[unit_start..i];
        let mult_ms = match unit {
            "ms" => 1u64,
            "s" => 1_000,
            "m" => 60_000,
            "h" => 3_600_000,
            "d" => 86_400_000,
            _ => return None,
        };
        total_ms = total_ms.saturating_add(val.saturating_mul(mult_ms));
        matched = true;
    }

    if matched {
        Some(Duration::from_millis(total_ms))
    } else {
        None
    }
}

fn epoch_to_utc(raw: i64) -> Option<DateTime<Utc>> {
    if raw > 1_000_000_000_000 {
        Utc.timestamp_millis_opt(raw).single()
    } else {
        Utc.timestamp_opt(raw, 0).single()
    }
}

fn compute_cache_staleness(
    obj: &serde_json::Map<String, Value>,
    mtime: Option<SystemTime>,
    now: DateTime<Utc>,
) -> bool {
    if let Some(updated_str) = obj
        .get("updatedAt")
        .or_else(|| obj.get("updated_at"))
        .and_then(Value::as_str)
        && let Ok(dt) = DateTime::parse_from_rfc3339(updated_str)
    {
        return now
            .signed_duration_since(dt.with_timezone(&Utc))
            .num_seconds()
            > STALE_CACHE_SECONDS;
    }
    if let Some(date_str) = obj
        .get("lastComputedDate")
        .or_else(|| obj.get("last_computed_date"))
        .and_then(Value::as_str)
        && let Ok(date) = NaiveDate::parse_from_str(date_str, "%Y-%m-%d")
    {
        return (now.date_naive() - date).num_days() > 1;
    }
    mtime.is_some_and(|t| is_system_time_stale(t, now, STALE_CACHE_SECONDS))
}

fn is_system_time_stale(t: SystemTime, now: DateTime<Utc>, max_age_secs: i64) -> bool {
    let dt: DateTime<Utc> = t.into();
    now.signed_duration_since(dt).num_seconds() > max_age_secs
}

fn is_header_snapshot_stale(hs: &PassiveHeaderSnapshot, now: DateTime<Utc>) -> bool {
    // If every window with a reset_at has already passed, or the observation is >1h old, mark stale.
    let reset_passed = hs.windows.iter().any(|w| {
        w.reset_at
            .as_deref()
            .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
            .is_some_and(|dt| dt.with_timezone(&Utc) < now)
    });
    let age_exceeded =
        now.signed_duration_since(hs.observed_at).num_seconds() > STALE_HEADER_SECONDS;
    reset_passed || age_exceeded
}

fn update_latest_mtime(slot: &mut Option<SystemTime>, candidate: Option<SystemTime>) {
    if let Some(t) = candidate
        && slot.is_none_or(|prev| t > prev)
    {
        *slot = Some(t);
    }
}

fn format_window_name(window_seconds: u64, slot_name: Option<&str>) -> String {
    match window_seconds {
        WINDOW_5H_SECS => "5h".to_string(),
        WINDOW_24H_SECS => "24h".to_string(),
        WINDOW_7D_SECS => "7d".to_string(),
        secs if secs.is_multiple_of(86_400) && secs >= 86_400 => format!("{}d", secs / 86_400),
        secs if secs.is_multiple_of(3_600) && secs >= 3_600 => format!("{}h", secs / 3_600),
        secs if secs.is_multiple_of(60) && secs >= 60 => format!("{}m", secs / 60),
        _ => slot_name.unwrap_or("window").to_string(),
    }
}

fn normalize_provider_name(provider: &str) -> String {
    provider.trim().to_ascii_lowercase()
}

fn open_append_private(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn set_owner_only_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_now() -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 12, 31, 12, 0, 0).unwrap()
    }

    #[test]
    fn claude_stats_cache_passive_collection_and_ledger_merge() {
        let home = tempdir().unwrap();
        let data = tempdir().unwrap();
        let now = sample_now();

        let claude_dir = home.path().join(".claude");
        fs::create_dir_all(&claude_dir).unwrap();
        let stats_json = serde_json::json!({
            "version": 1,
            "lastComputedDate": "2026-12-31",
            "unknownFutureField": { "nested": true },
            "modelUsage": {
                "claude-sonnet-4-5": {
                    "inputTokens": 12_000,
                    "outputTokens": 3_500,
                    "cacheReadInputTokens": 40_000,
                    "costUSD": 0.42
                },
                "claude-opus-4-5": {
                    "inputTokens": 5_000,
                    "outputTokens": 1_500,
                    "cacheReadInputTokens": 10_000,
                    "costUSD": 0.58
                }
            },
            "dailyModelTokens": [
                {
                    "date": "2026-12-31",
                    "tokensByModel": { "claude-sonnet-4-5": 15_500 }
                },
                {
                    "date": "2026-12-28",
                    "tokensByModel": { "claude-opus-4-5": 6_500 }
                }
            ],
            "dailyActivity": [
                { "date": "2026-12-31", "messageCount": 14, "sessionCount": 2 },
                { "date": "2026-12-28", "messageCount": 6, "sessionCount": 1 }
            ]
        });
        fs::write(
            claude_dir.join("stats-cache.json"),
            serde_json::to_vec(&stats_json).unwrap(),
        )
        .unwrap();

        let collector = UsageLimitsCollector::new(data.path());
        collector
            .ledger()
            .record(&UsageLedgerRecord {
                ts_ms: now.timestamp_millis() - 60_000,
                provider: "claude".to_string(),
                profile_id: Some("work-sub".to_string()),
                model: Some("claude-sonnet-4-5".to_string()),
                billing_mode: Some("byos_local".to_string()),
                input_tokens: 1_000,
                output_tokens: 500,
                cache_read_tokens: 2_000,
                cache_write_tokens: 0,
                cost_usd: Some(0.05),
            })
            .unwrap();

        let snap = collector.collect_claude_passive(Some(home.path()), now);
        assert!(snap.available);
        assert_eq!(snap.source, UsageDataSource::ClaudeStatsCache);
        assert_eq!(snap.profile_id.as_deref(), Some("work-sub"));
        assert_eq!(snap.total_input_tokens, 17_000);
        assert_eq!(snap.total_output_tokens, 5_000);
        assert_eq!(snap.total_cache_read_tokens, 50_000);
        assert!((snap.total_cost_usd.unwrap() - 1.0).abs() < 1e-6);
        assert!(!snap.stale);

        let w5h = snap.windows.iter().find(|w| w.window_name == "5h").unwrap();
        assert_eq!(w5h.used_tokens, 3_500);
        assert_eq!(w5h.used_requests, 1);

        let w24h = snap
            .windows
            .iter()
            .find(|w| w.window_name == "24h")
            .unwrap();
        assert_eq!(w24h.used_tokens, 15_500);
        assert_eq!(w24h.used_requests, 14);

        let w7d = snap.windows.iter().find(|w| w.window_name == "7d").unwrap();
        assert_eq!(w7d.used_tokens, 22_000);
        assert_eq!(w7d.used_requests, 20);
    }

    #[test]
    fn codex_session_jsonl_extracts_token_usage_and_rate_limits_without_touching_auth() {
        let home = tempdir().unwrap();
        let data = tempdir().unwrap();
        let now = sample_now();

        let codex_dir = home.path().join(".codex");
        let sess_dir = codex_dir
            .join("sessions")
            .join("2026")
            .join("12")
            .join("31");
        fs::create_dir_all(&sess_dir).unwrap();

        // Place a decoy auth.json with invalid JSON that would fail if ever read.
        fs::write(codex_dir.join("auth.json"), "SECRET_TOKEN_NEVER_READ{{{{").unwrap();
        fs::write(
            sess_dir.join("auth-backup.json"),
            r#"{"token_usage":{"input_tokens":9999999}}"#,
        )
        .unwrap();

        let session_lines = [
            r#"{"type":"message","content":"sensitive user prompt that must be ignored"}"#,
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":4200,"output_tokens":1300,"cached_input_tokens":900}},"rate_limits":{"primary":{"used_percent":35.5,"window_minutes":300,"resets_at":1798732800},"secondary":{"used_percent":12.0,"window_minutes":10080,"resets_at":1799280000}}}}"#,
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":6000,"output_tokens":2000,"cached_input_tokens":1500}},"rate_limits":{"primary":{"used_percent":48.0,"window_minutes":300,"resets_at":1798732800},"secondary":{"used_percent":15.0,"window_minutes":10080,"resets_at":1799280000}}}}"#,
        ]
        .join("\n");
        fs::write(sess_dir.join("rollout-20261231.jsonl"), session_lines).unwrap();

        let collector = UsageLimitsCollector::new(data.path());
        let snap = collector.collect_codex_passive(Some(home.path()), now);

        assert!(snap.available);
        assert_eq!(snap.source, UsageDataSource::CodexSessionMetadata);
        // Should take the latest monotonic total_token_usage snapshot (6000/2000/1500), NOT auth-backup.json
        assert_eq!(snap.total_input_tokens, 6_000);
        assert_eq!(snap.total_output_tokens, 2_000);
        assert_eq!(snap.total_cache_read_tokens, 1_500);

        let w5h = snap.windows.iter().find(|w| w.window_name == "5h").unwrap();
        assert_eq!(w5h.utilization_pct, Some(48.0));
        assert!(w5h.reset_at.is_some());

        let w7d = snap.windows.iter().find(|w| w.window_name == "7d").unwrap();
        assert_eq!(w7d.utilization_pct, Some(15.0));
        assert!(w7d.reset_at.is_some());
    }

    #[test]
    fn usage_ledger_append_window_rollup_permissions_and_rotation() {
        let data = tempdir().unwrap();
        let now_ms = sample_now().timestamp_millis();

        // Small rotation threshold to exercise rotation cleanly.
        let ledger = UsageLedger::with_max_bytes(data.path(), 400);

        // 1. Record inside 5h window (2h ago)
        ledger
            .record(&UsageLedgerRecord {
                ts_ms: now_ms - 2 * 3600 * 1000,
                provider: "pi".to_string(),
                profile_id: Some("p1".to_string()),
                model: Some("gpt-5".to_string()),
                billing_mode: Some("byok_api".to_string()),
                input_tokens: 1_000,
                output_tokens: 500,
                cache_read_tokens: 200,
                cache_write_tokens: 100,
                cost_usd: Some(0.10),
            })
            .unwrap();

        // 2. Record inside 24h window but outside 5h (10h ago)
        ledger
            .record(&UsageLedgerRecord {
                ts_ms: now_ms - 10 * 3600 * 1000,
                provider: "pi".to_string(),
                profile_id: Some("p1".to_string()),
                model: Some("gpt-5".to_string()),
                billing_mode: Some("byok_api".to_string()),
                input_tokens: 2_000,
                output_tokens: 1_000,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                cost_usd: Some(0.20),
            })
            .unwrap();

        // 3. Record inside 7d window but outside 24h (3d ago) -> triggers rotation
        ledger
            .record(&UsageLedgerRecord {
                ts_ms: now_ms - 3 * 24 * 3600 * 1000,
                provider: "pi".to_string(),
                profile_id: Some("p1".to_string()),
                model: Some("gpt-5".to_string()),
                billing_mode: Some("byok_api".to_string()),
                input_tokens: 4_000,
                output_tokens: 1_000,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                cost_usd: Some(0.30),
            })
            .unwrap();

        // 4. Record outside 7d window (10d ago)
        ledger
            .record(&UsageLedgerRecord {
                ts_ms: now_ms - 10 * 24 * 3600 * 1000,
                provider: "pi".to_string(),
                profile_id: Some("p1".to_string()),
                model: Some("gpt-5".to_string()),
                billing_mode: Some("byok_api".to_string()),
                input_tokens: 50_000,
                output_tokens: 10_000,
                cache_read_tokens: 0,
                cache_write_tokens: 0,
                cost_usd: Some(2.0),
            })
            .unwrap();

        assert!(ledger.rotated_path().exists(), "ledger should have rotated");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(ledger.ledger_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "active ledger must be 0600");
        }

        let windows = ledger.aggregate_windows("pi", now_ms);
        assert_eq!(windows.len(), 3);
        assert_eq!(windows[0].window_name, "5h");
        assert_eq!(windows[0].used_tokens, 1_800);
        assert_eq!(windows[0].used_requests, 1);

        assert_eq!(windows[1].window_name, "24h");
        assert_eq!(windows[1].used_tokens, 4_800);
        assert_eq!(windows[1].used_requests, 2);

        assert_eq!(windows[2].window_name, "7d");
        assert_eq!(windows[2].used_tokens, 9_800);
        assert_eq!(windows[2].used_requests, 3);
    }

    #[test]
    fn passive_rate_limit_headers_update_windows_without_api_calls() {
        let data = tempdir().unwrap();
        let now = sample_now();
        let collector = UsageLimitsCollector::new(data.path());

        let mut headers = HashMap::new();
        headers.insert(
            "Anthropic-RateLimit-Tokens-Limit".to_string(),
            "100000".to_string(),
        );
        headers.insert(
            "anthropic-ratelimit-tokens-remaining".to_string(),
            "25000".to_string(),
        );
        headers.insert(
            "anthropic-ratelimit-tokens-reset".to_string(),
            "2026-12-31T12:05:00Z".to_string(),
        );
        headers.insert(
            "anthropic-ratelimit-requests-limit".to_string(),
            "100".to_string(),
        );
        headers.insert(
            "anthropic-ratelimit-requests-remaining".to_string(),
            "80".to_string(),
        );

        collector.record_passive_rate_limit_headers_at("claude", &headers, now);

        let snap = collector.collect_claude_passive(None, now);
        assert!(snap.available);
        assert_eq!(snap.source, UsageDataSource::PassiveRateLimitHeader);
        assert!(!snap.stale);

        let rl = snap
            .windows
            .iter()
            .find(|w| w.window_name == "rate_limit")
            .unwrap();
        assert_eq!(rl.limit_tokens, Some(100_000));
        assert_eq!(rl.used_tokens, 75_000);
        assert_eq!(rl.limit_requests, Some(100));
        assert_eq!(rl.used_requests, 20);
        assert_eq!(rl.utilization_pct, Some(75.0));
        assert_eq!(rl.reset_at.as_deref(), Some("2026-12-31T12:05:00+00:00"));
    }

    #[test]
    fn oversized_stats_file_is_rejected_without_panic() {
        let home = tempdir().unwrap();
        let data = tempdir().unwrap();
        let now = sample_now();

        let claude_dir = home.path().join(".claude");
        fs::create_dir_all(&claude_dir).unwrap();
        let big_file = claude_dir.join("stats-cache.json");
        let f = File::create(&big_file).unwrap();
        f.set_len(MAX_STATS_FILE_BYTES + 1024).unwrap();

        let collector = UsageLimitsCollector::new(data.path());
        let snap = collector.collect_claude_passive(Some(home.path()), now);
        assert!(!snap.available);
        assert_eq!(snap.source, UsageDataSource::LocalEdgeLedger);
        assert_eq!(snap.total_input_tokens, 0);
    }

    #[test]
    fn missing_home_dir_and_collect_all_includes_extra_ledger_providers() {
        let data = tempdir().unwrap();
        let now = sample_now();
        let collector = UsageLimitsCollector::new(data.path());

        let harness_usage = LocalHarnessUsage {
            input_tokens: Some(300),
            output_tokens: Some(150),
            cache_read_tokens: Some(50),
            cache_write_tokens: Some(25),
        };
        collector
            .ledger()
            .record(&UsageLedgerRecord::from_harness_usage(
                now.timestamp_millis() - 10_000,
                "gemini",
                None,
                Some("gemini-2.5-pro".to_string()),
                Some("byok_api".to_string()),
                &harness_usage,
                Some(0.01),
            ))
            .unwrap();

        let missing = data.path().join("does-not-exist-home");
        let snapshots = collector.collect_all(Some(&missing), now);

        let names: Vec<&str> = snapshots.iter().map(|s| s.provider.as_str()).collect();
        assert_eq!(names, vec!["claude", "codex", "pi", "gemini"]);
        assert!(!snapshots[0].available);
        assert!(!snapshots[1].available);
        assert!(!snapshots[2].available);
        assert!(snapshots[3].available);
        assert_eq!(snapshots[3].total_input_tokens, 300);
        assert_eq!(snapshots[3].total_output_tokens, 150);
        assert_eq!(snapshots[3].total_cache_read_tokens, 50);

        // Verify camelCase JSON serialization contract
        let serialized = serde_json::to_value(&snapshots[3]).unwrap();
        assert!(serialized.get("totalInputTokens").is_some());
        assert!(serialized.get("collectedAt").is_some());
        assert_eq!(
            serialized.get("source").and_then(Value::as_str),
            Some("localEdgeLedger")
        );
    }

    #[test]
    fn claude_usage_probe_clears_six_routing_vars_keeps_https_proxy_and_preserves_old_windows_on_failure()
    -> Result<(), Box<dyn std::error::Error>> {
        let data = tempdir()?;
        let now = sample_now();
        let proxy_val = format!("{}://{}", "http", "127.0.0.1:7890");
        let relay_val = format!("{}://{}", "https", "relay.local");
        let mut parent_env = HashMap::new();
        parent_env.insert("HTTPS_PROXY".to_string(), proxy_val.clone());
        parent_env.insert("ANTHROPIC_BASE_URL".to_string(), relay_val);
        parent_env.insert("ANTHROPIC_API_KEY".to_string(), "sk-relay".to_string());

        let cmd = build_claude_usage_command_spec(&parent_env);
        assert_eq!(cmd.program, "claude");
        assert!(cmd.args.contains(&"/usage".to_string()));
        assert!(cmd.args.contains(&"--strict-mcp-config".to_string()));
        assert!(cmd.args.contains(&"--no-session-persistence".to_string()));
        assert_eq!(
            cmd.env_overrides.get("HTTPS_PROXY").map(String::as_str),
            Some(proxy_val.as_str())
        );
        assert_eq!(cmd.env_removals.len(), 6);
        for key in CLAUDE_USAGE_CLEARED_ROUTING_VARS {
            assert!(cmd.env_removals.contains(&key.to_string()));
            assert!(!cmd.env_overrides.contains_key(key));
        }
        let settings_idx = cmd.args.iter().position(|a| a == "--settings").unwrap_or(0);
        let settings_val: Value =
            serde_json::from_str(&cmd.args[settings_idx + 1]).unwrap_or(Value::Null);
        for key in CLAUDE_USAGE_CLEARED_ROUTING_VARS {
            assert_eq!(settings_val["env"][key], serde_json::json!(""));
        }

        let collector = UsageLimitsCollector::new(data.path());
        let stream_payload = serde_json::json!({
            "rate_limit_info": {
                "unifiedWindows": {
                    "primary": {
                        "window_name": "5h",
                        "window_seconds": 18000,
                        "used_percent": 42.5,
                        "resets_at": "2026-12-31T16:00:00Z"
                    }
                }
            }
        });
        let Some(fresh) = collector.record_claude_rate_limit_info(&stream_payload, now) else {
            return Err("expected fresh snapshot from rate_limit_info".into());
        };
        assert!(fresh.available);
        assert!(!fresh.stale);
        assert_eq!(fresh.status_label, None);
        assert_eq!(fresh.windows.len(), 1);
        assert_eq!(fresh.windows[0].utilization_pct, Some(42.5));

        let after_fail = collector.apply_subscription_probe_result(
            "claude",
            UsageDataSource::ClaudeUsageCli,
            Err("timeout".to_string()),
            now + chrono::Duration::minutes(5),
        );
        assert!(after_fail.available);
        assert!(after_fail.stale);
        assert_eq!(after_fail.status_label.as_deref(), Some(OUT_OF_DATE_STATUS));
        assert_eq!(after_fail.windows, fresh.windows);
        Ok(())
    }

    #[test]
    fn codex_rpc_drops_expired_windows_and_agy_sets_browser_true() {
        let now = sample_now();
        let req = build_codex_rate_limits_request();
        assert_eq!(req["method"], serde_json::json!("account/rateLimits/read"));

        let codex_resp = serde_json::json!({
            "result": {
                "rateLimits": {
                    "primary": {
                        "used_percent": 60.0,
                        "window_minutes": 300,
                        "resets_at": "2026-12-31T15:00:00Z"
                    },
                    "secondary": {
                        "used_percent": 99.0,
                        "window_minutes": 10080,
                        "resets_at": "2026-12-30T00:00:00Z"
                    }
                }
            }
        });
        let codex_windows = parse_codex_rate_limits_response(&codex_resp, now);
        assert_eq!(codex_windows.len(), 1);
        assert_eq!(codex_windows[0].window_name, "5h");
        assert_eq!(codex_windows[0].utilization_pct, Some(60.0));

        let agy_cmd = build_agy_usage_command_spec(&HashMap::new());
        assert_eq!(agy_cmd.program, "agy");
        assert_eq!(agy_cmd.args, vec!["usage", "--json"]);
        assert_eq!(
            agy_cmd.env_overrides.get("BROWSER").map(String::as_str),
            Some("true")
        );
        let agy_stdout = r#"{"windows":[{"window_name":"5h","window_seconds":18000,"used_percent":25.0,"resets_at":"2026-12-31T17:00:00Z"}]}"#;
        let agy_windows = parse_agy_usage_json(agy_stdout, now);
        assert_eq!(agy_windows.len(), 1);
        assert_eq!(agy_windows[0].utilization_pct, Some(25.0));
    }
}
