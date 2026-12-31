//! Deterministic content fingerprinting for memory deduplication and tombstone matching (zero I/O).

use sha2::{Digest, Sha256};

/// Computes a deterministic lowercase hex SHA-256 fingerprint for `content` after canonicalizing:
/// - stripping leading Markdown list bullets (`- `, `* `, `• `, and numbered `1. ` / `1) `) per line,
/// - collapsing all runs of Unicode whitespace to a single ASCII space,
/// - stripping trailing sentence punctuation (`.`, `。`, `;`, `；`, `!`, `！`), and
/// - lowercasing Unicode while preserving CJK characters cleanly.
#[must_use]
pub fn compute_memory_fingerprint(content: &str) -> String {
    let normalized = normalize_memory_text(content);
    let digest = Sha256::digest(normalized.as_bytes());
    hex::encode(digest)
}

fn normalize_memory_text(content: &str) -> String {
    let mut collapsed = String::with_capacity(content.len());
    let mut wrote_any = false;

    for raw_line in content.lines() {
        let stripped = strip_leading_list_bullet(raw_line.trim_start());
        let mut prev_ws = !wrote_any;
        for ch in stripped.chars() {
            if ch.is_whitespace() {
                if !prev_ws {
                    collapsed.push(' ');
                    prev_ws = true;
                }
            } else {
                if wrote_any && prev_ws && !collapsed.ends_with(' ') {
                    collapsed.push(' ');
                }
                prev_ws = false;
                wrote_any = true;
                for lower in ch.to_lowercase() {
                    collapsed.push(lower);
                }
            }
        }
        if wrote_any && !collapsed.ends_with(' ') {
            collapsed.push(' ');
        }
    }

    let trimmed = collapsed.trim();
    let without_trailing_punct = trimmed
        .trim_end_matches(|ch: char| {
            ch.is_whitespace() || matches!(ch, '.' | '。' | ';' | '；' | '!' | '！')
        })
        .trim();

    without_trailing_punct.to_string()
}

fn strip_leading_list_bullet(mut line: &str) -> &str {
    loop {
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed
            .strip_prefix("- ")
            .or_else(|| trimmed.strip_prefix("* "))
            .or_else(|| trimmed.strip_prefix("• "))
        {
            line = rest;
            continue;
        }

        // Numbered list prefix: one or more ASCII digits followed by ". " or ") ".
        let digit_count = trimmed.bytes().take_while(u8::is_ascii_digit).count();
        if digit_count > 0 {
            if let Some(after_digits) = trimmed.get(digit_count..) {
                if let Some(rest) = after_digits
                    .strip_prefix(". ")
                    .or_else(|| after_digits.strip_prefix(") "))
                {
                    line = rest;
                    continue;
                }
            }
        }

        return trimmed;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_bullets_whitespace_case_and_trailing_punctuation() {
        let a = compute_memory_fingerprint("-   User prefers   Rust.");
        let b = compute_memory_fingerprint("* user prefers rust!");
        let c = compute_memory_fingerprint("1. USER PREFERS RUST;");
        let d = compute_memory_fingerprint("• user\tprefers\nrust。");

        assert_eq!(a.len(), 64);
        assert_eq!(a, b);
        assert_eq!(b, c);
        assert_eq!(c, d);
    }

    #[test]
    fn preserves_cjk_semantics_and_distinguishes_distinct_facts() {
        let zh_a = compute_memory_fingerprint("- 默认使用 PG17 单库真源。");
        let zh_b = compute_memory_fingerprint("2.   默认使用   pg17 单库真源！");
        let zh_other = compute_memory_fingerprint("默认使用 MySQL 单库真源。");

        assert_eq!(zh_a, zh_b);
        assert_ne!(zh_a, zh_other);
    }
}
