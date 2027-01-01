//! Provider-specific gitleaks-aligned token scanners and Shannon-entropy assignment rules.

use super::secrets::{
    Candidate, RedactMode, has_valid_left_boundary, is_ident_byte, is_token_char, shannon_entropy,
    starts_with_ascii_ci, starts_with_at,
};

pub(super) fn scan_gitleaks_provider_tokens(bytes: &[u8], out: &mut Vec<Candidate>) {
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
pub(super) fn scan_entropy_secret_assignments(
    input: &str,
    mode: RedactMode,
    out: &mut Vec<Candidate>,
) {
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

pub(super) fn scan_plaintext_passwords(input: &str, out: &mut Vec<Candidate>) {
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
