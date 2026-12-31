//! Pre-write secret and credential redaction engine (hand-written, zero regex dependencies).
//!
//! Scans arbitrary text for high-risk credentials (PEM private keys, Anthropic/OpenAI API keys,
//! AWS access keys, GitHub tokens, JWTs, database URL passwords, and Bearer tokens) and replaces
//! each matched span with `[REDACTED:<rule>]`.

/// A single matched credential span in the original input string (byte offsets).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedactionMatch {
    pub rule: &'static str,
    pub start: usize,
    pub end: usize,
}

/// Result of running [`redact_secrets`] over an input string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RedactionResult {
    pub text: String,
    pub redactions: Vec<RedactionMatch>,
}

/// Redacts all supported high-risk credentials from `input`, replacing each matched span with
/// `[REDACTED:<rule>]`.
#[must_use]
pub fn redact_secrets(input: &str) -> RedactionResult {
    let matches = find_all_matches(input);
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

/// Returns `true` if `input` contains at least one supported credential pattern.
#[must_use]
pub fn contains_secret(input: &str) -> bool {
    !find_all_matches(input).is_empty()
}

#[derive(Debug, Clone)]
struct Candidate {
    rule: &'static str,
    priority: u8,
    start: usize,
    end: usize,
}

fn find_all_matches(input: &str) -> Vec<RedactionMatch> {
    let bytes = input.as_bytes();
    let mut candidates = Vec::new();

    scan_pem_private_keys(bytes, &mut candidates);
    scan_anthropic_keys(bytes, &mut candidates);
    scan_openai_keys(bytes, &mut candidates);
    scan_aws_access_keys(bytes, &mut candidates);
    scan_github_tokens(bytes, &mut candidates);
    scan_jwts(bytes, &mut candidates);
    scan_db_passwords(bytes, &mut candidates);
    scan_bearer_tokens(bytes, &mut candidates);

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
}
