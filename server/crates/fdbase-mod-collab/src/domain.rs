//! Pure validation helpers and deterministic `@mention` extraction for `fdbase-mod-collab`.

use std::collections::HashSet;

use fdbase_proto::AppError;
use fdbase_proto::dto::collab::CollabAnchor;

/// Active presence visibility window in seconds.
pub const PRESENCE_TTL_SECS: i64 = 90;

/// Maximum allowed length (in Unicode scalar values) of an anchored `fdb://` target URI.
pub const MAX_TARGET_URI_CHARS: usize = 512;

/// Maximum allowed length (in Unicode scalar values) of a comment body.
pub const MAX_COMMENT_BODY_CHARS: usize = 8000;

/// Maximum allowed length (in Unicode scalar values) of an anchor quote.
pub const MAX_ANCHOR_QUOTE_CHARS: usize = 2000;

/// Maximum allowed length (in Unicode scalar values) of an anchor section path.
pub const MAX_SECTION_PATH_CHARS: usize = 512;

/// Maximum allowed length (in Unicode scalar values) of a presence cursor label.
pub const MAX_CURSOR_LABEL_CHARS: usize = 128;

/// Maximum number of unique mentions extracted from a single comment body.
pub const MAX_MENTIONS: usize = 20;

/// Validates an anchored `fdb://` target URI.
///
/// Requires the `fdb://` scheme prefix, a non-empty resource path, at most `512` characters,
/// and forbids whitespace, `..` path traversal segments, and control characters.
pub fn validate_target_uri(uri: &str) -> Result<String, AppError> {
    if uri.is_empty() {
        return Err(AppError::BadRequest("target_uri must not be empty".into()));
    }
    if uri.chars().count() > MAX_TARGET_URI_CHARS {
        return Err(AppError::BadRequest(format!(
            "target_uri must be at most {MAX_TARGET_URI_CHARS} characters"
        )));
    }
    if uri.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(AppError::BadRequest(
            "target_uri must not contain whitespace or control characters".into(),
        ));
    }
    if uri.contains("..") {
        return Err(AppError::BadRequest(
            "target_uri must not contain '..'".into(),
        ));
    }
    let Some(rest) = uri.strip_prefix("fdb://") else {
        return Err(AppError::BadRequest(
            "target_uri must start with 'fdb://'".into(),
        ));
    };
    if rest.is_empty() || rest.trim_matches('/').is_empty() {
        return Err(AppError::BadRequest(
            "target_uri must include a non-empty resource path after 'fdb://'".into(),
        ));
    }
    Ok(uri.to_string())
}

/// Validates and trims a collaboration comment body.
///
/// Requires non-empty trimmed content of at most `8000` characters.
pub fn validate_comment_body(body: &str) -> Result<String, AppError> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "comment body must not be empty".into(),
        ));
    }
    if trimmed.chars().count() > MAX_COMMENT_BODY_CHARS {
        return Err(AppError::BadRequest(format!(
            "comment body must be at most {MAX_COMMENT_BODY_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Extracts unique `@handle`, `@email`, and `@中文名` mention tokens from `body`.
///
/// Skips email addresses such as `alice@corp.io` where `@` is immediately preceded by an
/// alphanumeric character, deduplicates case-insensitively while preserving first-seen order,
/// and caps the returned list at `MAX_MENTIONS` (20).
#[must_use]
pub fn extract_mentions(body: &str) -> Vec<String> {
    let mut mentions = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let chars: Vec<char> = body.chars().collect();
    let len = chars.len();
    let mut i = 0;

    while i < len {
        if chars[i] != '@' {
            i += 1;
            continue;
        }

        // Skip embedded email addresses like `user@example.com` where `@` is preceded by
        // an alphanumeric character.
        if i > 0 && chars[i - 1].is_alphanumeric() {
            i += 1;
            continue;
        }

        let start = i + 1;
        let mut end = start;
        while end < len && is_mention_char(chars[end]) {
            end += 1;
        }

        let mut token_end = end;
        while token_end > start && matches!(chars[token_end - 1], '.' | '-' | '@') {
            token_end -= 1;
        }

        if token_end > start {
            let token: String = chars[start..token_end].iter().collect();
            let normalized = token.to_lowercase();
            if seen.insert(normalized) {
                mentions.push(token);
                if mentions.len() >= MAX_MENTIONS {
                    break;
                }
            }
        }

        i = if end > start { end } else { i + 1 };
    }

    mentions
}

fn is_mention_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '@')
}

/// Validates an optional `CollabAnchor`, defaulting to an empty anchor when omitted.
///
/// Checks quote length (`<= 2000`), section path length (`<= 512`), `page_no >= 1`,
/// non-negative offsets, and `start_offset <= end_offset` when both are provided.
pub fn validate_anchor(anchor: Option<CollabAnchor>) -> Result<CollabAnchor, AppError> {
    let anchor = anchor.unwrap_or_default();

    if let Some(ref quote) = anchor.quote
        && quote.chars().count() > MAX_ANCHOR_QUOTE_CHARS
    {
        return Err(AppError::BadRequest(format!(
            "anchor.quote must be at most {MAX_ANCHOR_QUOTE_CHARS} characters"
        )));
    }

    if let Some(ref section_path) = anchor.section_path
        && section_path.chars().count() > MAX_SECTION_PATH_CHARS
    {
        return Err(AppError::BadRequest(format!(
            "anchor.section_path must be at most {MAX_SECTION_PATH_CHARS} characters"
        )));
    }

    if let Some(page_no) = anchor.page_no
        && page_no < 1
    {
        return Err(AppError::BadRequest("anchor.page_no must be >= 1".into()));
    }

    if let Some(start) = anchor.start_offset
        && start < 0
    {
        return Err(AppError::BadRequest(
            "anchor.start_offset must be >= 0".into(),
        ));
    }

    if let Some(end) = anchor.end_offset
        && end < 0
    {
        return Err(AppError::BadRequest(
            "anchor.end_offset must be >= 0".into(),
        ));
    }

    if let (Some(start), Some(end)) = (anchor.start_offset, anchor.end_offset)
        && start > end
    {
        return Err(AppError::BadRequest(
            "anchor.start_offset must be <= anchor.end_offset".into(),
        ));
    }

    Ok(anchor)
}

/// Validates and trims an optional presence cursor label.
pub fn sanitize_cursor_label(label: Option<String>) -> Result<Option<String>, AppError> {
    let Some(raw) = label else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_CURSOR_LABEL_CHARS {
        return Err(AppError::BadRequest(format!(
            "cursor_label must be at most {MAX_CURSOR_LABEL_CHARS} characters"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(AppError::BadRequest(
            "cursor_label must not contain control characters".into(),
        ));
    }
    Ok(Some(trimmed.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_target_uri_accepts_valid_fdb_uris() -> Result<(), AppError> {
        assert_eq!(
            validate_target_uri("fdb://kb/doc/42")?,
            "fdb://kb/doc/42".to_string()
        );
        assert_eq!(
            validate_target_uri("fdb://projects/task/123#section-2")?,
            "fdb://projects/task/123#section-2".to_string()
        );
        Ok(())
    }

    #[test]
    fn validate_target_uri_rejects_invalid_inputs() {
        assert!(validate_target_uri("").is_err());
        assert!(validate_target_uri("https://example.com/doc").is_err());
        assert!(validate_target_uri("fdb://").is_err());
        assert!(validate_target_uri("fdb:///").is_err());
        assert!(validate_target_uri("fdb://kb/doc 1").is_err());
        assert!(validate_target_uri(" fdb://kb/doc").is_err());
        assert!(validate_target_uri("fdb://kb/../secret").is_err());
        assert!(validate_target_uri("fdb://kb/doc\n1").is_err());

        let too_long = format!("fdb://kb/{}", "a".repeat(MAX_TARGET_URI_CHARS));
        assert!(validate_target_uri(&too_long).is_err());
    }

    #[test]
    fn validate_comment_body_enforces_non_empty_and_length() -> Result<(), AppError> {
        assert_eq!(validate_comment_body("  hello world  ")?, "hello world");
        assert!(validate_comment_body("").is_err());
        assert!(validate_comment_body("   \n\t ").is_err());

        let max_ok = "x".repeat(MAX_COMMENT_BODY_CHARS);
        assert_eq!(
            validate_comment_body(&max_ok)?.len(),
            MAX_COMMENT_BODY_CHARS
        );

        let too_long = "x".repeat(MAX_COMMENT_BODY_CHARS + 1);
        assert!(validate_comment_body(&too_long).is_err());
        Ok(())
    }

    #[test]
    fn extract_mentions_handles_ascii_cjk_emails_and_deduplication() {
        let body = "Hi @alice, please sync with @张三 and @bob_dev. \
                    Skip email alice@corp.io and support@example.org! \
                    Also notify @ALICE, @carol@corp.io, and (@李四).";
        let mentions = extract_mentions(body);
        assert_eq!(
            mentions,
            vec!["alice", "张三", "bob_dev", "carol@corp.io", "李四"]
        );
    }

    #[test]
    fn extract_mentions_skips_bare_at_and_caps_at_max() {
        assert!(extract_mentions("just @ and @@ and foo@bar.com").is_empty());

        let many: String = (1..=30)
            .map(|n| format!("@user{n}"))
            .collect::<Vec<_>>()
            .join(" ");
        let extracted = extract_mentions(&many);
        assert_eq!(extracted.len(), MAX_MENTIONS);
        assert_eq!(extracted[0], "user1");
        assert_eq!(extracted[MAX_MENTIONS - 1], "user20");
    }

    #[test]
    fn validate_anchor_checks_bounds() -> Result<(), AppError> {
        let default_anchor = validate_anchor(None)?;
        assert_eq!(default_anchor, CollabAnchor::default());

        let valid = validate_anchor(Some(CollabAnchor {
            quote: Some("important clause".to_string()),
            section_path: Some("Chapter 1 > Overview".to_string()),
            page_no: Some(1),
            start_offset: Some(10),
            end_offset: Some(25),
            bbox_json: None,
        }))?;
        assert_eq!(valid.page_no, Some(1));

        // Quote too long
        assert!(
            validate_anchor(Some(CollabAnchor {
                quote: Some("q".repeat(MAX_ANCHOR_QUOTE_CHARS + 1)),
                ..CollabAnchor::default()
            }))
            .is_err()
        );

        // page_no < 1
        assert!(
            validate_anchor(Some(CollabAnchor {
                page_no: Some(0),
                ..CollabAnchor::default()
            }))
            .is_err()
        );

        // start_offset > end_offset
        assert!(
            validate_anchor(Some(CollabAnchor {
                start_offset: Some(50),
                end_offset: Some(10),
                ..CollabAnchor::default()
            }))
            .is_err()
        );

        // Negative offsets
        assert!(
            validate_anchor(Some(CollabAnchor {
                start_offset: Some(-1),
                ..CollabAnchor::default()
            }))
            .is_err()
        );
        Ok(())
    }
}
