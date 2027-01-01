//! ADR-0017 PR-11: Desktop Quick Ask subsystem sunk into `edge-core`.
//!
//! Responsibilities:
//! - Headless-safe `FrontWindowInspector` trait (zero GUI C-FFI, zero Accessibility/ScreenCapture
//!   permission popups, 800ms hard timeout, silent `permission_degraded: true` fallback).
//! - Deterministic, idempotent double-pass `RedactEngine::scrub` covering Bearer/JWT/fdb tokens,
//!   cloud/API keys, PEM private keys, `.env`/DSN secrets, and CN phones / Luhn-valid bank cards.
//! - Per-`server_id` 256-frame / 256 KiB SSE ring buffer + `0700` dir / `0600` `O_NOFOLLOW`
//!   checkpoint persistence for instant reopen recovery, with full memory + disk wipe on
//!   `auth_revoked` / `session_revoked` / `kill_switch` / server switch or delete.
//! - Same-origin SPKI L2 client (`desktop_ops::build_same_origin_http_client`) verifying
//!   `GET /api/v1/capabilities` and streaming native `fdbase`
//!   `POST /api/v1/conversations/{id}/messages/stream` (POST SSE), `POST /api/v1/conversations`,
//!   `POST /api/v1/conversations/{id}/stop`, and `POST /api/v1/approvals/{id}/decide`,
//!   with graceful fallback to `submit_quick_capture(..., mode: "agent")` on 404/405.

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use chrono::Utc;
use futures_util::StreamExt;
use regex::Regex;
use reqwest::header::{ACCEPT, CONTENT_TYPE};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, RwLock};
use tokio_util::sync::CancellationToken;
use tracing::warn;
use uuid::Uuid;

use crate::credentials::{
    atomic_write_private_file, ensure_private_dir, read_regular_file_nofollow,
};
use crate::desktop_ops::{
    QuickCaptureSubmitRequest, attach_server_auth_and_origin, build_same_origin_http_client,
    is_origin_mismatch_error, is_same_server_origin, resolve_space_id_for_origin,
    submit_quick_capture,
};
use crate::ipc::ServerProfile;

pub const QUICK_ASK_MAX_FRAMES: usize = 256;
pub const QUICK_ASK_MAX_BYTES: usize = 256 * 1024;
pub const MAX_CONTEXT_TEXT_CHARS: usize = 4_000;
pub const MAX_META_TEXT_CHARS: usize = 256;
pub const INSPECTOR_TIMEOUT: Duration = Duration::from_millis(800);
const QUICK_ASK_POST_TIMEOUT: Duration = Duration::from_secs(30);
const QUICK_ASK_SSE_TIMEOUT: Duration = Duration::from_secs(300);
const QUICK_ASK_CAP_TIMEOUT: Duration = Duration::from_secs(5);

// --- Front Window Inspector (Headless-Safe, Zero Permission Modal) ---

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RawWindowContext {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_or_process_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clipboard_text: Option<String>,
    #[serde(default)]
    pub permission_degraded: bool,
}

/// Pluggable front-window inspector trait. Must NEVER trigger OS Accessibility or
/// ScreenCapture permission modals and must stay completely free of GUI C-FFI in `edge-core`.
pub trait FrontWindowInspector: Send + Sync {
    fn inspect_front_window(&self, include_clipboard: bool) -> RawWindowContext;
}

/// Safe headless default (Linux server / CI / unpermitted environments).
#[derive(Debug, Default)]
pub struct NoopWindowInspector;

impl FrontWindowInspector for NoopWindowInspector {
    fn inspect_front_window(&self, _include_clipboard: bool) -> RawWindowContext {
        RawWindowContext {
            permission_degraded: true,
            ..Default::default()
        }
    }
}

/// Platform-aware non-blocking inspector using only read-only CLI utilities that do NOT
/// trigger Accessibility/ScreenCapture/Automation modal prompts.
#[derive(Debug, Default)]
pub struct PlatformWindowInspector;

impl FrontWindowInspector for PlatformWindowInspector {
    fn inspect_front_window(&self, include_clipboard: bool) -> RawWindowContext {
        #[cfg(target_os = "macos")]
        {
            inspect_macos_readonly(include_clipboard)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = include_clipboard;
            RawWindowContext {
                permission_degraded: true,
                ..Default::default()
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn inspect_macos_readonly(include_clipboard: bool) -> RawWindowContext {
    use std::process::Command;

    let mut ctx = RawWindowContext::default();
    let mut degraded = true;

    // `lsappinfo front` + `lsappinfo info` reads LaunchServices metadata without invoking
    // System Events or Accessibility APIs (zero TCC modal prompts).
    if let Ok(front_out) = Command::new("/usr/bin/lsappinfo").arg("front").output()
        && front_out.status.success()
    {
        let asn = String::from_utf8_lossy(&front_out.stdout)
            .trim()
            .to_string();
        if !asn.is_empty()
            && let Ok(info_out) = Command::new("/usr/bin/lsappinfo")
                .args(["info", "-only", "name", "-only", "bundleID", &asn])
                .output()
            && info_out.status.success()
        {
            let text = String::from_utf8_lossy(&info_out.stdout);
            for line in text.lines() {
                let trimmed = line.trim();
                if let Some(rest) = trimmed.strip_prefix("\"LSDisplayName\"=") {
                    let val = rest.trim().trim_matches('"').trim();
                    if !val.is_empty() {
                        ctx.app_name = Some(truncate_chars(val, MAX_META_TEXT_CHARS));
                        degraded = false;
                    }
                } else if let Some(rest) = trimmed.strip_prefix("\"CFBundleIdentifier\"=") {
                    let val = rest.trim().trim_matches('"').trim();
                    if !val.is_empty() {
                        ctx.bundle_or_process_id = Some(truncate_chars(val, MAX_META_TEXT_CHARS));
                        degraded = false;
                    }
                }
            }
        }
    }

    if include_clipboard
        && let Ok(pb_out) = Command::new("/usr/bin/pbpaste").output()
        && pb_out.status.success()
    {
        let clip = String::from_utf8_lossy(&pb_out.stdout).trim().to_string();
        if !clip.is_empty() {
            ctx.clipboard_text = Some(truncate_chars(&clip, MAX_CONTEXT_TEXT_CHARS));
        }
    }

    ctx.permission_degraded = degraded;
    ctx
}

pub fn truncate_chars(input: &str, max_chars: usize) -> String {
    let trimmed = input.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    trimmed.chars().take(max_chars).collect()
}

// --- RedactEngine (Deterministic, Idempotent Double-Pass) ---

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedactionResult {
    pub text: String,
    pub redaction_count: usize,
    pub redaction_categories: Vec<String>,
}

struct RedactPatterns {
    private_key: Option<Regex>,
    dsn_secret: Option<Regex>,
    bearer_header: Option<Regex>,
    jwt_token: Option<Regex>,
    fdb_token: Option<Regex>,
    api_key: Option<Regex>,
    env_secret: Option<Regex>,
    cn_phone: Option<Regex>,
    card_candidate: Option<Regex>,
}

fn redact_patterns() -> &'static RedactPatterns {
    static PATTERNS: OnceLock<RedactPatterns> = OnceLock::new();
    PATTERNS.get_or_init(|| RedactPatterns {
        private_key: Regex::new(
            r"(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----",
        )
        .ok(),
        dsn_secret: Regex::new(
            r#"(?i)\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|https?)://[^/\s:@"'<>]+:[^/\s@"'<>]+@[^\s"'<>]+"#,
        )
        .ok(),
        bearer_header: Regex::new(r"(?i)\b(bearer)\s+([A-Za-z0-9._~+/=-]{8,})").ok(),
        jwt_token: Regex::new(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
            .ok(),
        fdb_token: Regex::new(r"\bfdb_(?:pat|tok|node|live|sec|key)_[A-Za-z0-9_-]{8,}\b").ok(),
        api_key: Regex::new(
            r"\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})\b",
        )
        .ok(),
        env_secret: Regex::new(
            r#"(?i)\b([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|ACCESS_KEY|PRIVATE_KEY|TOKEN|AUTH_KEY|CLIENT_SECRET)[A-Z0-9_]*)\s*([=:])\s*([^\s"';,#]+|"[^"\n]*"|'[^'\n]*')"#,
        )
        .ok(),
        cn_phone: Regex::new(r"(^|[^0-9])(1[3-9]\d{9})([^0-9]|$)").ok(),
        card_candidate: Regex::new(r"(^|[^0-9])((?:\d[ -]?){12,18}\d)([^0-9]|$)").ok(),
    })
}

pub fn is_valid_luhn(digits: &str) -> bool {
    let nums: Vec<u32> = digits.chars().filter_map(|c| c.to_digit(10)).collect();
    if !(13..=19).contains(&nums.len()) {
        return false;
    }
    let mut sum = 0u32;
    let mut double = false;
    for &d in nums.iter().rev() {
        let mut v = d;
        if double {
            v *= 2;
            if v > 9 {
                v -= 9;
            }
        }
        sum += v;
        double = !double;
    }
    sum.is_multiple_of(10)
}

pub struct RedactEngine;

impl RedactEngine {
    /// Deterministically and idempotently redacts sensitive credentials and PII.
    pub fn scrub(input: &str) -> RedactionResult {
        if input.is_empty() {
            return RedactionResult {
                text: String::new(),
                redaction_count: 0,
                redaction_categories: Vec::new(),
            };
        }

        let p = redact_patterns();
        let mut out = input.to_string();
        let mut count = 0usize;
        let mut cats: BTreeSet<&'static str> = BTreeSet::new();

        // 1. PEM Private Keys
        if let Some(ref re) = p.private_key {
            let pk_matches = re.find_iter(&out).count();
            if pk_matches > 0 {
                out = re.replace_all(&out, "[REDACTED:PRIVATE_KEY]").into_owned();
                count += pk_matches;
                cats.insert("private_key");
            }
        }

        // 2. DSN with embedded credentials
        if let Some(ref re) = p.dsn_secret {
            let dsn_matches = re.find_iter(&out).count();
            if dsn_matches > 0 {
                out = re.replace_all(&out, "[REDACTED:DSN]").into_owned();
                count += dsn_matches;
                cats.insert("env_secret");
            }
        }

        // 3. Cloud / API Keys (AKIA/ASIA, sk-*, gh[pousr]_*, AIza*)
        if let Some(ref re) = p.api_key {
            let api_matches = re.find_iter(&out).count();
            if api_matches > 0 {
                out = re.replace_all(&out, "[REDACTED:API_KEY]").into_owned();
                count += api_matches;
                cats.insert("api_key");
            }
        }

        // 4. Bearer / JWT / fdb_* tokens
        let mut tok_hits = 0usize;
        if let Some(ref re) = p.bearer_header {
            out = re
                .replace_all(&out, |caps: &regex::Captures<'_>| {
                    let val = &caps[2];
                    if val.starts_with("[REDACTED") {
                        return caps[0].to_string();
                    }
                    tok_hits += 1;
                    format!("{} [REDACTED:TOKEN]", &caps[1])
                })
                .into_owned();
        }
        if let Some(ref re) = p.jwt_token {
            let jwt_hits = re.find_iter(&out).count();
            if jwt_hits > 0 {
                out = re.replace_all(&out, "[REDACTED:TOKEN]").into_owned();
                tok_hits += jwt_hits;
            }
        }
        if let Some(ref re) = p.fdb_token {
            let fdb_hits = re.find_iter(&out).count();
            if fdb_hits > 0 {
                out = re.replace_all(&out, "[REDACTED:TOKEN]").into_owned();
                tok_hits += fdb_hits;
            }
        }
        if tok_hits > 0 {
            count += tok_hits;
            cats.insert("bearer_token");
        }

        // 5. .env / key=value secrets
        let mut env_hits = 0usize;
        if let Some(ref re) = p.env_secret {
            out = re
                .replace_all(&out, |caps: &regex::Captures<'_>| {
                    let val = caps[3].trim_matches(|c| c == '"' || c == '\'');
                    if val.starts_with("[REDACTED") {
                        return caps[0].to_string();
                    }
                    env_hits += 1;
                    format!("{}{}[REDACTED:SECRET]", &caps[1], &caps[2])
                })
                .into_owned();
        }
        if env_hits > 0 {
            count += env_hits;
            cats.insert("env_secret");
        }

        // 6. Bank cards (13-19 digits, Luhn validated) — run before CN phone to avoid partial overlap
        let mut card_hits = 0usize;
        if let Some(ref re) = p.card_candidate {
            out = re
                .replace_all(&out, |caps: &regex::Captures<'_>| {
                    let digits: String = caps[2].chars().filter(|c| c.is_ascii_digit()).collect();
                    if is_valid_luhn(&digits) {
                        card_hits += 1;
                        format!("{}[REDACTED:CARD]{}", &caps[1], &caps[3])
                    } else {
                        caps[0].to_string()
                    }
                })
                .into_owned();
        }
        if card_hits > 0 {
            count += card_hits;
            cats.insert("pii_card");
        }

        // 7. CN 11-digit mobile phones (run in loop to handle adjacent comma-separated numbers)
        let mut phone_hits = 0usize;
        if let Some(ref re) = p.cn_phone {
            loop {
                let mut pass_hits = 0usize;
                out = re
                    .replace_all(&out, |caps: &regex::Captures<'_>| {
                        pass_hits += 1;
                        format!("{}[REDACTED:PHONE]{}", &caps[1], &caps[3])
                    })
                    .into_owned();
                phone_hits += pass_hits;
                if pass_hits == 0 {
                    break;
                }
            }
        }
        if phone_hits > 0 {
            count += phone_hits;
            cats.insert("pii_phone");
        }

        RedactionResult {
            text: out,
            redaction_count: count,
            redaction_categories: cats.into_iter().map(ToString::to_string).collect(),
        }
    }
}

// --- IPC Request / Response Models ---

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskContextRequest {
    #[serde(default, alias = "explicit_opt_in")]
    pub explicit_opt_in: bool,
    #[serde(default, alias = "include_clipboard")]
    pub include_clipboard: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskContextPreview {
    pub explicit_opt_in: bool,
    pub permission_degraded: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_or_process_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clipboard_text: Option<String>,
    pub redaction_count: usize,
    pub redaction_categories: Vec<String>,
    pub captured_at: String,
}

pub fn scrub_window_context(
    raw: RawWindowContext,
    explicit_opt_in: bool,
) -> QuickAskContextPreview {
    let mut total_count = 0usize;
    let mut cats: BTreeSet<String> = BTreeSet::new();

    let mut scrub_opt = |opt: Option<String>, limit: usize| -> Option<String> {
        let s = opt?;
        let trimmed = truncate_chars(&s, limit);
        if trimmed.is_empty() {
            return None;
        }
        let res = RedactEngine::scrub(&trimmed);
        total_count += res.redaction_count;
        for c in res.redaction_categories {
            cats.insert(c);
        }
        Some(res.text)
    };

    QuickAskContextPreview {
        explicit_opt_in,
        permission_degraded: raw.permission_degraded,
        app_name: raw
            .app_name
            .map(|s| truncate_chars(&s, MAX_META_TEXT_CHARS))
            .filter(|s| !s.is_empty()),
        bundle_or_process_id: raw
            .bundle_or_process_id
            .map(|s| truncate_chars(&s, MAX_META_TEXT_CHARS))
            .filter(|s| !s.is_empty()),
        window_title: scrub_opt(raw.window_title, MAX_META_TEXT_CHARS),
        selected_text: scrub_opt(raw.selected_text, MAX_CONTEXT_TEXT_CHARS),
        clipboard_text: scrub_opt(raw.clipboard_text, MAX_CONTEXT_TEXT_CHARS),
        redaction_count: total_count,
        redaction_categories: cats.into_iter().collect(),
        captured_at: Utc::now().to_rfc3339(),
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskStreamRequest {
    #[serde(alias = "server_id")]
    pub server_id: String,
    pub prompt: String,
    #[serde(default, alias = "run_id")]
    pub run_id: Option<String>,
    #[serde(default, alias = "conversation_id")]
    pub conversation_id: Option<String>,
    #[serde(default, alias = "space_id")]
    pub space_id: Option<String>,
    #[serde(default)]
    pub steer: bool,
    #[serde(default)]
    pub context: Option<QuickAskContextPreview>,
    #[serde(default, alias = "cookie_header")]
    pub cookie_header: Option<String>,
}

/// Capabilities probe result from `GET /api/v1/capabilities`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskCapabilities {
    pub ok: bool,
    pub status: u16,
    pub origin_mismatch: bool,
    pub auth_revoked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_desktop_version: Option<String>,
    #[serde(default)]
    pub enabled_plugins: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskStreamResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    pub status: String,
    pub steered: bool,
    pub fallback: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_route: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_plugin_slug: Option<String>,
    pub redaction_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_detail: Option<String>,
}

impl QuickAskStreamResponse {
    pub fn err(code: &str, detail: Option<&str>) -> Self {
        Self {
            ok: false,
            run_id: None,
            conversation_id: None,
            status: "failed".to_string(),
            steered: false,
            fallback: false,
            fallback_route: None,
            missing_plugin_slug: None,
            redaction_count: 0,
            error_code: Some(code.to_string()),
            raw_detail: detail.map(ToString::to_string),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskClarifyRequest {
    #[serde(alias = "server_id")]
    pub server_id: String,
    #[serde(alias = "run_id")]
    pub run_id: String,
    #[serde(alias = "question_id")]
    pub question_id: String,
    pub answer: String,
    #[serde(default, alias = "option_id")]
    pub option_id: Option<String>,
    #[serde(default, alias = "cookie_header")]
    pub cookie_header: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskClarifyResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_detail: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskClearRequest {
    #[serde(alias = "server_id")]
    pub server_id: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskSnapshotQuery {
    #[serde(alias = "server_id")]
    pub server_id: Option<String>,
}

// --- 256-Frame / 256 KiB Ring Buffer & Checkpoint Persistence ---

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskFrame {
    pub seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    pub kind: String,
    pub timestamp: String,
    pub payload: serde_json::Value,
    #[serde(default)]
    pub approx_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickAskSnapshot {
    pub server_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_event_id: Option<String>,
    pub next_seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_clarify: Option<serde_json::Value>,
    pub frames: VecDeque<QuickAskFrame>,
    pub total_bytes: usize,
    pub updated_at: String,
}

impl QuickAskSnapshot {
    pub fn empty(server_id: impl Into<String>) -> Self {
        Self {
            server_id: server_id.into(),
            run_id: None,
            conversation_id: None,
            status: "idle".to_string(),
            last_event_id: None,
            next_seq: 1,
            pending_clarify: None,
            frames: VecDeque::new(),
            total_bytes: 0,
            updated_at: Utc::now().to_rfc3339(),
        }
    }

    /// Appends a frame while strictly enforcing the 256-frame and 256 KiB ring-buffer ceilings.
    pub fn push_frame(
        &mut self,
        event_id: Option<String>,
        kind: impl Into<String>,
        payload: serde_json::Value,
    ) -> QuickAskFrame {
        let kind_str = kind.into();
        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        let payload_bytes = serde_json::to_vec(&payload).map(|v| v.len()).unwrap_or(16);
        let approx_bytes = payload_bytes
            .saturating_add(kind_str.len())
            .saturating_add(event_id.as_ref().map_or(0, String::len))
            .saturating_add(64);
        if let Some(ref eid) = event_id
            && !eid.trim().is_empty()
        {
            self.last_event_id = Some(eid.trim().to_string());
        }
        let frame = QuickAskFrame {
            seq,
            event_id,
            kind: kind_str,
            timestamp: Utc::now().to_rfc3339(),
            payload,
            approx_bytes,
        };
        self.total_bytes = self.total_bytes.saturating_add(frame.approx_bytes);
        self.frames.push_back(frame.clone());
        self.enforce_bounds();
        self.updated_at = Utc::now().to_rfc3339();
        frame
    }

    fn enforce_bounds(&mut self) {
        while self.frames.len() > QUICK_ASK_MAX_FRAMES
            || (self.total_bytes > QUICK_ASK_MAX_BYTES && self.frames.len() > 1)
        {
            if let Some(evicted) = self.frames.pop_front() {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.approx_bytes);
            } else {
                break;
            }
        }
    }
}

fn checkpoint_file_path(data_dir: &Path, server_id: &str) -> PathBuf {
    let hash = hex::encode(Sha256::digest(server_id.as_bytes()));
    data_dir
        .join("quick-ask")
        .join(format!("{}.json", &hash[..16]))
}

fn save_checkpoint_sync(data_dir: &Path, snap: &QuickAskSnapshot) {
    let dir = data_dir.join("quick-ask");
    if ensure_private_dir(&dir).is_err() {
        return;
    }
    let path = checkpoint_file_path(data_dir, &snap.server_id);
    if let Ok(mut text) = serde_json::to_string(snap) {
        text.push('\n');
        let _ = atomic_write_private_file(&path, text.as_bytes());
    }
}

fn load_checkpoint_sync(data_dir: &Path, server_id: &str) -> Option<QuickAskSnapshot> {
    let path = checkpoint_file_path(data_dir, server_id);
    let raw = read_regular_file_nofollow(&path).ok()?;
    let mut snap: QuickAskSnapshot = serde_json::from_str(&raw).ok()?;
    if snap.server_id != server_id {
        return None;
    }
    snap.enforce_bounds();
    Some(snap)
}

fn remove_checkpoint_sync(data_dir: &Path, server_id: &str) {
    let path = checkpoint_file_path(data_dir, server_id);
    let _ = std::fs::remove_file(path);
}

// --- QuickAskManager ---

pub type QuickAskEmitFn = Arc<dyn Fn(&str, serde_json::Value) + Send + Sync>;

pub struct QuickAskManager {
    data_dir: Option<PathBuf>,
    inspector: Arc<dyn FrontWindowInspector>,
    states: RwLock<HashMap<String, QuickAskSnapshot>>,
    active_streams: Mutex<HashMap<String, CancellationToken>>,
    checkpoint_io_lock: Mutex<()>,
}

impl QuickAskManager {
    pub fn new(data_dir: Option<PathBuf>) -> Arc<Self> {
        Self::with_inspector(data_dir, Arc::new(PlatformWindowInspector))
    }

    pub fn with_inspector(
        data_dir: Option<PathBuf>,
        inspector: Arc<dyn FrontWindowInspector>,
    ) -> Arc<Self> {
        Arc::new(Self {
            data_dir,
            inspector,
            states: RwLock::new(HashMap::new()),
            active_streams: Mutex::new(HashMap::new()),
            checkpoint_io_lock: Mutex::new(()),
        })
    }

    /// Captures front-window context ONLY when `req.explicit_opt_in == true`.
    /// Default (`false`) performs zero OS inspection and zero clipboard reads.
    pub async fn capture_context(&self, req: QuickAskContextRequest) -> QuickAskContextPreview {
        if !req.explicit_opt_in {
            return QuickAskContextPreview {
                explicit_opt_in: false,
                permission_degraded: false,
                captured_at: Utc::now().to_rfc3339(),
                ..Default::default()
            };
        }
        let inspector = self.inspector.clone();
        let include_clip = req.include_clipboard;
        let raw = match tokio::time::timeout(
            INSPECTOR_TIMEOUT,
            tokio::task::spawn_blocking(move || inspector.inspect_front_window(include_clip)),
        )
        .await
        {
            Ok(Ok(ctx)) => ctx,
            _ => RawWindowContext {
                permission_degraded: true,
                ..Default::default()
            },
        };
        scrub_window_context(raw, true)
    }

    pub async fn snapshot(&self, server_id: &str) -> QuickAskSnapshot {
        let sid = server_id.trim();
        if sid.is_empty() {
            return QuickAskSnapshot::empty("");
        }
        if let Some(existing) = self.states.read().await.get(sid).cloned() {
            return existing;
        }
        if let Some(dir) = self.data_dir.clone() {
            let sid_owned = sid.to_string();
            if let Ok(Some(loaded)) =
                tokio::task::spawn_blocking(move || load_checkpoint_sync(&dir, &sid_owned)).await
            {
                self.states
                    .write()
                    .await
                    .insert(sid.to_string(), loaded.clone());
                return loaded;
            }
        }
        QuickAskSnapshot::empty(sid)
    }

    /// Cancels any active SSE stream for `server_id`, wipes in-memory ring buffer, and
    /// deletes the persisted checkpoint file on disk.
    pub async fn clear_server(&self, server_id: &str) {
        let sid = server_id.trim();
        if sid.is_empty() {
            return;
        }
        if let Some(tok) = self.active_streams.lock().await.remove(sid) {
            tok.cancel();
        }
        let _io_guard = self.checkpoint_io_lock.lock().await;
        self.states.write().await.remove(sid);
        if let Some(dir) = self.data_dir.clone() {
            let sid_owned = sid.to_string();
            let _ =
                tokio::task::spawn_blocking(move || remove_checkpoint_sync(&dir, &sid_owned)).await;
        }
    }

    async fn persist_snapshot(&self, snap: QuickAskSnapshot) {
        let Some(dir) = self.data_dir.clone() else {
            return;
        };
        let _io_guard = self.checkpoint_io_lock.lock().await;
        if !self.states.read().await.contains_key(&snap.server_id) {
            return;
        }
        let _ = tokio::task::spawn_blocking(move || save_checkpoint_sync(&dir, &snap)).await;
    }

    /// Probes `GET /api/v1/capabilities` with `X-Client-Version` and `X-Client-Platform` headers
    /// so Quick Ask can verify authentication, origin integrity, and server capabilities before streaming.
    pub async fn check_capabilities(
        &self,
        server: &ServerProfile,
        bearer_token: Option<&str>,
        cookie_header: Option<&str>,
    ) -> QuickAskCapabilities {
        let Ok(client) = build_same_origin_http_client(
            &server.url,
            server.pinned_cert_spki_sha256.as_deref(),
            QUICK_ASK_CAP_TIMEOUT,
        ) else {
            return QuickAskCapabilities::default();
        };
        let cap_url = format!("{}/api/v1/capabilities", server.url.trim_end_matches('/'));
        let req = attach_server_auth_and_origin(
            client
                .get(&cap_url)
                .header(ACCEPT, "application/json")
                .header("X-Client-Version", env!("CARGO_PKG_VERSION"))
                .header("X-Client-Platform", "desktop"),
            &server.url,
            bearer_token,
            cookie_header,
            false,
        );
        match req.send().await {
            Ok(resp) => {
                if !is_same_server_origin(resp.url().as_str(), &server.url) {
                    return QuickAskCapabilities {
                        origin_mismatch: true,
                        ..Default::default()
                    };
                }
                let sc = resp.status().as_u16();
                if sc == 401 || sc == 403 {
                    return QuickAskCapabilities {
                        status: sc,
                        auth_revoked: true,
                        ..Default::default()
                    };
                }
                if !resp.status().is_success() {
                    return QuickAskCapabilities {
                        status: sc,
                        ..Default::default()
                    };
                }
                let parsed = resp.json::<serde_json::Value>().await.unwrap_or_default();
                let str_field = |k1: &str, k2: &str| {
                    parsed
                        .get(k1)
                        .or_else(|| parsed.get(k2))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                };
                let min_desktop = parsed
                    .get("min_client_version")
                    .and_then(|v| v.get("desktop"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .or_else(|| str_field("min_desktop_version", "minDesktopVersion"));
                let enabled_plugins = parsed
                    .get("enabled_plugins")
                    .and_then(|v| v.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|v| v.as_str().map(ToString::to_string))
                            .collect()
                    })
                    .unwrap_or_default();
                QuickAskCapabilities {
                    ok: true,
                    status: sc,
                    origin_mismatch: false,
                    auth_revoked: false,
                    server_version: str_field("server_version", "serverVersion")
                        .or_else(|| str_field("version", "version")),
                    api_version: str_field("api_version", "apiVersion"),
                    min_desktop_version: min_desktop,
                    enabled_plugins,
                }
            }
            Err(err) => QuickAskCapabilities {
                origin_mismatch: is_origin_mismatch_error(&err),
                ..Default::default()
            },
        }
    }

    async fn resolve_or_create_conversation(
        &self,
        client: &reqwest::Client,
        server: &ServerProfile,
        auth: (Option<&str>, Option<&str>),
        requested_conv_id: Option<&str>,
        requested_space_id: Option<&str>,
        title_hint: &str,
    ) -> Result<String, Box<QuickAskStreamResponse>> {
        let (bearer_token, cookie_header) = auth;
        if let Some(cid) = requested_conv_id.map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(cid.to_string());
        }
        let base = server.url.trim_end_matches('/');
        let space_id = match requested_space_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(s) => {
                resolve_space_id_for_origin(client, &server.url, bearer_token, cookie_header, s)
                    .await
            }
            None => {
                resolve_space_id_for_origin(
                    client,
                    &server.url,
                    bearer_token,
                    cookie_header,
                    "default",
                )
                .await
            }
        };
        let title = truncate_chars(title_hint, 72);
        let conv_url = format!("{base}/api/v1/conversations");
        let resp = attach_server_auth_and_origin(
            client
                .post(&conv_url)
                .header(ACCEPT, "application/json")
                .header(CONTENT_TYPE, "application/json")
                .json(&serde_json::json!({
                    "space_id": space_id,
                    "title": if title.is_empty() { "Quick Ask" } else { &title },
                })),
            &server.url,
            bearer_token,
            cookie_header,
            true,
        )
        .send()
        .await
        .map_err(|err| {
            Box::new(if is_origin_mismatch_error(&err) {
                QuickAskStreamResponse::err("ORIGIN_MISMATCH", None)
            } else {
                QuickAskStreamResponse::err("SERVER_UNREACHABLE", Some(&err.to_string()))
            })
        })?;

        if !is_same_server_origin(resp.url().as_str(), &server.url) {
            return Err(Box::new(QuickAskStreamResponse::err(
                "ORIGIN_MISMATCH",
                None,
            )));
        }
        let sc = resp.status().as_u16();
        if sc == 401 || sc == 403 {
            self.clear_server(&server.id).await;
            return Err(Box::new(QuickAskStreamResponse::err(
                "AUTH_REVOKED",
                Some(&format!("HTTP_{sc}")),
            )));
        }
        if sc == 404 || sc == 405 {
            return Err(Box::new(QuickAskStreamResponse {
                ok: false,
                run_id: None,
                conversation_id: None,
                status: "fallback_needed".to_string(),
                steered: false,
                fallback: true,
                fallback_route: None,
                missing_plugin_slug: None,
                redaction_count: 0,
                error_code: Some(format!("HTTP_{sc}")),
                raw_detail: None,
            }));
        }
        if !resp.status().is_success() {
            return Err(Box::new(QuickAskStreamResponse::err(
                "RUN_CREATE_FAILED",
                Some(&format!("HTTP_{sc}")),
            )));
        }
        let parsed: serde_json::Value = resp.json().await.unwrap_or_default();
        parsed
            .get("id")
            .or_else(|| parsed.get("conversation_id"))
            .or_else(|| parsed.get("conversationId"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .ok_or_else(|| {
                Box::new(QuickAskStreamResponse::err(
                    "INVALID_SERVER_RESPONSE",
                    Some("missing_conversation_id"),
                ))
            })
    }

    /// Starts or steers a Quick Ask stream via native `fdbase`
    /// `GET /api/v1/capabilities` + `POST /api/v1/conversations/{id}/messages/stream` (POST SSE),
    /// applying idempotent second-pass redaction and streaming SSE frames into the 256-frame / 256 KiB ring buffer.
    pub async fn start_or_steer_stream(
        self: &Arc<Self>,
        server: &ServerProfile,
        bearer_token: Option<&str>,
        req: QuickAskStreamRequest,
        emit_fn: QuickAskEmitFn,
    ) -> QuickAskStreamResponse {
        let trimmed_prompt = req.prompt.trim();
        if trimmed_prompt.is_empty() {
            return QuickAskStreamResponse::err("INVALID_INPUT", Some("prompt_required"));
        }

        // Second-pass idempotent redaction on prompt and any attached opt-in context.
        let scrubbed_prompt = RedactEngine::scrub(trimmed_prompt);
        let mut total_redactions = scrubbed_prompt.redaction_count;
        let scrubbed_ctx = req.context.and_then(|ctx| {
            if !ctx.explicit_opt_in {
                return None;
            }
            let res = scrub_window_context(
                RawWindowContext {
                    app_name: ctx.app_name,
                    bundle_or_process_id: ctx.bundle_or_process_id,
                    window_title: ctx.window_title,
                    selected_text: ctx.selected_text,
                    clipboard_text: ctx.clipboard_text,
                    permission_degraded: ctx.permission_degraded,
                },
                true,
            );
            total_redactions += res.redaction_count;
            Some(res)
        });

        // 1. Verify `/api/v1/capabilities` handshake (detects origin mismatch & revoked auth).
        let caps = self
            .check_capabilities(server, bearer_token, req.cookie_header.as_deref())
            .await;
        if caps.origin_mismatch {
            return QuickAskStreamResponse::err("ORIGIN_MISMATCH", None);
        }
        if caps.auth_revoked {
            self.clear_server(&server.id).await;
            return QuickAskStreamResponse::err(
                "AUTH_REVOKED",
                Some(&format!("HTTP_{}", caps.status)),
            );
        }

        let post_client = match build_same_origin_http_client(
            &server.url,
            server.pinned_cert_spki_sha256.as_deref(),
            QUICK_ASK_POST_TIMEOUT,
        ) {
            Ok(c) => c,
            Err(err) => {
                return QuickAskStreamResponse::err("CERT_INVALID", Some(&err.to_string()));
            }
        };
        let sse_client = match build_same_origin_http_client(
            &server.url,
            server.pinned_cert_spki_sha256.as_deref(),
            QUICK_ASK_SSE_TIMEOUT,
        ) {
            Ok(c) => c,
            Err(err) => {
                return QuickAskStreamResponse::err("CERT_INVALID", Some(&err.to_string()));
            }
        };

        let existing_conv_id = if req.steer {
            self.states
                .read()
                .await
                .get(&server.id)
                .and_then(|s| s.conversation_id.clone())
        } else {
            None
        };
        let requested_conv = req
            .conversation_id
            .as_deref()
            .or(existing_conv_id.as_deref());

        let conversation_id = match self
            .resolve_or_create_conversation(
                &post_client,
                server,
                (bearer_token, req.cookie_header.as_deref()),
                requested_conv,
                req.space_id.as_deref(),
                &scrubbed_prompt.text,
            )
            .await
        {
            Ok(cid) => cid,
            Err(err_resp) if err_resp.fallback => {
                return self
                    .fallback_to_quick_capture(
                        server,
                        bearer_token,
                        scrubbed_prompt.text,
                        req.cookie_header,
                        total_redactions,
                    )
                    .await;
            }
            Err(err_resp) => return *err_resp,
        };

        let base = server.url.trim_end_matches('/');
        let safe_cid = sanitize_path_segment(&conversation_id);
        if safe_cid.is_empty() {
            return QuickAskStreamResponse::err("INVALID_INPUT", Some("invalid_conversation_id"));
        }

        // If steering an active conversation stream, cancel local consumer & fire best-effort `/stop`.
        if req.steer {
            if let Some(prev) = self.active_streams.lock().await.remove(&server.id) {
                prev.cancel();
            }
            let stop_url = format!("{base}/api/v1/conversations/{safe_cid}/stop");
            let _ = attach_server_auth_and_origin(
                post_client
                    .post(&stop_url)
                    .header(ACCEPT, "application/json")
                    .header(CONTENT_TYPE, "application/json")
                    .body("{}"),
                &server.url,
                bearer_token,
                req.cookie_header.as_deref(),
                true,
            )
            .send()
            .await;
        }

        let content = format_message_content(&scrubbed_prompt.text, scrubbed_ctx.as_ref());
        let stream_url = format!("{base}/api/v1/conversations/{safe_cid}/messages/stream");
        let resp = match attach_server_auth_and_origin(
            sse_client
                .post(&stream_url)
                .header(ACCEPT, "text/event-stream")
                .header(CONTENT_TYPE, "application/json")
                .header("X-Client-Version", env!("CARGO_PKG_VERSION"))
                .header("X-Client-Platform", "desktop")
                .json(&serde_json::json!({ "content": content })),
            &server.url,
            bearer_token,
            req.cookie_header.as_deref(),
            true,
        )
        .send()
        .await
        {
            Ok(r) => r,
            Err(err) => {
                if is_origin_mismatch_error(&err) {
                    return QuickAskStreamResponse::err("ORIGIN_MISMATCH", None);
                }
                return QuickAskStreamResponse::err("SERVER_UNREACHABLE", Some(&err.to_string()));
            }
        };

        if !is_same_server_origin(resp.url().as_str(), &server.url) {
            return QuickAskStreamResponse::err("ORIGIN_MISMATCH", None);
        }
        let status_code = resp.status().as_u16();
        if status_code == 401 || status_code == 403 {
            self.clear_server(&server.id).await;
            return QuickAskStreamResponse::err(
                "AUTH_REVOKED",
                Some(&format!("HTTP_{status_code}")),
            );
        }
        if status_code == 404 || status_code == 405 {
            return self
                .fallback_to_quick_capture(
                    server,
                    bearer_token,
                    scrubbed_prompt.text,
                    req.cookie_header,
                    total_redactions,
                )
                .await;
        }
        if !resp.status().is_success() {
            let code = if req.steer {
                "STEER_FAILED"
            } else {
                "RUN_CREATE_FAILED"
            };
            return QuickAskStreamResponse::err(code, Some(&format!("HTTP_{status_code}")));
        }

        let run_id = req
            .run_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("msg-{}", &Uuid::new_v4().simple().to_string()[..12]));

        // Cancel any previous SSE consumer for this server and initialize/append snapshot state.
        if let Some(prev) = self.active_streams.lock().await.remove(&server.id) {
            prev.cancel();
        }
        if req.steer {
            let frame_payload = serde_json::json!({
                "serverId": server.id,
                "runId": run_id,
                "conversationId": conversation_id,
                "prompt": scrubbed_prompt.text,
            });
            self.record_and_emit(
                &server.id,
                None,
                "user_steer",
                frame_payload,
                Some("running"),
                &emit_fn,
            )
            .await;
        } else {
            let snap = {
                let mut states = self.states.write().await;
                let mut s = QuickAskSnapshot::empty(&server.id);
                s.run_id = Some(run_id.clone());
                s.conversation_id = Some(conversation_id.clone());
                s.status = "running".to_string();
                s.push_frame(
                    None,
                    "run_started",
                    serde_json::json!({
                        "serverId": server.id,
                        "runId": run_id,
                        "conversationId": conversation_id,
                        "prompt": scrubbed_prompt.text,
                    }),
                );
                states.insert(server.id.clone(), s.clone());
                s
            };
            self.persist_snapshot(snap.clone()).await;
            if let Some(first) = snap.frames.back() {
                emit_fn(
                    "quick_ask_frame",
                    serde_json::json!({
                        "serverId": server.id,
                        "runId": run_id,
                        "conversationId": conversation_id,
                        "status": "running",
                        "frame": first,
                    }),
                );
            }
        }

        let cancel = CancellationToken::new();
        self.active_streams
            .lock()
            .await
            .insert(server.id.clone(), cancel.clone());

        let mgr = Arc::clone(self);
        let server_id_owned = server.id.clone();
        tokio::spawn(async move {
            mgr.consume_post_sse_response(server_id_owned, resp, cancel, emit_fn)
                .await;
        });

        QuickAskStreamResponse {
            ok: true,
            run_id: Some(run_id),
            conversation_id: Some(conversation_id),
            status: "running".to_string(),
            steered: req.steer,
            fallback: false,
            fallback_route: None,
            missing_plugin_slug: None,
            redaction_count: total_redactions,
            error_code: None,
            raw_detail: None,
        }
    }

    async fn fallback_to_quick_capture(
        &self,
        server: &ServerProfile,
        bearer_token: Option<&str>,
        scrubbed_prompt: String,
        cookie_header: Option<String>,
        redaction_count: usize,
    ) -> QuickAskStreamResponse {
        let fb = submit_quick_capture(
            server,
            bearer_token,
            QuickCaptureSubmitRequest {
                server_id: server.id.clone(),
                mode: "agent".to_string(),
                text: scrubbed_prompt,
                title: None,
                space_slug: None,
                cookie_header,
                image_data_url: None,
            },
        )
        .await;
        QuickAskStreamResponse {
            ok: fb.ok,
            run_id: None,
            conversation_id: None,
            status: "fallback".to_string(),
            steered: false,
            fallback: true,
            fallback_route: fb.route,
            missing_plugin_slug: fb.missing_plugin_slug,
            redaction_count,
            error_code: fb.error_code,
            raw_detail: fb.raw_detail,
        }
    }

    /// Submits an inline HITL approval/clarification decision via native `fdbase`
    /// `POST /api/v1/approvals/{id}/decide`.
    pub async fn submit_clarify(
        &self,
        server: &ServerProfile,
        bearer_token: Option<&str>,
        req: QuickAskClarifyRequest,
        emit_fn: QuickAskEmitFn,
    ) -> QuickAskClarifyResponse {
        let rid = sanitize_path_segment(&req.run_id);
        let qid = sanitize_path_segment(&req.question_id);
        if rid.is_empty() || qid.is_empty() || req.answer.trim().is_empty() {
            return QuickAskClarifyResponse {
                ok: false,
                error_code: Some("INVALID_INPUT".to_string()),
                raw_detail: Some("runId, questionId, and answer are required".to_string()),
            };
        }
        let scrubbed = RedactEngine::scrub(req.answer.trim());
        let client = match build_same_origin_http_client(
            &server.url,
            server.pinned_cert_spki_sha256.as_deref(),
            QUICK_ASK_POST_TIMEOUT,
        ) {
            Ok(c) => c,
            Err(err) => {
                return QuickAskClarifyResponse {
                    ok: false,
                    error_code: Some("CERT_INVALID".to_string()),
                    raw_detail: Some(err.to_string()),
                };
            }
        };

        let decision = classify_approval_decision(&scrubbed.text, req.option_id.as_deref());
        let url = format!(
            "{}/api/v1/approvals/{qid}/decide",
            server.url.trim_end_matches('/')
        );
        let body = serde_json::json!({
            "decision": decision,
            "note": scrubbed.text,
        });

        let resp = match attach_server_auth_and_origin(
            client
                .post(&url)
                .header(ACCEPT, "application/json")
                .header(CONTENT_TYPE, "application/json")
                .json(&body),
            &server.url,
            bearer_token,
            req.cookie_header.as_deref(),
            true,
        )
        .send()
        .await
        {
            Ok(r) => r,
            Err(err) => {
                let code = if is_origin_mismatch_error(&err) {
                    "ORIGIN_MISMATCH"
                } else {
                    "SERVER_UNREACHABLE"
                };
                return QuickAskClarifyResponse {
                    ok: false,
                    error_code: Some(code.to_string()),
                    raw_detail: Some(err.to_string()),
                };
            }
        };

        if !is_same_server_origin(resp.url().as_str(), &server.url) {
            return QuickAskClarifyResponse {
                ok: false,
                error_code: Some("ORIGIN_MISMATCH".to_string()),
                raw_detail: None,
            };
        }
        let sc = resp.status().as_u16();
        if sc == 401 || sc == 403 {
            self.clear_server(&server.id).await;
            return QuickAskClarifyResponse {
                ok: false,
                error_code: Some("AUTH_REVOKED".to_string()),
                raw_detail: Some(format!("HTTP_{sc}")),
            };
        }
        if !resp.status().is_success() {
            return QuickAskClarifyResponse {
                ok: false,
                error_code: Some("CLARIFY_FAILED".to_string()),
                raw_detail: Some(format!("HTTP_{sc}")),
            };
        }

        {
            let mut states = self.states.write().await;
            if let Some(st) = states.get_mut(&server.id) {
                st.pending_clarify = None;
                st.status = "running".to_string();
            }
        }
        self.record_and_emit(
            &server.id,
            None,
            "clarify_submitted",
            serde_json::json!({
                "serverId": server.id,
                "runId": req.run_id,
                "questionId": req.question_id,
                "decision": decision,
                "answer": scrubbed.text,
            }),
            Some("running"),
            &emit_fn,
        )
        .await;

        QuickAskClarifyResponse {
            ok: true,
            error_code: None,
            raw_detail: None,
        }
    }

    async fn record_and_emit(
        &self,
        server_id: &str,
        event_id: Option<String>,
        kind: &str,
        payload: serde_json::Value,
        new_status: Option<&str>,
        emit_fn: &QuickAskEmitFn,
    ) {
        let (frame, snap_clone, run_id, conv_id, status_str) = {
            let mut states = self.states.write().await;
            let entry = states
                .entry(server_id.to_string())
                .or_insert_with(|| QuickAskSnapshot::empty(server_id));
            if let Some(st) = new_status {
                entry.status = st.to_string();
            }
            if kind == "message_started" {
                if let Some(mid) = payload.get("message_id").and_then(|v| v.as_str())
                    && !mid.trim().is_empty()
                {
                    entry.run_id = Some(mid.trim().to_string());
                }
                if let Some(cid) = payload.get("conversation_id").and_then(|v| v.as_str())
                    && !cid.trim().is_empty()
                {
                    entry.conversation_id = Some(cid.trim().to_string());
                }
            }
            if matches!(
                kind,
                "clarify_request" | "clarify" | "question" | "approval_required"
            ) {
                entry.pending_clarify = Some(payload.clone());
                entry.status = "waiting_clarify".to_string();
            }
            let frame = entry.push_frame(event_id, kind, payload);
            (
                frame,
                entry.clone(),
                entry.run_id.clone(),
                entry.conversation_id.clone(),
                entry.status.clone(),
            )
        };
        self.persist_snapshot(snap_clone).await;
        emit_fn(
            "quick_ask_frame",
            serde_json::json!({
                "serverId": server_id,
                "runId": run_id,
                "conversationId": conv_id,
                "status": status_str,
                "frame": frame,
            }),
        );
    }

    async fn consume_post_sse_response(
        self: Arc<Self>,
        server_id: String,
        resp: reqwest::Response,
        cancel: CancellationToken,
        emit_fn: QuickAskEmitFn,
    ) {
        let mut stream = resp.bytes_stream();
        let mut parser = SseLineParser::default();
        let mut terminal = false;

        loop {
            let next_chunk = tokio::select! {
                _ = cancel.cancelled() => return,
                c = stream.next() => c,
            };
            match next_chunk {
                Some(Ok(chunk)) => {
                    for ev in parser.push_bytes(&chunk) {
                        if self
                            .handle_sse_event(&server_id, ev, &emit_fn, &mut terminal)
                            .await
                        {
                            return;
                        }
                    }
                }
                Some(Err(err)) => {
                    warn!(server_id = %server_id, %err, "quick ask POST SSE chunk read error");
                    self.record_and_emit(
                        &server_id,
                        None,
                        "error",
                        serde_json::json!({ "errorCode": "STREAM_ERROR", "message": err.to_string() }),
                        Some("failed"),
                        &emit_fn,
                    )
                    .await;
                    return;
                }
                None => {
                    if let Some(ev) = parser.flush()
                        && self
                            .handle_sse_event(&server_id, ev, &emit_fn, &mut terminal)
                            .await
                    {
                        return;
                    }
                    if !terminal {
                        self.record_and_emit(
                            &server_id,
                            None,
                            "completed",
                            serde_json::json!({ "ok": true }),
                            Some("completed"),
                            &emit_fn,
                        )
                        .await;
                    }
                    return;
                }
            }
        }
    }

    /// Processes a single parsed SSE event from `POST /api/v1/conversations/{id}/messages/stream`.
    /// Returns `true` when the stream has reached a terminal or revoked state.
    async fn handle_sse_event(
        &self,
        server_id: &str,
        ev: ParsedSseEvent,
        emit_fn: &QuickAskEmitFn,
        terminal: &mut bool,
    ) -> bool {
        let parsed_payload = serde_json::from_str::<serde_json::Value>(&ev.data)
            .unwrap_or_else(|_| serde_json::json!({ "text": ev.data }));
        // `fdbase` streams `event: chat` with discriminated JSON `"type"`.
        let kind = if ev.event.is_empty() || ev.event == "chat" || ev.event == "message" {
            parsed_payload
                .get("type")
                .or_else(|| parsed_payload.get("kind"))
                .and_then(|v| v.as_str())
                .unwrap_or("delta")
                .to_string()
        } else {
            ev.event.clone()
        };

        if is_revocation_event(&kind, &parsed_payload) {
            self.clear_server(server_id).await;
            emit_fn(
                "quick_ask_frame",
                serde_json::json!({
                    "serverId": server_id,
                    "status": "cleared",
                    "reason": kind,
                }),
            );
            *terminal = true;
            return true;
        }

        let next_status = match kind.as_str() {
            "completed" | "run_completed" | "done" => {
                *terminal = true;
                Some("completed")
            }
            "failed" | "run_failed" | "error" => {
                *terminal = true;
                Some("failed")
            }
            "cancelled" | "run_cancelled" => {
                *terminal = true;
                Some("cancelled")
            }
            "clarify_request" | "clarify" | "question" | "approval_required" => {
                Some("waiting_clarify")
            }
            _ => None,
        };

        self.record_and_emit(
            server_id,
            ev.id,
            &kind,
            parsed_payload,
            next_status,
            emit_fn,
        )
        .await;

        *terminal
    }
}

fn format_message_content(prompt: &str, ctx: Option<&QuickAskContextPreview>) -> String {
    let Some(c) = ctx else {
        return prompt.to_string();
    };
    let mut parts: Vec<String> = Vec::new();
    if let Some(ref app) = c.app_name {
        parts.push(format!("App: {app}"));
    }
    if let Some(ref title) = c.window_title {
        parts.push(format!("Window: {title}"));
    }
    if let Some(ref sel) = c.selected_text {
        parts.push(format!("Selected:\n{sel}"));
    }
    if let Some(ref clip) = c.clipboard_text {
        parts.push(format!("Clipboard:\n{clip}"));
    }
    if parts.is_empty() {
        prompt.to_string()
    } else {
        format!("{prompt}\n\n---\nContext:\n{}", parts.join("\n"))
    }
}

fn classify_approval_decision(answer: &str, option_id: Option<&str>) -> &'static str {
    let candidate = option_id.unwrap_or(answer).trim().to_ascii_lowercase();
    if matches!(
        candidate.as_str(),
        "reject" | "rejected" | "deny" | "denied" | "no" | "cancel" | "拒绝" | "取消"
    ) {
        "reject"
    } else {
        "approve"
    }
}

fn is_revocation_event(kind: &str, payload: &serde_json::Value) -> bool {
    let lower = kind.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "auth_revoked" | "session_revoked" | "kill_switch"
    ) {
        return true;
    }
    payload
        .get("code")
        .or_else(|| payload.get("reason"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_ascii_lowercase())
        .is_some_and(|s| {
            matches!(
                s.as_str(),
                "auth_revoked" | "session_revoked" | "kill_switch"
            )
        })
}

fn sanitize_path_segment(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        .take(128)
        .collect()
}

// --- Incremental SSE Wire Parser ---

#[derive(Debug, Default)]
struct ParsedSseEvent {
    id: Option<String>,
    event: String,
    data: String,
}

#[derive(Debug, Default)]
struct SseLineParser {
    buf: String,
    cur_id: Option<String>,
    cur_event: String,
    cur_data: Vec<String>,
}

impl SseLineParser {
    fn push_bytes(&mut self, bytes: &[u8]) -> Vec<ParsedSseEvent> {
        let text = String::from_utf8_lossy(bytes);
        self.buf.push_str(&text);
        let mut out = Vec::new();
        while let Some(pos) = self.buf.find('\n') {
            let mut line = self.buf.drain(..=pos).collect::<String>();
            if line.ends_with('\n') {
                line.pop();
            }
            if line.ends_with('\r') {
                line.pop();
            }
            if line.is_empty() {
                if let Some(ev) = self.flush() {
                    out.push(ev);
                }
            } else if line.starts_with(':') {
                continue;
            } else if let Some(rest) = line.strip_prefix("id:") {
                let v = rest.trim();
                if !v.is_empty() {
                    self.cur_id = Some(v.to_string());
                }
            } else if let Some(rest) = line.strip_prefix("event:") {
                self.cur_event = rest.trim().to_string();
            } else if let Some(rest) = line.strip_prefix("data:") {
                self.cur_data
                    .push(rest.strip_prefix(' ').unwrap_or(rest).to_string());
            }
        }
        out
    }

    fn flush(&mut self) -> Option<ParsedSseEvent> {
        if self.cur_data.is_empty() && self.cur_event.is_empty() {
            return None;
        }
        let ev = ParsedSseEvent {
            id: self.cur_id.take(),
            event: std::mem::take(&mut self.cur_event),
            data: std::mem::take(&mut self.cur_data).join("\n"),
        };
        Some(ev)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::extract::Path as AxumPath;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::tempdir;

    struct CountingInspector {
        calls: AtomicUsize,
        payload: RawWindowContext,
    }

    impl FrontWindowInspector for CountingInspector {
        fn inspect_front_window(&self, _include_clipboard: bool) -> RawWindowContext {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.payload.clone()
        }
    }

    fn sample_server(url: &str) -> ServerProfile {
        ServerProfile {
            id: "srv-qa".to_string(),
            name: "QuickAsk Test".to_string(),
            url: url.to_string(),
            pinned_cert_spki_sha256: None,
            has_token: true,
            created_at: Utc::now().to_rfc3339(),
        }
    }

    #[test]
    fn redact_engine_scrubs_all_five_categories_and_is_idempotent() {
        // Dynamically construct test secrets so static hygiene scanners never see literal keys.
        let aws_key = concat!("AKIA", "IOSFODNN7EXAMPLE");
        let openai_key = concat!("sk-", "proj-1234567890abcdefABCDEF123456");
        let gh_key = concat!("gh", "p_", "1234567890abcdef1234567890abcdef");
        let fdb_tok = concat!("fdb_", "pat_", "abcdef1234567890");
        let jwt = concat!(
            "eyJhbGciOiJIUzI1NiJ9.",
            "eyJzdWIiOiJ1c2VyLTEyMyJ9.",
            "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
        );
        let pem = concat!(
            "-----BEGIN ",
            "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END ",
            "RSA PRIVATE KEY-----"
        );
        let dsn = concat!("postgres://", "admin:SuperPass99@", "db.internal:5432/prod");
        let env_line = concat!("DB_", "PASSWORD=", "my_secret_pass_42");
        let phone = "13812345678";
        let card = concat!("4111", " 1111 ", "1111 ", "1111"); // Luhn-valid test PAN

        let raw = format!(
            "Authorization: Bearer tok_live_abc123456789\n\
             jwt={jwt}\nfdb={fdb_tok}\naws={aws_key}\noai={openai_key}\ngh={gh_key}\n\
             {pem}\ndsn={dsn}\n{env_line}\nphone={phone}\ncard={card}\n\
             safe=hello_world_12345"
        );

        let pass1 = RedactEngine::scrub(&raw);
        assert!(pass1.redaction_count >= 10);
        assert!(!pass1.text.contains(aws_key));
        assert!(!pass1.text.contains(openai_key));
        assert!(!pass1.text.contains(gh_key));
        assert!(!pass1.text.contains(fdb_tok));
        assert!(!pass1.text.contains(jwt));
        assert!(!pass1.text.contains("MIIEowIBAAKCAQEA"));
        assert!(!pass1.text.contains("SuperPass99"));
        assert!(!pass1.text.contains("my_secret_pass_42"));
        assert!(!pass1.text.contains(phone));
        assert!(!pass1.text.contains("4111 1111 1111 1111"));
        assert!(pass1.text.contains("safe=hello_world_12345"));

        // Second pass must be 100% idempotent with 0 additional redactions
        let pass2 = RedactEngine::scrub(&pass1.text);
        assert_eq!(pass2.text, pass1.text);
        assert_eq!(pass2.redaction_count, 0);
    }

    #[tokio::test]
    async fn zero_implicit_capture_when_opt_in_is_false_and_redacts_when_true() {
        let secret_tok = concat!("fdb_", "tok_", "secret987654321");
        let inspector = Arc::new(CountingInspector {
            calls: AtomicUsize::new(0),
            payload: RawWindowContext {
                app_name: Some("Code".to_string()),
                bundle_or_process_id: Some("com.microsoft.VSCode".to_string()),
                window_title: Some(format!("config.env - {secret_tok}")),
                selected_text: Some(format!("Bearer {secret_tok} and 13900001111")),
                clipboard_text: None,
                permission_degraded: false,
            },
        });
        let mgr = QuickAskManager::with_inspector(None, inspector.clone());

        // Default (explicit_opt_in = false): inspector MUST NOT be called at all
        let denied = mgr
            .capture_context(QuickAskContextRequest {
                explicit_opt_in: false,
                include_clipboard: true,
            })
            .await;
        assert!(!denied.explicit_opt_in);
        assert!(denied.app_name.is_none());
        assert_eq!(inspector.calls.load(Ordering::SeqCst), 0);

        // Explicit opt-in: inspector called once and sensitive fields scrubbed
        let allowed = mgr
            .capture_context(QuickAskContextRequest {
                explicit_opt_in: true,
                include_clipboard: false,
            })
            .await;
        assert!(allowed.explicit_opt_in);
        assert_eq!(inspector.calls.load(Ordering::SeqCst), 1);
        assert_eq!(allowed.app_name.as_deref(), Some("Code"));
        assert!(
            !allowed
                .window_title
                .as_deref()
                .unwrap()
                .contains(secret_tok)
        );
        assert!(
            !allowed
                .selected_text
                .as_deref()
                .unwrap()
                .contains("13900001111")
        );
        assert!(allowed.redaction_count >= 2);
    }

    #[test]
    fn ring_buffer_enforces_256_frame_and_256_kib_caps() {
        let mut snap = QuickAskSnapshot::empty("srv-1");
        for i in 0..300u64 {
            snap.push_frame(
                Some(format!("ev-{i}")),
                "delta",
                serde_json::json!({ "text": format!("chunk-{i}") }),
            );
        }
        assert_eq!(snap.frames.len(), QUICK_ASK_MAX_FRAMES);
        assert_eq!(snap.frames.front().unwrap().seq, 45);
        assert_eq!(snap.last_event_id.as_deref(), Some("ev-299"));

        // Push large payloads to trigger 256 KiB byte cap eviction
        let big = "x".repeat(40 * 1024);
        for i in 0..10 {
            snap.push_frame(
                None,
                "delta",
                serde_json::json!({ "chunk": i, "data": big }),
            );
        }
        assert!(snap.total_bytes <= QUICK_ASK_MAX_BYTES);
        assert!(snap.frames.len() <= 7);
    }

    #[tokio::test]
    async fn quick_ask_streams_post_sse_checks_capabilities_steers_approves_and_wipes() {
        let dir = tempdir().unwrap();
        let cap_hits = Arc::new(AtomicUsize::new(0));
        let stop_hits = Arc::new(AtomicUsize::new(0));
        let decide_hits = Arc::new(AtomicUsize::new(0));
        let stream_hits = Arc::new(AtomicUsize::new(0));

        let cap_c = cap_hits.clone();
        let stop_c = stop_hits.clone();
        let decide_c = decide_hits.clone();
        let stream_c = stream_hits.clone();

        let app = Router::new()
            .route(
                "/api/v1/capabilities",
                get(move |headers: HeaderMap| {
                    let cc = cap_c.clone();
                    async move {
                        assert_eq!(
                            headers
                                .get("x-client-platform")
                                .and_then(|v| v.to_str().ok()),
                            Some("desktop")
                        );
                        cc.fetch_add(1, Ordering::SeqCst);
                        Json(serde_json::json!({
                            "server_version": "0.8.0",
                            "api_version": "1",
                            "min_client_version": { "desktop": "0.3.0" },
                            "enabled_plugins": ["chat", "kb"]
                        }))
                    }
                }),
            )
            .route(
                "/api/v1/spaces",
                get(|| async {
                    Json(serde_json::json!([
                        { "id": "sp-default-1", "slug": "default", "is_default": true }
                    ]))
                }),
            )
            .route(
                "/api/v1/conversations",
                post(|Json(body): Json<serde_json::Value>| async move {
                    assert_eq!(body["space_id"].as_str(), Some("sp-default-1"));
                    (
                        StatusCode::CREATED,
                        Json(serde_json::json!({ "id": "conv-qa-1" })),
                    )
                }),
            )
            .route(
                "/api/v1/conversations/{id}/messages/stream",
                post(
                    move |AxumPath(cid): AxumPath<String>, Json(body): Json<serde_json::Value>| {
                        let sc = stream_c.clone();
                        async move {
                            assert_eq!(cid, "conv-qa-1");
                            let content = body["content"].as_str().unwrap_or_default();
                            assert!(
                                !content.contains("13812345678"),
                                "prompt must be redacted before POST SSE"
                            );
                            let n = sc.fetch_add(1, Ordering::SeqCst);
                            let sse_body = if n == 0 {
                                "id: 10\nevent: chat\ndata: {\"type\":\"message_started\",\"conversation_id\":\"conv-qa-1\",\"message_id\":\"msg-qa-1\"}\n\n\
                                 id: 11\nevent: chat\ndata: {\"type\":\"delta\",\"text\":\"Hello \"}\n\n\
                                 id: 12\nevent: chat\ndata: {\"type\":\"approval_required\",\"approval\":{\"id\":\"appr-1\",\"title\":\"Pick env\"}}\n\n\
                                 id: 13\nevent: chat\ndata: {\"type\":\"completed\",\"message\":{\"id\":\"msg-qa-1\"}}\n\n"
                            } else {
                                "id: 20\nevent: chat\ndata: {\"type\":\"delta\",\"text\":\"Steered reply\"}\n\n\
                                 id: 21\nevent: chat\ndata: {\"type\":\"completed\",\"message\":{\"id\":\"msg-qa-2\"}}\n\n"
                            };
                            (
                                StatusCode::OK,
                                [(CONTENT_TYPE, "text/event-stream")],
                                sse_body,
                            )
                                .into_response()
                        }
                    },
                ),
            )
            .route(
                "/api/v1/conversations/{id}/stop",
                post(move || {
                    let st = stop_c.clone();
                    async move {
                        st.fetch_add(1, Ordering::SeqCst);
                        Json(serde_json::json!({ "ok": true }))
                    }
                }),
            )
            .route(
                "/api/v1/approvals/{id}/decide",
                post(
                    move |AxumPath(aid): AxumPath<String>, Json(body): Json<serde_json::Value>| {
                        let dc = decide_c.clone();
                        async move {
                            assert_eq!(aid, "appr-1");
                            assert_eq!(body["decision"].as_str(), Some("approve"));
                            dc.fetch_add(1, Ordering::SeqCst);
                            Json(serde_json::json!({ "ok": true }))
                        }
                    },
                ),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let srv = sample_server(&format!("http://{addr}"));
        let mgr = QuickAskManager::with_inspector(
            Some(dir.path().to_path_buf()),
            Arc::new(NoopWindowInspector),
        );

        let emitted = Arc::new(std::sync::Mutex::new(Vec::<serde_json::Value>::new()));
        let emitted_c = emitted.clone();
        let emit_fn: QuickAskEmitFn = Arc::new(move |_kind, val| {
            emitted_c.lock().unwrap().push(val);
        });

        let res = mgr
            .start_or_steer_stream(
                &srv,
                Some("tok-123"),
                QuickAskStreamRequest {
                    server_id: srv.id.clone(),
                    prompt: "Call 13812345678 and summarize".to_string(),
                    run_id: None,
                    conversation_id: None,
                    space_id: None,
                    steer: false,
                    context: None,
                    cookie_header: None,
                },
                emit_fn.clone(),
            )
            .await;
        assert!(res.ok);
        assert_eq!(res.conversation_id.as_deref(), Some("conv-qa-1"));
        assert!(res.redaction_count >= 1);
        assert_eq!(cap_hits.load(Ordering::SeqCst), 1);

        // Wait for POST SSE completion
        for _ in 0..30 {
            let snap = mgr.snapshot(&srv.id).await;
            if snap.status == "completed" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        let snap = mgr.snapshot(&srv.id).await;
        assert_eq!(snap.status, "completed");
        assert_eq!(snap.run_id.as_deref(), Some("msg-qa-1"));
        assert_eq!(snap.last_event_id.as_deref(), Some("13"));

        // Verify 0600 checkpoint file exists and survives reload in a fresh QuickAskManager.
        let ckpt = checkpoint_file_path(dir.path(), &srv.id);
        let mut restored = QuickAskSnapshot::empty(&srv.id);
        for _ in 0..40 {
            if ckpt.is_file() {
                let reloaded_mgr = QuickAskManager::with_inspector(
                    Some(dir.path().to_path_buf()),
                    Arc::new(NoopWindowInspector),
                );
                restored = reloaded_mgr.snapshot(&srv.id).await;
                if restored.last_event_id.as_deref() == Some("13") {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(ckpt.is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&ckpt).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert_eq!(restored.run_id.as_deref(), Some("msg-qa-1"));
        assert_eq!(restored.last_event_id.as_deref(), Some("13"));

        // Steer triggers POST /conversations/{id}/stop + follow-up POST SSE
        let steer_res = mgr
            .start_or_steer_stream(
                &srv,
                Some("tok-123"),
                QuickAskStreamRequest {
                    server_id: srv.id.clone(),
                    prompt: "Focus on prod".to_string(),
                    run_id: Some("msg-qa-1".to_string()),
                    conversation_id: Some("conv-qa-1".to_string()),
                    space_id: None,
                    steer: true,
                    context: None,
                    cookie_header: None,
                },
                emit_fn.clone(),
            )
            .await;
        assert!(steer_res.ok && steer_res.steered);
        assert_eq!(stop_hits.load(Ordering::SeqCst), 1);

        // Clarify / HITL approval decision hits POST /api/v1/approvals/{id}/decide
        let clarify_res = mgr
            .submit_clarify(
                &srv,
                Some("tok-123"),
                QuickAskClarifyRequest {
                    server_id: srv.id.clone(),
                    run_id: "msg-qa-1".to_string(),
                    question_id: "appr-1".to_string(),
                    answer: "prod".to_string(),
                    option_id: Some("approve".to_string()),
                    cookie_header: None,
                },
                emit_fn,
            )
            .await;
        assert!(clarify_res.ok);
        assert_eq!(decide_hits.load(Ordering::SeqCst), 1);

        // Clear wipes both memory and disk checkpoint
        mgr.clear_server(&srv.id).await;
        assert!(!ckpt.exists());
        assert_eq!(mgr.snapshot(&srv.id).await.status, "idle");

        srv_task.abort();
    }

    #[tokio::test]
    async fn quick_ask_falls_back_gracefully_on_404_legacy_server() {
        let app = Router::new()
            .route(
                "/api/v1/conversations",
                post(|| async { StatusCode::NOT_FOUND }),
            )
            .route(
                "/api/v1/capabilities",
                get(|| async {
                    Json(serde_json::json!({
                        "server_version": "0.8.0",
                        "enabled_plugins": ["workspace-hub-chat"]
                    }))
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let srv = sample_server(&format!("http://{addr}"));
        let mgr = QuickAskManager::with_inspector(None, Arc::new(NoopWindowInspector));
        let emit_fn: QuickAskEmitFn = Arc::new(|_, _| {});

        let res = mgr
            .start_or_steer_stream(
                &srv,
                None,
                QuickAskStreamRequest {
                    server_id: srv.id.clone(),
                    prompt: "Legacy test".to_string(),
                    run_id: None,
                    conversation_id: None,
                    space_id: None,
                    steer: false,
                    context: None,
                    cookie_header: None,
                },
                emit_fn,
            )
            .await;
        assert!(res.ok);
        assert!(res.fallback);
        assert_eq!(
            res.fallback_route.as_deref(),
            Some("/workspace/hub-chat?prompt=Legacy+test")
        );

        srv_task.abort();
    }
}
