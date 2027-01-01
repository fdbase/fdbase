//! Pure validation, M1 policy enforcement, tag normalization, relevance scoring, and external
//! MCP hit parsing helpers for [`crate::memory::MemoryHub`].

use std::collections::HashSet;

use chrono::Utc;
use fdbase_platform::memory::policy::{
    MemoryPolicy, PolicyParseResult, builtin_memory_policy, parse_memory_policy_frontmatter,
};
use fdbase_platform::memory::secrets::{RedactMode, redact_secrets_with_mode};
use fdbase_platform::memory::{
    ContentCheckScope, compute_memory_fingerprint, tokens::estimate_tokens, validate_memory_content,
};
use fdbase_proto::dto::memory::{
    MemoryAuthorKind, MemoryDriverKind, MemoryEntryView, MemoryKind, MemoryRecallHit, MemoryTier,
    UpdateMemoryProviderConfigRequest,
};
use fdbase_proto::{AppError, OrgId, SpaceId};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::uri::FdbUri;

/// Maximum permitted character length of a single memory entry's content.
pub const MAX_MEMORY_CONTENT_CHARS: usize = 16_384;
/// Maximum permitted number of tags attached to a single memory entry.
pub const MAX_MEMORY_TAGS: usize = 32;
/// Maximum permitted character length of an individual tag.
pub const MAX_MEMORY_TAG_CHARS: usize = 64;
/// Maximum permitted character length of a `topic_path`.
pub const MAX_MEMORY_TOPIC_PATH_CHARS: usize = 256;
/// Maximum permitted character length of a `summary_line`.
pub const MAX_MEMORY_SUMMARY_LINE_CHARS: usize = 200;
/// Maximum number of whitespace-split terms used for CJK-friendly `ILIKE ALL` recall.
pub const MAX_RECALL_ILIKE_TERMS: usize = 6;
/// Upper bound for configurable per-Space token budgets.
pub const MAX_MEMORY_TOKEN_CAP: i32 = 32_768;

/// HTTP response header name carrying non-blocking M1 memory policy soft warnings.
pub const MEMORY_WARNING_HEADER: &str = "X-FDBase-Memory-Warning";

/// Canonical prefix embedded in `AppError::BadRequest` when an M1 policy rule rejects a write
/// (mapped to HTTP 422 Unprocessable Entity by route adapters).
pub const MEMORY_POLICY_422_PREFIX: &str = "policy_violation(422): ";

/// Structured M1 policy validation failure (maps to HTTP 422 Unprocessable Entity).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryPolicyViolation {
    /// Stable machine code (e.g. `"kind_not_allowed"`, `"source_uri_required"`).
    pub code: &'static str,
    /// Human-readable actionable explanation.
    pub message: String,
}

impl MemoryPolicyViolation {
    /// HTTP status code for policy enforcement failures (422 Unprocessable Entity).
    #[must_use]
    pub const fn http_status(&self) -> u16 {
        422
    }

    /// Converts this policy violation into an [`AppError`] carrying the deterministic 422 prefix.
    #[must_use]
    pub fn to_app_error(&self) -> AppError {
        AppError::BadRequest(format!(
            "{MEMORY_POLICY_422_PREFIX}[{}] {}",
            self.code, self.message
        ))
    }
}

/// Returns `true` when `err` represents an M1 policy validation rejection mapped to HTTP 422.
#[must_use]
pub fn is_memory_policy_422_error(err: &AppError) -> bool {
    matches!(err, AppError::BadRequest(msg) if msg.starts_with(MEMORY_POLICY_422_PREFIX))
}

/// Resolves a strongly-typed [`MemoryPolicy`] from an optional Space `SKILL.md` body or built-in
/// official G0 template slug fallback, falling back deterministically to [`MemoryPolicy::default`].
#[must_use]
pub fn resolve_policy_from_markdown(slug: &str, db_markdown: Option<&str>) -> PolicyParseResult {
    if let Some(md) = db_markdown.map(str::trim).filter(|s| !s.is_empty()) {
        return parse_memory_policy_frontmatter(md);
    }
    if let Some(builtin) = builtin_memory_policy(slug) {
        return builtin;
    }
    PolicyParseResult {
        policy: MemoryPolicy::default(),
        warnings: Vec::new(),
    }
}

/// Enforces that `kind` is permitted by `policy.allowed_kinds` (returns 422 violation otherwise).
pub fn enforce_policy_kind_allowed(
    policy: &MemoryPolicy,
    kind: MemoryKind,
) -> Result<(), MemoryPolicyViolation> {
    if !policy.is_kind_allowed(kind.as_str()) {
        return Err(MemoryPolicyViolation {
            code: "kind_not_allowed",
            message: format!(
                "memory kind '{}' is forbidden by Space policy (allowed_kinds: {})",
                kind.as_str(),
                policy.allowed_kinds.join(", ")
            ),
        });
    }
    Ok(())
}

/// Enforces M1 policy write rules (`allowed_kinds` and `require_source_uri`) and validates
/// `source_uri`, returning a 422 [`MemoryPolicyViolation`] when policy constraints are violated.
pub fn enforce_policy_for_write(
    policy: &MemoryPolicy,
    kind: MemoryKind,
    source_uri: &str,
) -> Result<String, AppError> {
    enforce_policy_kind_allowed(policy, kind).map_err(|v| v.to_app_error())?;

    match validate_memory_source_uri(source_uri) {
        Ok(valid) => Ok(valid),
        Err(err) => {
            if policy.require_source_uri {
                Err(MemoryPolicyViolation {
                    code: "source_uri_required",
                    message: format!(
                        "Space policy requires a valid source_uri provenance URI: {err}"
                    ),
                }
                .to_app_error())
            } else {
                Err(err)
            }
        }
    }
}

/// Evaluates whether a hot-tier write exceeds `policy.hot_token_cap`, returning a non-blocking
/// soft warning string suitable for `X-FDBase-Memory-Warning`.
#[must_use]
pub fn evaluate_hot_tier_soft_warning(
    policy: &MemoryPolicy,
    tier: MemoryTier,
    projected_hot_tokens: usize,
) -> Option<String> {
    if tier == MemoryTier::HotIndex && projected_hot_tokens > policy.hot_token_cap {
        Some(format!(
            "hot_token_cap_exceeded: hot tier tokens ({projected_hot_tokens}) exceed policy cap ({})",
            policy.hot_token_cap
        ))
    } else {
        None
    }
}

/// Sanitized memory content ready for persistence, along with token and redaction metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedMemoryContent {
    /// Trimmed, secret-redacted text safe to persist to PostgreSQL 17 and external MCP servers.
    pub content: String,
    /// Conservative CJK/ASCII token estimate of `content`.
    pub token_estimate: usize,
    /// Number of secret spans scrubbed by [`redact_secrets_with_mode`].
    pub redaction_count: usize,
    /// Rule names matched during redaction (never raw secret values).
    pub redacted_rules: Vec<&'static str>,
}

/// Validates, trims, and runs pre-write secret redaction using [`RedactMode::Strict`].
pub fn prepare_redacted_memory_content(raw: &str) -> Result<PreparedMemoryContent, AppError> {
    prepare_redacted_memory_content_with_mode(raw, RedactMode::Strict)
}

/// Validates, trims, and runs pre-write secret redaction with the policy-configured [`RedactMode`]
/// (`Strict` or `Balanced`) and conservative CJK/ASCII token estimation.
pub fn prepare_redacted_memory_content_with_mode(
    raw: &str,
    mode: RedactMode,
) -> Result<PreparedMemoryContent, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "memory content must not be empty".into(),
        ));
    }
    if trimmed.chars().count() > MAX_MEMORY_CONTENT_CHARS {
        return Err(AppError::BadRequest(format!(
            "memory content exceeds maximum length of {MAX_MEMORY_CONTENT_CHARS} characters"
        )));
    }

    let redacted = redact_secrets_with_mode(trimmed, mode);
    let content = redacted.text.trim().to_string();
    if content.is_empty() {
        return Err(AppError::BadRequest(
            "memory content must not be empty".into(),
        ));
    }

    let token_estimate = estimate_tokens(&content);
    let redaction_count = redacted.redactions.len();
    let redacted_rules = redacted.redactions.into_iter().map(|m| m.rule).collect();

    Ok(PreparedMemoryContent {
        content,
        token_estimate,
        redaction_count,
        redacted_rules,
    })
}

/// Normalizes an optional hierarchical `topic_path` (e.g. `"decisions/storage"`).
#[must_use]
pub fn normalize_topic_path(raw: Option<&str>) -> String {
    let Some(raw) = raw else {
        return String::new();
    };
    let segments: Vec<&str> = raw
        .trim()
        .split('/')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    segments
        .join("/")
        .chars()
        .take(MAX_MEMORY_TOPIC_PATH_CHARS)
        .collect()
}

/// Normalizes an optional single-line summary using [`RedactMode::Strict`].
#[must_use]
pub fn normalize_summary_line(raw: Option<&str>, content: &str) -> String {
    normalize_summary_line_with_mode(raw, content, RedactMode::Strict)
}

/// Normalizes an optional single-line summary with the policy-configured [`RedactMode`],
/// falling back to a concise first line derived from `content` when omitted or blank.
#[must_use]
pub fn normalize_summary_line_with_mode(
    raw: Option<&str>,
    content: &str,
    mode: RedactMode,
) -> String {
    let candidate = raw
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| redact_secrets_with_mode(s, mode).text)
        .unwrap_or_else(|| {
            content
                .lines()
                .map(str::trim)
                .find(|l| !l.is_empty())
                .unwrap_or("")
                .to_string()
        });

    let mut out = String::new();
    let mut prev_ws = true;
    let mut count = 0usize;
    for ch in candidate.chars() {
        if count >= MAX_MEMORY_SUMMARY_LINE_CHARS {
            break;
        }
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                count += 1;
                prev_ws = true;
            }
        } else {
            out.push(ch);
            count += 1;
            prev_ws = false;
        }
    }
    out.trim_end().to_string()
}

/// Validates memory `content` and `summary_line` against ADR-0006 deterministic safety rules.
pub fn validate_memory_fields(
    content: &str,
    summary_line: &str,
    tier: MemoryTier,
) -> Result<(), AppError> {
    let content_scope = match tier {
        MemoryTier::HotIndex => ContentCheckScope::HotIndex,
        MemoryTier::ColdNote => ContentCheckScope::ColdNote,
    };
    validate_memory_content(content, content_scope)
        .map_err(|v| AppError::BadRequest(format!("memory content rejected: {v}")))?;
    if !summary_line.is_empty() {
        validate_memory_content(summary_line, ContentCheckScope::SummaryLine)
            .map_err(|v| AppError::BadRequest(format!("memory summary_line rejected: {v}")))?;
    }
    Ok(())
}

/// Extracts up to `MAX_RECALL_ILIKE_TERMS` whitespace-split, escaped `%term%` patterns for
/// CJK-friendly multi-term `ILIKE ALL(...)` matching in PG17.
#[must_use]
pub fn extract_recall_ilike_patterns(query: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut patterns = Vec::new();
    for term in query.split_whitespace() {
        let trimmed = term.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_lowercase();
        if seen.insert(lower) {
            patterns.push(format!("%{}%", escape_ilike(trimmed)));
            if patterns.len() >= MAX_RECALL_ILIKE_TERMS {
                break;
            }
        }
    }
    patterns
}

/// Validates optional per-Space hot/index token budget overrides.
pub fn validate_token_caps(
    hot_token_cap: Option<i32>,
    index_token_cap: Option<i32>,
) -> Result<(Option<i32>, Option<i32>), AppError> {
    if let Some(cap) = hot_token_cap
        && !(1..=MAX_MEMORY_TOKEN_CAP).contains(&cap)
    {
        return Err(AppError::BadRequest(format!(
            "hot_token_cap must be between 1 and {MAX_MEMORY_TOKEN_CAP}"
        )));
    }
    if let Some(cap) = index_token_cap
        && !(1..=MAX_MEMORY_TOKEN_CAP).contains(&cap)
    {
        return Err(AppError::BadRequest(format!(
            "index_token_cap must be between 1 and {MAX_MEMORY_TOKEN_CAP}"
        )));
    }
    Ok((hot_token_cap, index_token_cap))
}

/// Merges `token_estimate` and `redaction_count` into an existing `metadata_json` object
/// (or creates a new JSON object when none exists), preserving unrelated keys.
#[must_use]
pub fn merge_memory_metadata(
    existing: Option<Value>,
    token_estimate: usize,
    redaction_count: usize,
) -> Value {
    let mut map = match existing {
        Some(Value::Object(obj)) => obj,
        _ => Map::new(),
    };
    map.insert("token_estimate".to_string(), json!(token_estimate));
    map.insert("redaction_count".to_string(), json!(redaction_count));
    Value::Object(map)
}

/// Computes a deterministic RFC 4122 v5-shaped UUID for an external MCP memory hit lacking an ID,
/// so repeated recalls return the exact same UUID and can be stably referenced or forgotten.
#[must_use]
pub fn deterministic_mcp_memory_id(server_id: Uuid, source_uri: &str, content: &str) -> Uuid {
    let mut hasher = Sha256::new();
    hasher.update(format!("fdbase:mcp-memory:{server_id}:{source_uri}:{content}").as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}

const EXTERNAL_PROVENANCE_SCHEMES: &[&str] = &["mcp://", "https://", "http://", "external://"];

/// Validates a memory entry's provenance URI according to ADR-0002 Redline #2.
///
/// Accepts either:
/// - a canonical `fdb://` URI (`FdbUri::parse` 4-segment form or canonical 3-segment
///   `fdb://<space>/<kind>/<id>[#<anchor>]`), or
/// - an explicit external provenance URI starting with `mcp://`, `https://`, `http://`,
///   or `external://`.
///
/// Rejects blank strings, whitespace/control characters, or unrecognized schemes.
pub fn validate_memory_source_uri(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "memory source_uri must not be empty (ADR-0002 provenance redline)".into(),
        ));
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(AppError::BadRequest(format!(
            "invalid memory source_uri '{trimmed}': must not contain whitespace or control characters"
        )));
    }

    if let Some(rest) = trimmed.strip_prefix("fdb://") {
        if FdbUri::parse(trimmed).is_ok() {
            return Ok(trimmed.to_string());
        }
        return validate_canonical_three_segment_fdb_uri(trimmed, rest);
    }

    for scheme in EXTERNAL_PROVENANCE_SCHEMES {
        if let Some(rest) = trimmed.strip_prefix(scheme) {
            let authority = rest.split('/').next().unwrap_or("");
            if authority.is_empty() {
                return Err(AppError::BadRequest(format!(
                    "invalid memory source_uri '{trimmed}': missing host or source identifier after '{scheme}'"
                )));
            }
            return Ok(trimmed.to_string());
        }
    }

    Err(AppError::BadRequest(format!(
        "invalid memory source_uri '{trimmed}': must use fdb://, mcp://, https://, http://, or external://"
    )))
}

fn validate_canonical_three_segment_fdb_uri(full: &str, rest: &str) -> Result<String, AppError> {
    let (path, anchor) = match rest.split_once('#') {
        Some((p, anc)) => {
            if anc.is_empty() || anc.contains('#') {
                return Err(AppError::BadRequest(format!(
                    "invalid fdb:// memory source_uri '{full}': invalid anchor"
                )));
            }
            (p, Some(anc))
        }
        None => (rest, None),
    };

    let segments: Vec<&str> = path.split('/').collect();
    if segments.len() != 3 || segments.iter().any(|seg| seg.is_empty()) {
        return Err(AppError::BadRequest(format!(
            "invalid fdb:// memory source_uri '{full}': expected fdb://<space>/<kind>/<id> or canonical fdb://<space_id>/<module>/<kind>/<id>"
        )));
    }

    let _ = anchor;
    Ok(full.to_string())
}

/// Normalizes, trims, lowercases, deduplicates, and caps memory tags.
#[must_use]
pub fn normalize_memory_tags(tags: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in tags {
        let normalized: String = raw
            .trim()
            .to_ascii_lowercase()
            .chars()
            .take(MAX_MEMORY_TAG_CHARS)
            .collect();
        if normalized.is_empty() {
            continue;
        }
        if seen.insert(normalized.clone()) {
            out.push(normalized);
            if out.len() >= MAX_MEMORY_TAGS {
                break;
            }
        }
    }
    out
}

/// Validates a Space's memory provider configuration update request.
pub fn validate_provider_config(
    req: &UpdateMemoryProviderConfigRequest,
) -> Result<(MemoryDriverKind, Option<Uuid>, String), AppError> {
    if req.active_driver == MemoryDriverKind::Mcp && req.mcp_server_id.is_none() {
        return Err(AppError::BadRequest(
            "active_driver 'mcp' requires a non-empty mcp_server_id".into(),
        ));
    }
    validate_token_caps(req.hot_token_cap, req.index_token_cap)?;
    let strategy_skill_slug = req
        .strategy_skill_slug
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    Ok((req.active_driver, req.mcp_server_id, strategy_skill_slug))
}

/// Computes a deterministic relevance score combining PG17 FTS rank, substring/token overlap,
/// and tag hits.
#[must_use]
pub fn score_memory_match(
    query: &str,
    content: &str,
    tags: &[String],
    fts_rank: f64,
) -> (f64, &'static str) {
    score_memory_match_extended(query, content, "", "", tags, fts_rank)
}

/// Computes a deterministic relevance score across `content`, `topic_path`, `summary_line`,
/// `tags`, and PG17 FTS rank (supporting multi-term CJK queries).
#[must_use]
pub fn score_memory_match_extended(
    query: &str,
    content: &str,
    topic_path: &str,
    summary_line: &str,
    tags: &[String],
    fts_rank: f64,
) -> (f64, &'static str) {
    let q_lower = query.trim().to_lowercase();
    let c_lower = content.to_lowercase();
    let t_lower = topic_path.to_lowercase();
    let s_lower = summary_line.to_lowercase();

    let mut score = if fts_rank.is_finite() && fts_rank > 0.0 {
        (fts_rank * 2.0).min(1.0)
    } else {
        0.0
    };
    let has_fts = score > 0.0;

    let has_exact_substring = !q_lower.is_empty()
        && (c_lower.contains(&q_lower) || t_lower.contains(&q_lower) || s_lower.contains(&q_lower));
    if has_exact_substring {
        score += 0.55;
    }

    let query_tokens: Vec<&str> = q_lower
        .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '-')
        .filter(|tok| !tok.is_empty())
        .collect();

    let mut tag_hits = 0usize;
    let mut token_hits = 0usize;
    for tok in &query_tokens {
        if c_lower.contains(tok) || t_lower.contains(tok) || s_lower.contains(tok) {
            token_hits += 1;
        }
        if tags.iter().any(|t| t == tok || t.contains(tok)) {
            tag_hits += 1;
        }
    }

    if !query_tokens.is_empty() {
        let ratio = token_hits as f64 / query_tokens.len() as f64;
        score += ratio * 0.35;
    }
    if tag_hits > 0 {
        score += (tag_hits as f64 * 0.25).min(0.5);
    }

    let matched_via = match (has_fts, has_exact_substring, tag_hits > 0) {
        (true, _, true) => "fts+tag",
        (true, _, false) => "fts",
        (false, true, true) => "substring+tag",
        (false, true, false) => "substring",
        (false, false, true) => "tag",
        (false, false, false) => "token",
    };

    let rounded = (score * 1000.0).round() / 1000.0;
    (rounded, matched_via)
}

pub(crate) fn escape_ilike(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '\\' | '%' | '_' => {
                out.push('\\');
                out.push(ch);
            }
            other => out.push(other),
        }
    }
    out
}

pub(crate) fn parse_external_mcp_hits(
    content: &Value,
    org_id: OrgId,
    space_id: SpaceId,
    server_id: Uuid,
    strategy_skill_slug: &str,
) -> Vec<MemoryRecallHit> {
    let mut raw_items: Vec<Value> = Vec::new();
    if let Some(arr) = content.as_array() {
        for block in arr {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                if let Ok(parsed) = serde_json::from_str::<Value>(text) {
                    if let Some(hits_arr) = parsed.get("hits").and_then(Value::as_array) {
                        raw_items.extend(hits_arr.iter().cloned());
                    } else if let Some(items_arr) = parsed.as_array() {
                        raw_items.extend(items_arr.iter().cloned());
                    } else if parsed.is_object() {
                        raw_items.push(parsed);
                    }
                } else if !text.trim().is_empty() {
                    raw_items.push(json!({ "content": text.trim() }));
                }
            } else if block.is_object() && block.get("content").is_some() {
                raw_items.push(block.clone());
            }
        }
    } else if let Some(hits_arr) = content.get("hits").and_then(Value::as_array) {
        raw_items.extend(hits_arr.iter().cloned());
    }

    let now = Utc::now();
    let mut out = Vec::with_capacity(raw_items.len());
    for (idx, item) in raw_items.into_iter().enumerate() {
        let Some(text) = item
            .get("content")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };

        let source_uri = item
            .get("source_uri")
            .and_then(Value::as_str)
            .and_then(|raw| validate_memory_source_uri(raw).ok())
            .unwrap_or_else(|| format!("mcp://{server_id}/memory/{idx}"));

        let kind = item
            .get("kind")
            .and_then(Value::as_str)
            .and_then(|k| MemoryKind::parse(k).ok())
            .unwrap_or_default();

        let tier = item
            .get("tier")
            .and_then(Value::as_str)
            .and_then(|t| MemoryTier::parse(t).ok())
            .unwrap_or_default();

        let topic_path = normalize_topic_path(item.get("topic_path").and_then(Value::as_str));
        let summary_line =
            normalize_summary_line(item.get("summary_line").and_then(Value::as_str), text);
        let content_fingerprint = compute_memory_fingerprint(text);
        let token_estimate = i32::try_from(estimate_tokens(text)).unwrap_or(i32::MAX);

        let tags = item
            .get("tags")
            .and_then(Value::as_array)
            .map(|arr| {
                normalize_memory_tags(
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect(),
                )
            })
            .unwrap_or_default();

        let id = item
            .get("id")
            .and_then(Value::as_str)
            .and_then(|raw| Uuid::parse_str(raw).ok())
            .unwrap_or_else(|| deterministic_mcp_memory_id(server_id, &source_uri, text));

        let score = item
            .get("score")
            .and_then(Value::as_f64)
            .filter(|s| s.is_finite() && *s >= 0.0)
            .unwrap_or(0.5);

        let source_label = item
            .get("source_label")
            .and_then(Value::as_str)
            .unwrap_or("External MCP Memory")
            .to_string();

        out.push(MemoryRecallHit {
            entry: MemoryEntryView {
                id,
                org_id,
                space_id,
                provider_id: format!("mcp:{server_id}"),
                strategy_skill_slug: strategy_skill_slug.to_string(),
                kind,
                tier,
                topic_path,
                summary_line,
                content_fingerprint,
                author_kind: MemoryAuthorKind::Import,
                token_estimate,
                redaction_count: 0,
                version_rev: 1,
                content: text.to_string(),
                source_uri,
                source_label,
                tags,
                created_by: None,
                created_at: now,
                updated_at: now,
            },
            score,
            matched_via: "mcp".to_string(),
        });
    }
    out
}
