//! Conservative mixed CJK/ASCII token estimator (pure functions, zero I/O).

/// Fixed framing token overhead added per chat message (role markers, separators).
pub const MESSAGE_FRAMING_TOKENS: usize = 4;

/// Conservatively estimates the token count of `text`.
///
/// - Empty text returns `0`.
/// - CJK ideographs, kana, Hangul, and CJK punctuation are estimated at `ceil(cjk * 2 / 3)`
///   (~1.5 characters per token).
/// - ASCII and other non-CJK characters are estimated at `ceil(other / 4)` (~4 characters per token).
/// - Any non-empty text returns at least `1`.
#[must_use]
pub fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }

    let mut cjk = 0usize;
    let mut other = 0usize;
    for ch in text.chars() {
        if is_cjk(ch) {
            cjk += 1;
        } else {
            other += 1;
        }
    }

    let cjk_tokens = cjk.saturating_mul(2).div_ceil(3);
    let other_tokens = other.div_ceil(4);
    cjk_tokens.saturating_add(other_tokens).max(1)
}

/// Estimates the token count of a single chat message, including the fixed per-message framing
/// overhead ([`MESSAGE_FRAMING_TOKENS`] = 4).
#[must_use]
pub fn estimate_message_tokens(role: &str, content: &str) -> usize {
    MESSAGE_FRAMING_TOKENS
        .saturating_add(estimate_tokens(role))
        .saturating_add(estimate_tokens(content))
}

fn is_cjk(ch: char) -> bool {
    matches!(
        u32::from(ch),
        0x1100..=0x11FF       // Hangul Jamo
        | 0x2E80..=0x2FDF     // CJK Radicals Supplement & Kangxi Radicals
        | 0x3000..=0x31FF     // CJK Symbols & Punctuation, Kana, Bopomofo, Hangul Compat
        | 0x3400..=0x4DBF     // CJK Unified Ideographs Extension A
        | 0x4E00..=0x9FFF     // CJK Unified Ideographs
        | 0xAC00..=0xD7AF     // Hangul Syllables
        | 0xF900..=0xFAFF     // CJK Compatibility Ideographs
        | 0xFF00..=0xFFEF     // Halfwidth and Fullwidth Forms
        | 0x2_0000..=0x3_FFFF // CJK Unified Ideographs Extensions B+
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn estimates_empty_ascii_cjk_and_mixed_texts() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("a"), 1);
        assert_eq!(estimate_tokens("abcd"), 1);
        assert_eq!(estimate_tokens("abcde"), 2);
        // 3 CJK chars -> ceil(3 * 2 / 3) = 2
        assert_eq!(estimate_tokens("你好呀"), 2);
        // 4 CJK chars -> ceil(4 * 2 / 3) = 3
        assert_eq!(estimate_tokens("你好世界"), 3);
        // Mixed: 4 CJK (3 tokens) + 5 ASCII " rust" (2 tokens) = 5
        assert_eq!(estimate_tokens("你好世界 rust"), 5);
    }

    #[test]
    fn message_tokens_include_four_token_framing_overhead() {
        let content = "hello world";
        let role = "user";
        assert_eq!(
            estimate_message_tokens(role, content),
            4 + estimate_tokens(role) + estimate_tokens(content)
        );
    }
}
