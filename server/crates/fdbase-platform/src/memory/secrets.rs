//! Pre-write secret and credential redaction engine (hand-written, zero regex dependencies).
//!
//! Scans arbitrary text for high-risk credentials (PEM private keys, Anthropic/OpenAI API keys,
//! AWS access keys, GitHub/GitLab/Slack/Stripe/Google/HuggingFace/SendGrid tokens, JWTs, database
//! URL passwords, Bearer tokens, entropy-gated generic secret assignments) and value-verified
//! personal sensitive values (Luhn-checked payment cards, ISO 7064 Mod 11-2 PRC resident IDs, and
//! natural-language plaintext password assignments), replacing each matched span with
//! `[REDACTED:<rule>]`.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

/// Redaction sensitivity profile selected by Space memory policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RedactMode {
    /// Enterprise/compliance profile: includes stricter Shannon-entropy generic secret scanning.
    #[default]
    Strict,
    /// Personal/low-friction profile: high-confidence provider rules + higher entropy floor.
    Balanced,
}

/// A single matched credential span in the original input string (byte offsets).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedactionMatch {
    pub rule: &'static str,
    pub start: usize,
    pub end: usize,
}

/// Result of running [`redact_secrets`] or [`redact_secrets_with_mode`] over an input string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedactionResult {
    pub text: String,
    pub redactions: Vec<RedactionMatch>,
}

/// Redacts all supported high-risk credentials from `input` using [`RedactMode::Balanced`],
/// replacing each matched span with `[REDACTED:<rule>]`.
#[must_use]
pub fn redact_secrets(input: &str) -> RedactionResult {
    redact_secrets_with_mode(input, RedactMode::Balanced)
}

/// Redacts all supported high-risk credentials from `input` according to `mode`.
#[must_use]
pub fn redact_secrets_with_mode(input: &str, mode: RedactMode) -> RedactionResult {
    let matches = find_all_matches(input, mode);
    if matches.is_empty() {
        return RedactionResult {
            text: input.to_string(),
            redactions: Vec::new(),
        };
    }

    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    for m in &matches {
        if m.start >= cursor
            && m.end <= input.len()
            && input.is_char_boundary(m.start)
            && input.is_char_boundary(m.end)
        {
            out.push_str(&input[cursor..m.start]);
            out.push_str("[REDACTED:");
            out.push_str(m.rule);
            out.push(']');
            cursor = m.end;
        }
    }
    if cursor <= input.len() && input.is_char_boundary(cursor) {
        out.push_str(&input[cursor..]);
    }

    RedactionResult {
        text: out,
        redactions: matches,
    }
}

/// Returns `true` if `input` contains at least one supported credential pattern (`Balanced` mode).
#[must_use]
pub fn contains_secret(input: &str) -> bool {
    contains_secret_with_mode(input, RedactMode::Balanced)
}

/// Returns `true` if `input` contains at least one supported credential pattern under `mode`.
#[must_use]
pub fn contains_secret_with_mode(input: &str, mode: RedactMode) -> bool {
    !find_all_matches(input, mode).is_empty()
}

/// Computes base-2 Shannon entropy (bits per byte) of `input`.
#[must_use]
pub fn shannon_entropy(input: &str) -> f64 {
    let bytes = input.as_bytes();
    if bytes.is_empty() {
        return 0.0;
    }
    let mut counts = [0u32; 256];
    for &b in bytes {
        counts[usize::from(b)] += 1;
    }
    let len = bytes.len() as f64;
    let mut entropy = 0.0f64;
    for &c in &counts {
        if c > 0 {
            let p = f64::from(c) / len;
            entropy -= p * p.log2();
        }
    }
    entropy
}

/// Compares multiset counts of detected secret matches between `before` and `after`, returning
/// only secrets newly introduced (or assembled across split edits) in `after`.
#[must_use]
pub fn added_secrets(before: &str, after: &str) -> Vec<RedactionMatch> {
    detect_cross_edit_secret_with_mode(before, after, RedactMode::Balanced)
}

/// Detects secrets assembled or newly introduced across multi-step edits (`before` -> `after`),
/// including split-token joining, PEM completion, and newly formed high-entropy secrets.
#[must_use]
pub fn detect_cross_edit_secret(before: &str, after: &str) -> Vec<RedactionMatch> {
    detect_cross_edit_secret_with_mode(before, after, RedactMode::Strict)
}

/// Mode-aware variant of [`detect_cross_edit_secret`].
#[must_use]
pub fn detect_cross_edit_secret_with_mode(
    before: &str,
    after: &str,
    mode: RedactMode,
) -> Vec<RedactionMatch> {
    let before_matches = find_all_matches(before, mode);
    let after_matches = find_all_matches(after, mode);
    if after_matches.is_empty() {
        return Vec::new();
    }

    let mut before_counts: HashMap<(&'static str, &str), usize> = HashMap::new();
    for m in &before_matches {
        if let Some(slice) = before.get(m.start..m.end) {
            *before_counts.entry((m.rule, slice)).or_insert(0) += 1;
        }
    }

    let mut added = Vec::new();
    for m in after_matches {
        let key = after.get(m.start..m.end).map(|slice| (m.rule, slice));
        if let Some(k) = key {
            if let Some(count) = before_counts.get_mut(&k) {
                if *count > 0 {
                    *count -= 1;
                    continue;
                }
            }
        }
        added.push(m);
    }
    added
}

#[derive(Debug, Clone)]
struct Candidate {
    rule: &'static str,
    priority: u8,
    start: usize,
    end: usize,
}

fn find_all_matches(input: &str, mode: RedactMode) -> Vec<RedactionMatch> {
    let bytes = input.as_bytes();
    let mut candidates = Vec::new();

    scan_pem_private_keys(bytes, &mut candidates);
    scan_anthropic_keys(bytes, &mut candidates);
    scan_openai_keys(bytes, &mut candidates);
    scan_aws_access_keys(bytes, &mut candidates);
    scan_github_tokens(bytes, &mut candidates);
    scan_gitleaks_provider_tokens(bytes, &mut candidates);
    scan_jwts(bytes, &mut candidates);
    scan_db_passwords(bytes, &mut candidates);
    scan_bearer_tokens(bytes, &mut candidates);
    scan_prc_resident_ids(bytes, &mut candidates);
    scan_payment_card_numbers(bytes, &mut candidates);
    scan_plaintext_passwords(input, &mut candidates);
    scan_entropy_secret_assignments(input, mode, &mut candidates);

    // Sort by earliest start, then longest span, then highest priority (lower number).
    candidates.sort_by(|a, b| {
        a.start
            .cmp(&b.start)
            .then_with(|| b.end.cmp(&a.end))
            .then_with(|| a.priority.cmp(&b.priority))
    });

    let mut accepted = Vec::new();
    let mut last_end = 0usize;
    for c in candidates {
        if c.start >= last_end && c.end > c.start && c.end <= bytes.len() {
            last_end = c.end;
            accepted.push(RedactionMatch {
                rule: c.rule,
                start: c.start,
                end: c.end,
            });
        }
    }
    accepted
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn is_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_base64url_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
}

fn is_bearer_token_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'~' | b'+' | b'/' | b'=')
}

fn has_valid_left_boundary(bytes: &[u8], pos: usize) -> bool {
    if pos == 0 {
        return true;
    }
    match bytes.get(pos - 1) {
        Some(&prev) => !is_ident_byte(prev),
        None => true,
    }
}

fn starts_with_at(bytes: &[u8], pos: usize, needle: &[u8]) -> bool {
    bytes
        .get(pos..pos.saturating_add(needle.len()))
        .is_some_and(|slice| slice == needle)
}

fn starts_with_ascii_ci(bytes: &[u8], pos: usize, needle: &[u8]) -> bool {
    bytes
        .get(pos..pos.saturating_add(needle.len()))
        .is_some_and(|slice| slice.eq_ignore_ascii_case(needle))
}

fn scan_pem_private_keys(bytes: &[u8], out: &mut Vec<Candidate>) {
    const BEGIN_PREFIX: &[u8] = b"-----BEGIN ";
    const PRIV_SUFFIX: &[u8] = b"PRIVATE KEY-----";
    const END_PREFIX: &[u8] = b"-----END ";

    let mut i = 0usize;
    while i + BEGIN_PREFIX.len() <= bytes.len() {
        if starts_with_at(bytes, i, BEGIN_PREFIX) {
            let header_search_end = (i + 80).min(bytes.len());
            if let Some(header_end) = find_line_suffix(
                bytes,
                i + BEGIN_PREFIX.len(),
                header_search_end,
                PRIV_SUFFIX,
            ) {
                // Search forward for the matching END ... PRIVATE KEY----- marker.
                let mut j = header_end;
                let mut found_end = None;
                while j + END_PREFIX.len() <= bytes.len() {
                    if starts_with_at(bytes, j, END_PREFIX) {
                        let footer_search_end = (j + 80).min(bytes.len());
                        if let Some(footer_end) = find_line_suffix(
                            bytes,
                            j + END_PREFIX.len(),
                            footer_search_end,
                            PRIV_SUFFIX,
                        ) {
                            found_end = Some(footer_end);
                            break;
                        }
                    }
                    j += 1;
                }
                if let Some(end_pos) = found_end {
                    out.push(Candidate {
                        rule: "pem_private_key",
                        priority: 1,
                        start: i,
                        end: end_pos,
                    });
                    i = end_pos;
                    continue;
                }
            }
        }
        i += 1;
    }
}

fn find_line_suffix(bytes: &[u8], start: usize, limit: usize, suffix: &[u8]) -> Option<usize> {
    let mut pos = start;
    while pos + suffix.len() <= limit {
        let b = *bytes.get(pos)?;
        if b == b'\n' || b == b'\r' {
            return None;
        }
        if starts_with_at(bytes, pos, suffix) {
            return Some(pos + suffix.len());
        }
        // Only allow uppercase ASCII letters, digits, spaces, and hyphens inside PEM header labels.
        if !(b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ' || b == b'-') {
            return None;
        }
        pos += 1;
    }
    None
}

fn scan_anthropic_keys(bytes: &[u8], out: &mut Vec<Candidate>) {
    const PREFIX: &[u8] = b"sk-ant-";
    let mut i = 0usize;
    while i + PREFIX.len() <= bytes.len() {
        if starts_with_at(bytes, i, PREFIX) && has_valid_left_boundary(bytes, i) {
            let mut end = i + PREFIX.len();
            while let Some(&b) = bytes.get(end) {
                if is_token_char(b) {
                    end += 1;
                } else {
                    break;
                }
            }
            if end - (i + PREFIX.len()) >= 16 {
                out.push(Candidate {
                    rule: "anthropic_api_key",
                    priority: 2,
                    start: i,
                    end,
                });
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_openai_keys(bytes: &[u8], out: &mut Vec<Candidate>) {
    const PREFIX: &[u8] = b"sk-";
    let mut i = 0usize;
    while i + PREFIX.len() <= bytes.len() {
        if starts_with_at(bytes, i, PREFIX)
            && !starts_with_at(bytes, i, b"sk-ant-")
            && has_valid_left_boundary(bytes, i)
        {
            let body_start = if starts_with_at(bytes, i + 3, b"proj-") {
                i + 8
            } else if starts_with_at(bytes, i + 3, b"svcacct-") {
                i + 11
            } else {
                i + 3
            };
            let mut end = body_start;
            while let Some(&b) = bytes.get(end) {
                if is_token_char(b) {
                    end += 1;
                } else {
                    break;
                }
            }
            if end.saturating_sub(body_start) >= 20 {
                out.push(Candidate {
                    rule: "openai_api_key",
                    priority: 3,
                    start: i,
                    end,
                });
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_aws_access_keys(bytes: &[u8], out: &mut Vec<Candidate>) {
    let mut i = 0usize;
    while i + 20 <= bytes.len() {
        if (starts_with_at(bytes, i, b"AKIA") || starts_with_at(bytes, i, b"ASIA"))
            && has_valid_left_boundary(bytes, i)
        {
            let rest_valid = bytes.get(i + 4..i + 20).is_some_and(|slice| {
                slice
                    .iter()
                    .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            });
            let right_ok = match bytes.get(i + 20) {
                Some(&next) => !is_ident_byte(next),
                None => true,
            };
            if rest_valid && right_ok {
                out.push(Candidate {
                    rule: "aws_access_key",
                    priority: 4,
                    start: i,
                    end: i + 20,
                });
                i += 20;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_github_tokens(bytes: &[u8], out: &mut Vec<Candidate>) {
    const SHORT_PREFIXES: &[&[u8]] = &[b"ghp_", b"gho_", b"ghu_", b"ghs_", b"ghr_"];
    const PAT_PREFIX: &[u8] = b"github_pat_";

    let mut i = 0usize;
    while i < bytes.len() {
        if !has_valid_left_boundary(bytes, i) {
            i += 1;
            continue;
        }
        if starts_with_at(bytes, i, PAT_PREFIX) {
            let mut end = i + PAT_PREFIX.len();
            while let Some(&b) = bytes.get(end) {
                if b.is_ascii_alphanumeric() || b == b'_' {
                    end += 1;
                } else {
                    break;
                }
            }
            if end - (i + PAT_PREFIX.len()) >= 22 {
                out.push(Candidate {
                    rule: "github_token",
                    priority: 5,
                    start: i,
                    end,
                });
                i = end;
                continue;
            }
        } else if SHORT_PREFIXES.iter().any(|p| starts_with_at(bytes, i, p)) {
            let mut end = i + 4;
            while let Some(&b) = bytes.get(end) {
                if b.is_ascii_alphanumeric() {
                    end += 1;
                } else {
                    break;
                }
            }
            if end - (i + 4) >= 20 {
                out.push(Candidate {
                    rule: "github_token",
                    priority: 5,
                    start: i,
                    end,
                });
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_jwts(bytes: &[u8], out: &mut Vec<Candidate>) {
    let mut i = 0usize;
    while i + 3 < bytes.len() {
        let left_ok = i == 0
            || bytes
                .get(i - 1)
                .is_some_and(|&prev| !is_base64url_char(prev) && prev != b'.');
        if left_ok && starts_with_at(bytes, i, b"eyJ") {
            let mut p1 = i + 3;
            while let Some(&b) = bytes.get(p1) {
                if is_base64url_char(b) {
                    p1 += 1;
                } else {
                    break;
                }
            }
            if p1 - i >= 8 && bytes.get(p1) == Some(&b'.') && starts_with_at(bytes, p1 + 1, b"eyJ")
            {
                let s2 = p1 + 1;
                let mut p2 = s2 + 3;
                while let Some(&b) = bytes.get(p2) {
                    if is_base64url_char(b) {
                        p2 += 1;
                    } else {
                        break;
                    }
                }
                if p2 - s2 >= 8 && bytes.get(p2) == Some(&b'.') {
                    let s3 = p2 + 1;
                    let mut p3 = s3;
                    while let Some(&b) = bytes.get(p3) {
                        if is_base64url_char(b) {
                            p3 += 1;
                        } else {
                            break;
                        }
                    }
                    if p3 - s3 >= 8 {
                        out.push(Candidate {
                            rule: "jwt_token",
                            priority: 6,
                            start: i,
                            end: p3,
                        });
                        i = p3;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
}

fn scan_db_passwords(bytes: &[u8], out: &mut Vec<Candidate>) {
    const SCHEMES: &[&[u8]] = &[
        b"postgresql://",
        b"postgres://",
        b"mysql://",
        b"rediss://",
        b"redis://",
        b"mongodb+srv://",
        b"mongodb://",
    ];

    let mut i = 0usize;
    while i < bytes.len() {
        let matched_scheme = SCHEMES
            .iter()
            .copied()
            .find(|scheme| starts_with_ascii_ci(bytes, i, scheme));
        if let Some(scheme) = matched_scheme {
            if i == 0
                || bytes
                    .get(i - 1)
                    .is_some_and(|&b| !b.is_ascii_alphanumeric())
            {
                let auth_start = i + scheme.len();
                let mut auth_end = auth_start;
                while let Some(&b) = bytes.get(auth_end) {
                    if b.is_ascii_whitespace()
                        || matches!(
                            b,
                            b'/' | b'?'
                                | b'#'
                                | b'"'
                                | b'\''
                                | b'`'
                                | b')'
                                | b'>'
                                | b']'
                                | b','
                                | b';'
                        )
                    {
                        break;
                    }
                    auth_end += 1;
                }
                if let Some(authority) = bytes.get(auth_start..auth_end) {
                    if let Some(rel_at) = authority.iter().rposition(|&b| b == b'@') {
                        let host_len = authority.len().saturating_sub(rel_at + 1);
                        if host_len > 0 {
                            let userinfo = &authority[..rel_at];
                            if let Some(rel_colon) = userinfo.iter().position(|&b| b == b':') {
                                let pass_start = auth_start + rel_colon + 1;
                                let pass_end = auth_start + rel_at;
                                if pass_end > pass_start
                                    && bytes.get(pass_start..pass_end)
                                        != Some(b"[REDACTED:db_password]")
                                {
                                    out.push(Candidate {
                                        rule: "db_password",
                                        priority: 7,
                                        start: pass_start,
                                        end: pass_end,
                                    });
                                }
                            }
                        }
                    }
                }
                i = auth_end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_bearer_tokens(bytes: &[u8], out: &mut Vec<Candidate>) {
    const BEARER: &[u8] = b"bearer";
    let mut i = 0usize;
    while i + BEARER.len() + 1 < bytes.len() {
        if starts_with_ascii_ci(bytes, i, BEARER) && has_valid_left_boundary(bytes, i) {
            let mut ws = i + BEARER.len();
            let mut saw_space = false;
            while let Some(&b) = bytes.get(ws) {
                if b == b' ' || b == b'\t' {
                    saw_space = true;
                    ws += 1;
                } else {
                    break;
                }
            }
            if saw_space {
                let token_start = ws;
                let mut token_end = token_start;
                while let Some(&b) = bytes.get(token_end) {
                    if is_bearer_token_char(b) {
                        token_end += 1;
                    } else {
                        break;
                    }
                }
                // Trim trailing sentence punctuation (e.g. a trailing period).
                while token_end > token_start && bytes.get(token_end - 1) == Some(&b'.') {
                    token_end -= 1;
                }
                let token_len = token_end.saturating_sub(token_start);
                let has_alnum = bytes
                    .get(token_start..token_end)
                    .is_some_and(|s| s.iter().any(u8::is_ascii_alphanumeric));
                if token_len >= 20 && has_alnum {
                    out.push(Candidate {
                        rule: "bearer_token",
                        priority: 8,
                        start: i,
                        end: token_end,
                    });
                    i = token_end;
                    continue;
                }
            }
        }
        i += 1;
    }
}

fn scan_prc_resident_ids(bytes: &[u8], out: &mut Vec<Candidate>) {
    let mut i = 0usize;
    while i + 18 <= bytes.len() {
        let ok = has_valid_left_boundary(bytes, i)
            && bytes.get(i + 18).is_none_or(|&next| !is_ident_byte(next))
            && bytes.get(i..i + 18).is_some_and(is_valid_prc_resident_id);
        if ok {
            out.push(Candidate {
                rule: "prc_resident_id",
                priority: 9,
                start: i,
                end: i + 18,
            });
            i += 18;
            continue;
        }
        i += 1;
    }
}

fn is_valid_prc_resident_id(slice: &[u8]) -> bool {
    let (Some(p17), Some(&last)) = (slice.get(..17), slice.get(17)) else {
        return false;
    };
    if slice.len() != 18
        || !p17.iter().all(u8::is_ascii_digit)
        || !(last.is_ascii_digit() || last == b'X' || last == b'x')
    {
        return false;
    }
    let province = parse_u32_digits(&p17[0..2]);
    let year = parse_u32_digits(&p17[6..10]);
    let month = parse_u32_digits(&p17[10..12]);
    let day = parse_u32_digits(&p17[12..14]);
    let valid_province = matches!(
        province,
        11..=15 | 21..=23 | 31..=37 | 41..=46 | 50..=54 | 61..=65 | 71 | 81 | 82
    );
    if !valid_province || !(1900..=2099).contains(&year) || !(1..=12).contains(&month) {
        return false;
    }
    let is_leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap {
                29
            } else {
                28
            }
        }
        _ => 0,
    };
    if day == 0 || day > max_day {
        return false;
    }
    const WEIGHTS: [u32; 17] = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
    const CHECK_MAP: [u8; 11] = *b"10X98765432";
    let sum: u32 = p17
        .iter()
        .zip(WEIGHTS)
        .map(|(&b, w)| u32::from(b - b'0') * w)
        .sum();
    CHECK_MAP.get((sum % 11) as usize) == Some(&last.to_ascii_uppercase())
}

fn parse_u32_digits(digits: &[u8]) -> u32 {
    digits
        .iter()
        .fold(0u32, |acc, &b| acc * 10 + u32::from(b - b'0'))
}

fn scan_payment_card_numbers(bytes: &[u8], out: &mut Vec<Candidate>) {
    let mut i = 0usize;
    while i < bytes.len() {
        if !bytes[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let left_ok = i == 0
            || bytes.get(i - 1).is_some_and(|&prev| {
                !is_ident_byte(prev)
                    && (prev != b'-'
                        || i < 2
                        || bytes.get(i - 2).is_none_or(|&p2| !is_ident_byte(p2)))
            });
        if !left_ok {
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            continue;
        }
        let (start, mut end) = (i, i);
        let mut digits: Vec<u8> = Vec::with_capacity(20);
        let mut sep: Option<u8> = None;
        while let Some(&b) = bytes.get(end) {
            if b.is_ascii_digit() {
                digits.push(b - b'0');
                end += 1;
            } else if (b == b' ' || b == b'-')
                && bytes.get(end + 1).is_some_and(u8::is_ascii_digit)
                && sep.is_none_or(|s| s == b)
            {
                sep = Some(b);
                end += 1;
            } else {
                break;
            }
        }
        let right_ok = bytes.get(end).is_none_or(|&next| {
            !is_ident_byte(next)
                && (next != b'-' || bytes.get(end + 1).is_none_or(|&n2| !is_ident_byte(n2)))
        });
        if right_ok && is_valid_non_test_card(&digits) {
            out.push(Candidate {
                rule: "payment_card_number",
                priority: 10,
                start,
                end,
            });
        }
        i = end.max(i + 1);
    }
}

fn is_valid_non_test_card(digits: &[u8]) -> bool {
    if !(13..=19).contains(&digits.len()) || digits.iter().all(|&d| d == digits[0]) {
        return false;
    }
    let valid_iin = matches!(digits[0], 3..=6)
        || (digits[0] == 2
            && (2221..=2720).contains(
                &(u32::from(digits[0]) * 1000
                    + u32::from(digits[1]) * 100
                    + u32::from(digits[2]) * 10
                    + u32::from(digits[3])),
            ));
    let is_test = matches!(
        [digits[0], digits[1], digits[2], digits[3]],
        [4, 1, 1, 1] | [4, 2, 4, 2] | [5, 5, 5, 5] | [0, 0, 0, 0] | [1, 1, 1, 1] | [9, 9, 9, 9]
    ) || matches!(
        digits,
        [4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2]
            | [6, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 7]
            | [3, 7, 8, 2, 8, 2, 2, 4, 6, 3, 1, 0, 0, 0, 5]
    );
    if !valid_iin || is_test {
        return false;
    }
    let mut sum = 0u32;
    let mut double = false;
    for &d in digits.iter().rev() {
        let mut v = u32::from(d);
        if double {
            v = if v * 2 > 9 { v * 2 - 9 } else { v * 2 };
        }
        sum += v;
        double = !double;
    }
    sum % 10 == 0
}

fn scan_plaintext_passwords(input: &str, out: &mut Vec<Candidate>) {
    const EN: &[&str] = &[
        "password is",
        "password:",
        "password =",
        "password=",
        "passwd is",
        "passwd:",
        "passwd =",
        "passwd=",
    ];
    const ZH: &[&str] = &[
        "密码是",
        "密码：",
        "密码:",
        "密码为",
        "口令是",
        "口令：",
        "口令:",
    ];
    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < input.len() {
        let Some(rest) = input.get(i..) else { break };
        let matched_len = if has_valid_left_boundary(bytes, i) {
            EN.iter().find_map(|&p| {
                (starts_with_ascii_ci(bytes, i, p.as_bytes())
                    && (!p.ends_with("is")
                        || bytes
                            .get(i + p.len())
                            .is_some_and(|&b| b == b' ' || b == b'\t')))
                .then_some(p.len())
            })
        } else {
            None
        }
        .or_else(|| {
            ZH.iter()
                .find_map(|&p| rest.starts_with(p).then_some(p.len()))
        });

        if let Some(plen) = matched_len {
            let mut pos = i + plen;
            while bytes.get(pos).is_some_and(|&b| b == b' ' || b == b'\t') {
                pos += 1;
            }
            let quote = bytes
                .get(pos)
                .copied()
                .filter(|&b| matches!(b, b'"' | b'\'' | b'`'));
            if quote.is_some() {
                pos += 1;
            }
            let val_start = pos;
            let mut val_end = val_start;
            while let Some(ch) = input.get(val_end..).and_then(|s| s.chars().next()) {
                if ch.is_whitespace()
                    || quote.is_some_and(|q| ch == char::from(q))
                    || matches!(ch, ',' | ';' | '，' | '；' | '。' | ')' | ']' | '}' | '>')
                {
                    break;
                }
                val_end += ch.len_utf8();
            }
            if quote.is_none() && val_end > val_start && bytes.get(val_end - 1) == Some(&b'.') {
                val_end -= 1;
            }
            if input
                .get(val_start..val_end)
                .is_some_and(looks_like_actual_secret)
            {
                out.push(Candidate {
                    rule: "plaintext_password",
                    priority: 11,
                    start: val_start,
                    end: val_end,
                });
                i = val_end;
                continue;
            }
        }
        i += rest.chars().next().map_or(1, char::len_utf8);
    }
}

fn looks_like_actual_secret(val: &str) -> bool {
    if !(8..=128).contains(&val.len()) || !val.bytes().all(|b| (0x21..=0x7E).contains(&b)) {
        return false;
    }
    let lower = val.to_ascii_lowercase();
    let excluded_prefix = ["[REDACTED:", "$", "%", "<", "{{", "/", "./"]
        .iter()
        .any(|p| val.starts_with(p))
        || lower.starts_with("http://")
        || lower.starts_with("https://");
    let excluded_marker = val.contains("***")
        || val.bytes().all(|b| b == b'*' || b == b'x' || b == b'X')
        || [
            "your_password",
            "your-password",
            "changeme",
            "placeholder",
            "redacted",
            "example_pass",
            "example-pass",
            "secret_here",
        ]
        .iter()
        .any(|p| lower.contains(p));
    if excluded_prefix || excluded_marker {
        return false;
    }
    let has_digit = val.bytes().any(|b| b.is_ascii_digit());
    let has_symbol = val.bytes().any(|b| b.is_ascii_punctuation());
    let classes = usize::from(val.bytes().any(|b| b.is_ascii_lowercase()))
        + usize::from(val.bytes().any(|b| b.is_ascii_uppercase()))
        + usize::from(has_digit)
        + usize::from(has_symbol);
    classes >= 2 && (has_digit || has_symbol)
}

/// Gitleaks-aligned high-frequency provider token scanners (Stripe, Slack, Google API, GitLab,
/// HuggingFace, SendGrid).
fn scan_gitleaks_provider_tokens(bytes: &[u8], out: &mut Vec<Candidate>) {
    scan_prefixed_token(bytes, b"sk_live_", 20, "stripe_secret_key", 5, out);
    scan_prefixed_token(bytes, b"rk_live_", 20, "stripe_secret_key", 5, out);
    scan_prefixed_token(bytes, b"glpat-", 20, "gitlab_pat", 5, out);
    scan_prefixed_token(bytes, b"hf_", 20, "huggingface_token", 5, out);
    scan_slack_tokens(bytes, out);
    scan_google_api_keys(bytes, out);
    scan_sendgrid_keys(bytes, out);
}

fn scan_prefixed_token(
    bytes: &[u8],
    prefix: &[u8],
    min_body_len: usize,
    rule: &'static str,
    priority: u8,
    out: &mut Vec<Candidate>,
) {
    let mut i = 0usize;
    while i + prefix.len() <= bytes.len() {
        if starts_with_at(bytes, i, prefix) && has_valid_left_boundary(bytes, i) {
            let mut end = i + prefix.len();
            while let Some(&b) = bytes.get(end) {
                if is_token_char(b) {
                    end += 1;
                } else {
                    break;
                }
            }
            if end.saturating_sub(i + prefix.len()) >= min_body_len {
                out.push(Candidate {
                    rule,
                    priority,
                    start: i,
                    end,
                });
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_slack_tokens(bytes: &[u8], out: &mut Vec<Candidate>) {
    const PREFIXES: &[&[u8]] = &[b"xoxb-", b"xoxp-", b"xoxa-", b"xoxr-", b"xoxs-"];
    let mut i = 0usize;
    while i + 5 <= bytes.len() {
        if has_valid_left_boundary(bytes, i) && PREFIXES.iter().any(|p| starts_with_at(bytes, i, p))
        {
            let mut end = i + 5;
            while let Some(&b) = bytes.get(end) {
                if is_token_char(b) {
                    end += 1;
                } else {
                    break;
                }
            }
            if end - (i + 5) >= 18 {
                out.push(Candidate {
                    rule: "slack_token",
                    priority: 5,
                    start: i,
                    end,
                });
                i = end;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_google_api_keys(bytes: &[u8], out: &mut Vec<Candidate>) {
    const PREFIX: &[u8] = b"AIza";
    let mut i = 0usize;
    while i + 39 <= bytes.len() {
        if starts_with_at(bytes, i, PREFIX) && has_valid_left_boundary(bytes, i) {
            let valid_body = bytes
                .get(i + 4..i + 39)
                .is_some_and(|s| s.iter().all(|&b| is_token_char(b)));
            let right_ok = bytes.get(i + 39).is_none_or(|&b| !is_ident_byte(b));
            if valid_body && right_ok {
                out.push(Candidate {
                    rule: "google_api_key",
                    priority: 5,
                    start: i,
                    end: i + 39,
                });
                i += 39;
                continue;
            }
        }
        i += 1;
    }
}

fn scan_sendgrid_keys(bytes: &[u8], out: &mut Vec<Candidate>) {
    const PREFIX: &[u8] = b"SG.";
    let mut i = 0usize;
    while i + 3 <= bytes.len() {
        if starts_with_at(bytes, i, PREFIX) && has_valid_left_boundary(bytes, i) {
            let mut p1 = i + 3;
            while let Some(&b) = bytes.get(p1) {
                if is_token_char(b) {
                    p1 += 1;
                } else {
                    break;
                }
            }
            if p1 - (i + 3) >= 16 && bytes.get(p1) == Some(&b'.') {
                let mut p2 = p1 + 1;
                while let Some(&b) = bytes.get(p2) {
                    if is_token_char(b) {
                        p2 += 1;
                    } else {
                        break;
                    }
                }
                if p2 - (p1 + 1) >= 24 {
                    out.push(Candidate {
                        rule: "sendgrid_api_key",
                        priority: 5,
                        start: i,
                        end: p2,
                    });
                    i = p2;
                    continue;
                }
            }
        }
        i += 1;
    }
}

/// Entropy-gated generic secret assignment scanner with UUID and git-SHA false-positive filters.
fn scan_entropy_secret_assignments(input: &str, mode: RedactMode, out: &mut Vec<Candidate>) {
    const STRICT_KEYS: &[&str] = &[
        "api_key",
        "apikey",
        "secret_key",
        "client_secret",
        "access_token",
        "auth_token",
        "private_token",
        "webhook_secret",
        "signing_secret",
        "secret",
        "token",
    ];
    const BALANCED_KEYS: &[&str] = &[
        "api_key",
        "secret_key",
        "client_secret",
        "access_token",
        "auth_token",
        "private_token",
        "webhook_secret",
        "signing_secret",
    ];

    let (keys, entropy_floor, min_len) = match mode {
        RedactMode::Strict => (STRICT_KEYS, 3.4_f64, 16usize),
        RedactMode::Balanced => (BALANCED_KEYS, 4.0_f64, 20usize),
    };

    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < input.len() {
        let Some(rest) = input.get(i..) else { break };
        let matched_key_len = if has_valid_left_boundary(bytes, i) {
            keys.iter()
                .find_map(|&k| starts_with_ascii_ci(bytes, i, k.as_bytes()).then_some(k.len()))
        } else {
            None
        };

        if let Some(klen) = matched_key_len {
            let mut pos = i + klen;
            while bytes.get(pos).is_some_and(|&b| b == b' ' || b == b'\t') {
                pos += 1;
            }
            if bytes.get(pos).is_some_and(|&b| b == b'=' || b == b':') {
                pos += 1;
                while bytes.get(pos).is_some_and(|&b| b == b' ' || b == b'\t') {
                    pos += 1;
                }
                let quote = bytes
                    .get(pos)
                    .copied()
                    .filter(|&b| matches!(b, b'"' | b'\'' | b'`'));
                if quote.is_some() {
                    pos += 1;
                }
                let val_start = pos;
                let mut val_end = val_start;
                while let Some(ch) = input.get(val_end..).and_then(|s| s.chars().next()) {
                    if ch.is_whitespace()
                        || quote.is_some_and(|q| ch == char::from(q))
                        || matches!(ch, ',' | ';' | '，' | '；' | '。' | ')' | ']' | '}' | '>')
                    {
                        break;
                    }
                    val_end += ch.len_utf8();
                }
                if let Some(val) = input.get(val_start..val_end) {
                    if val.len() >= min_len
                        && val.len() <= 160
                        && !is_uuid_like(val)
                        && !is_plain_hex_hash(val)
                        && looks_like_actual_secret(val)
                        && shannon_entropy(val) >= entropy_floor
                    {
                        out.push(Candidate {
                            rule: "high_entropy_secret",
                            priority: 12,
                            start: val_start,
                            end: val_end,
                        });
                        i = val_end;
                        continue;
                    }
                }
            }
        }
        i += rest.chars().next().map_or(1, char::len_utf8);
    }
}

fn is_uuid_like(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && b.iter()
            .enumerate()
            .all(|(idx, &c)| matches!(idx, 8 | 13 | 18 | 23) || c.is_ascii_hexdigit())
}

fn is_plain_hex_hash(s: &str) -> bool {
    matches!(s.len(), 32 | 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_all_eight_secret_classes_with_zero_residual_plaintext() {
        let pem = concat!(
            "-----BEGIN ",
            "RSA PRIVATE KEY-----\n",
            "MIIEowIBAAKCAQEA7fakeKeyMaterialLineOne1234567890\n",
            "MIIEowIBAAKCAQEA7fakeKeyMaterialLineTwo0987654321\n",
            "-----END RSA PRIVATE KEY-----"
        );
        let anthropic = concat!("sk-ant-", "api03-FakeAnthropicSecret9876543210");
        let openai = concat!("sk-proj-", "FakeOpenAiProjectSecret1234567890abcdef");
        let aws = concat!("AKIA", "IOSFODNN7EXAMPLE");
        let github = concat!("ghp_", "1234567890abcdefghijKLMNOPQRST");
        let github_pat = concat!("github_pat_", "11ABCDEFG_0123456789abcdef");
        let jwt = concat!(
            "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.",
            "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkFsaWNlIn0.",
            "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"
        );
        let db_pass = "SuperSecretDbPass99";
        let db_url = format!("postgres://fdbase:{db_pass}@127.0.0.1:5436/fdbase");
        let bearer_raw = "tok_live_9876543210_abcdefghijklmnop";
        let bearer = format!("Bearer {bearer_raw}");

        let input = format!(
            "pem:\n{pem}\nanthropic={anthropic}\nopenai={openai}\naws={aws}\ngh={github}\npat={github_pat}\njwt={jwt}\ndb={db_url}\nauth={bearer}."
        );

        assert!(contains_secret(&input));
        let res = redact_secrets(&input);

        assert!(res.text.contains("[REDACTED:pem_private_key]"));
        assert!(res.text.contains("[REDACTED:anthropic_api_key]"));
        assert!(res.text.contains("[REDACTED:openai_api_key]"));
        assert!(res.text.contains("[REDACTED:aws_access_key]"));
        assert!(res.text.contains("[REDACTED:github_token]"));
        assert!(res.text.contains("[REDACTED:jwt_token]"));
        assert!(
            res.text
                .contains("postgres://fdbase:[REDACTED:db_password]@127.0.0.1:5436/fdbase")
        );
        assert!(res.text.contains("auth=[REDACTED:bearer_token]."));

        for secret in [
            "fakeKeyMaterialLineOne",
            anthropic,
            openai,
            aws,
            github,
            github_pat,
            jwt,
            db_pass,
            bearer_raw,
        ] {
            assert!(
                !res.text.contains(secret),
                "leaked secret fragment: {secret}"
            );
        }
        assert_eq!(res.redactions.len(), 9);
    }

    #[test]
    fn redacts_password_only_redis_and_mongodb_urls_while_preserving_host() {
        let redis_url = "rediss://:my_redis_secret@cache.internal:6379/0";
        let mongo_url = "mongodb+srv://admin:mongoPass42@cluster0.example.net/app";
        let input = format!("redis={redis_url} mongo={mongo_url}");
        let res = redact_secrets(&input);

        assert_eq!(res.redactions.len(), 2);
        assert!(
            res.text
                .contains("rediss://:[REDACTED:db_password]@cache.internal:6379/0")
        );
        assert!(
            res.text
                .contains("mongodb+srv://admin:[REDACTED:db_password]@cluster0.example.net/app")
        );
        assert!(!res.text.contains("my_redis_secret"));
        assert!(!res.text.contains("mongoPass42"));
    }

    #[test]
    fn does_not_false_positive_on_normal_business_text_or_short_prefixes() {
        let benign = concat!(
            "你好，这是正常的中文业务记录。我们在讨论 sk-1 和 sk-short 的编号规则，",
            "以及普通链接 https://docs.fdbase.example/guide?tab=overview ",
            "和代码变量名 let bearer_count = 3; let akia_prefix = \"AKIA123\"; ",
            "还有没有密码的连接 postgres://readonly@127.0.0.1:5432/fdbase。"
        );

        assert!(!contains_secret(benign));
        let res = redact_secrets(benign);
        assert_eq!(res.text, benign);
        assert!(res.redactions.is_empty());
    }

    #[test]
    fn detects_luhn_cards_prc_ids_and_plaintext_passwords_without_false_positives() {
        let valid_card = "4532-1488-0343-6464";
        let invalid_luhn_card = "4532-1488-0343-6467";
        let test_card = "4242-4242-4242-4242";
        let timestamp = "1735689600000";
        let uuid = "550e8400-e29b-41d4-a716-446655440000";
        let valid_prc_id = "11010519491231002X";
        let invalid_prc_id = "110105194912310021";

        let sensitive = format!(
            "card={valid_card} id={valid_prc_id} password is MyS3cret!99 密码：Abc#2027Pass"
        );
        let res = redact_secrets(&sensitive);
        assert!(res.text.contains("card=[REDACTED:payment_card_number]"));
        assert!(res.text.contains("id=[REDACTED:prc_resident_id]"));
        assert!(
            res.text
                .contains("password is [REDACTED:plaintext_password]")
        );
        assert!(res.text.contains("密码：[REDACTED:plaintext_password]"));
        assert!(!res.text.contains(valid_card));
        assert!(!res.text.contains(valid_prc_id));
        assert!(!res.text.contains("MyS3cret!99"));
        assert!(!res.text.contains("Abc#2027Pass"));

        let benign = format!(
            "Test card {test_card}, bad_luhn={invalid_luhn_card}, ts={timestamp}, uuid={uuid}, bad_id={invalid_prc_id}. "
        ) + "Password reset flow uses argon2id. API key rotation policy is 90 days. "
            + "password is $DB_PASSWORD or ${APP_PASS} or *** or <redacted> or your_password.";
        assert!(!contains_secret(&benign), "unexpected match in: {benign}");
    }

    #[test]
    fn added_secrets_catches_split_edit_pem_assembly_and_ignores_unrelated_edits() {
        let pem_half_1 = concat!(
            "notes\n-----BEGIN ",
            "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7SplitEditKey123456\n"
        );
        let pem_assembled = format!("{pem_half_1}-----END RSA PRIVATE KEY-----");

        assert!(added_secrets("", pem_half_1).is_empty());
        let assembled = added_secrets(pem_half_1, &pem_assembled);
        assert_eq!(assembled.len(), 1);
        assert_eq!(assembled[0].rule, "pem_private_key");

        let existing = concat!(
            "key=",
            "sk-proj-",
            "ExistingSecret1234567890abcdef\nold line"
        );
        let harmless_edit = concat!(
            "key=",
            "sk-proj-",
            "ExistingSecret1234567890abcdef\nnew line"
        );
        assert!(added_secrets(existing, harmless_edit).is_empty());
    }

    #[test]
    fn redacts_gitleaks_provider_tokens_and_avoids_uuid_and_git_sha_false_positives() {
        let stripe = concat!("sk_live_", "51N9x8AbCdEfGhIjKlMnOpQrStUvWx");
        let slack = concat!(
            "xoxb-",
            "123456789012-987654321098-AbCdEfGhIjKlMnOpQrStUvWx"
        );
        let google = concat!("AIza", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q");
        let gitlab = concat!("glpat-", "XyZ1234567890abcdefghijk");
        let hf = concat!("hf_", "AbCdEfGhIjKlMnOpQrStUvWxYz12345678");
        let sendgrid = concat!(
            "SG.",
            "AbCdEfGhIjKlMnOpQrStUv.",
            "0123456789abcdefghijklmnopqrstuvwxyzABCD"
        );
        let text = format!(
            "stripe={stripe} slack={slack} google={google} gl={gitlab} hf={hf} sg={sendgrid}"
        );
        let res = redact_secrets_with_mode(&text, RedactMode::Strict);
        assert_eq!(res.redactions.len(), 6);
        assert!(res.text.contains("[REDACTED:stripe_secret_key]"));
        assert!(res.text.contains("[REDACTED:slack_token]"));
        assert!(res.text.contains("[REDACTED:google_api_key]"));
        assert!(res.text.contains("[REDACTED:gitlab_pat]"));
        assert!(res.text.contains("[REDACTED:huggingface_token]"));
        assert!(res.text.contains("[REDACTED:sendgrid_api_key]"));

        let benign = "token=550e8400-e29b-41d4-a716-446655440000 api_key=a400b931234567890abcdef1234567890abcdef1";
        assert!(!contains_secret_with_mode(benign, RedactMode::Strict));
    }

    #[test]
    fn strict_vs_balanced_entropy_and_cross_edit_assembly_detection() {
        let generic_strict_only = "token=9Kz!mQ2pLx#7vR4wN8tY";
        assert!(shannon_entropy("9Kz!mQ2pLx#7vR4wN8tY") > 3.8);
        assert!(contains_secret_with_mode(
            generic_strict_only,
            RedactMode::Strict
        ));
        assert!(!contains_secret_with_mode(
            generic_strict_only,
            RedactMode::Balanced
        ));

        let before = "note: sk_live_ 51N9x8AbCdEfGhIjKlMnOpQrStUvWx";
        let after = concat!("note: sk_live_", "51N9x8AbCdEfGhIjKlMnOpQrStUvWx");
        let detected = detect_cross_edit_secret(before, after);
        assert_eq!(detected.len(), 1);
        assert_eq!(detected[0].rule, "stripe_secret_key");
    }
}
