//! Pure Knowledge Base domain validation, text excerpt/snippet helpers, and upload rules.

use std::collections::HashSet;

use fdbase_proto::dto::kb::DocumentCitation;
use fdbase_proto::{AppError, DocumentId, OrgId, SpaceId};
use uuid::Uuid;

/// Maximum binary upload payload size (25 MiB).
pub const MAX_UPLOAD_BYTES: usize = 25 * 1024 * 1024;
/// Maximum file size eligible for automatic UTF-8 text extraction into `content_md` (512 KiB).
pub const MAX_TEXT_EXTRACT_BYTES: usize = 512 * 1024;
/// Maximum characters for document summary excerpts and display citation excerpts.
pub const DISPLAY_EXCERPT_MAX_CHARS: usize = 240;
/// Maximum characters per document injected into LLM prompt context for `@` citations.
pub const PROMPT_CONTEXT_MAX_CHARS: usize = 2000;

pub(crate) const DEFAULT_SEARCH_LIMIT: i64 = 20;
pub(crate) const MAX_SEARCH_LIMIT: i64 = 100;
const SEARCH_SNIPPET_RADIUS_CHARS: usize = 90;

/// Resolved citation paired with a richer UTF-8-safe excerpt for LLM prompt injection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCitation {
    pub citation: DocumentCitation,
    pub prompt_content: String,
}

/// Validates and trims a folder name, rejecting empty or whitespace-only values.
pub(crate) fn validate_folder_name(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("folder name must not be empty".into()));
    }
    Ok(trimmed.to_string())
}

/// Default title assigned when creating a blank page with an empty or whitespace-only title.
pub const DEFAULT_UNTITLED_DOCUMENT_TITLE: &str = "Untitled";

/// Validates and trims a document title, rejecting empty or whitespace-only values.
pub(crate) fn validate_document_title(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "document title must not be empty".into(),
        ));
    }
    Ok(trimmed.to_string())
}

/// Normalizes a document title during instant page creation, defaulting blank or whitespace-only
/// titles to [`DEFAULT_UNTITLED_DOCUMENT_TITLE`].
#[must_use]
pub(crate) fn normalize_create_document_title(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        DEFAULT_UNTITLED_DOCUMENT_TITLE.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Validates that an uploaded payload does not exceed [`MAX_UPLOAD_BYTES`].
pub(crate) fn validate_upload_size(len: usize) -> Result<(), AppError> {
    if len > MAX_UPLOAD_BYTES {
        return Err(AppError::BadRequest(format!(
            "file size {len} bytes exceeds maximum allowed size of {MAX_UPLOAD_BYTES} bytes"
        )));
    }
    Ok(())
}

/// Builds the canonical `BlobStore` object key `kb/{org_id}/{space_id}/{doc_id}`.
#[must_use]
pub(crate) fn build_blob_key(org_id: OrgId, space_id: SpaceId, doc_id: DocumentId) -> String {
    format!("kb/{org_id}/{space_id}/{doc_id}")
}

/// Extracts UTF-8 text from an uploaded file when its size is within [`MAX_TEXT_EXTRACT_BYTES`]
/// and its MIME type is text-like; returns an empty string otherwise.
#[must_use]
pub(crate) fn extract_indexable_text(mime_type: &str, bytes: &[u8]) -> String {
    if bytes.len() <= MAX_TEXT_EXTRACT_BYTES && is_extractable_text_mime(mime_type) {
        std::str::from_utf8(bytes)
            .map(str::to_string)
            .unwrap_or_default()
    } else {
        String::new()
    }
}

/// Trims a search query, returning `None` when empty.
#[must_use]
pub(crate) fn normalize_search_query(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Clamps a requested search limit into `[1, MAX_SEARCH_LIMIT]`, defaulting non-positive values.
#[must_use]
pub(crate) fn normalize_search_limit(limit: i64) -> i64 {
    if limit <= 0 {
        DEFAULT_SEARCH_LIMIT
    } else {
        limit.min(MAX_SEARCH_LIMIT)
    }
}

/// Escapes SQL `ILIKE` pattern metacharacters (`\`, `%`, `_`) using `\` as the escape character
/// so literal queries such as `100%` or `user_id` do not act as wildcards.
#[must_use]
pub(crate) fn escape_ilike_pattern(raw: &str) -> String {
    let mut escaped = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    escaped
}

/// Ensures a downloaded markdown document filename ends with `.md`.
#[must_use]
pub(crate) fn markdown_download_filename(title: &str) -> String {
    if title.to_ascii_lowercase().ends_with(".md") {
        title.to_string()
    } else {
        format!("{title}.md")
    }
}

/// Deduplicates document IDs while preserving their original order.
#[must_use]
pub(crate) fn deduplicate_doc_ids(doc_ids: &[DocumentId]) -> Vec<Uuid> {
    let mut seen = HashSet::with_capacity(doc_ids.len());
    let mut ordered = Vec::with_capacity(doc_ids.len());
    for doc_id in doc_ids {
        let uuid = doc_id.as_uuid();
        if seen.insert(uuid) {
            ordered.push(uuid);
        }
    }
    ordered
}

/// Sanitizes an uploaded filename by stripping directory components and control characters.
pub fn sanitize_filename(raw: &str) -> Result<String, AppError> {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(raw)
        .replace('\0', "");
    let trimmed = base.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(AppError::BadRequest("invalid or empty filename".into()));
    }
    Ok(truncate_chars(trimmed, 255))
}

/// Normalizes a MIME type header value (stripping surrounding whitespace and defaulting empty values).
#[must_use]
pub fn normalize_mime_type(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "application/octet-stream".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Returns `true` when `mime_type` represents a UTF-8 text-like document suitable for automatic
/// full-text indexing in `content_md`.
#[must_use]
pub fn is_extractable_text_mime(mime_type: &str) -> bool {
    let essence = mime_type
        .split(';')
        .next()
        .unwrap_or(mime_type)
        .trim()
        .to_ascii_lowercase();
    essence.starts_with("text/")
        || matches!(
            essence.as_str(),
            "application/json"
                | "application/ld+json"
                | "application/xml"
                | "application/yaml"
                | "application/x-yaml"
                | "application/toml"
                | "application/javascript"
                | "application/typescript"
                | "application/csv"
        )
}

/// Collapses whitespace and truncates cleanly at a UTF-8 char boundary.
#[must_use]
pub fn make_excerpt(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&collapsed, max_chars)
}

/// Truncates `text` to at most `max_chars` Unicode scalar values, appending `…` if truncated.
#[must_use]
pub fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

/// Builds a crisp UTF-8-safe search snippet centered around the first match of `query`.
#[must_use]
pub fn build_search_snippet(title: &str, content_md: &str, query: &str) -> String {
    let collapsed = content_md.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return truncate_chars(title.trim(), DISPLAY_EXCERPT_MAX_CHARS);
    }

    let lower_content = collapsed.to_lowercase();
    let lower_query = query.trim().to_lowercase();

    if !lower_query.is_empty()
        && let Some(match_byte_idx) = lower_content.find(&lower_query)
    {
        let match_char_idx = lower_content[..match_byte_idx].chars().count();
        let query_char_len = lower_query.chars().count();
        let chars: Vec<char> = collapsed.chars().collect();
        let total = chars.len();

        let start = match_char_idx.saturating_sub(SEARCH_SNIPPET_RADIUS_CHARS);
        let end = (match_char_idx + query_char_len + SEARCH_SNIPPET_RADIUS_CHARS).min(total);

        let window: String = chars[start..end].iter().collect();
        let prefix = if start > 0 { "…" } else { "" };
        let suffix = if end < total { "…" } else { "" };
        return format!("{prefix}{window}{suffix}");
    }

    truncate_chars(&collapsed, DISPLAY_EXCERPT_MAX_CHARS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_folder_and_document_names() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(validate_folder_name("  RFCs  ")?, "RFCs");
        assert!(matches!(
            validate_folder_name("   "),
            Err(AppError::BadRequest(_))
        ));

        assert_eq!(validate_document_title("  架构说明  ")?, "架构说明");
        assert!(matches!(
            validate_document_title("\t\n"),
            Err(AppError::BadRequest(_))
        ));

        assert_eq!(normalize_create_document_title("  方案规格  "), "方案规格");
        assert_eq!(
            normalize_create_document_title(""),
            DEFAULT_UNTITLED_DOCUMENT_TITLE
        );
        assert_eq!(
            normalize_create_document_title("   \t\n "),
            DEFAULT_UNTITLED_DOCUMENT_TITLE
        );
        Ok(())
    }

    #[test]
    fn validates_upload_size_and_blob_key() {
        assert!(validate_upload_size(0).is_ok());
        assert!(validate_upload_size(MAX_UPLOAD_BYTES).is_ok());
        assert!(matches!(
            validate_upload_size(MAX_UPLOAD_BYTES + 1),
            Err(AppError::BadRequest(_))
        ));

        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let doc_id = DocumentId::new();
        assert_eq!(
            build_blob_key(org_id, space_id, doc_id),
            format!("kb/{org_id}/{space_id}/{doc_id}")
        );
    }

    #[test]
    fn normalizes_mime_and_extracts_text_within_bounds() {
        assert_eq!(normalize_mime_type("   "), "application/octet-stream");
        assert_eq!(normalize_mime_type(" text/plain "), "text/plain");

        assert_eq!(
            extract_indexable_text("text/markdown; charset=utf-8", b"# Hello"),
            "# Hello"
        );
        assert!(extract_indexable_text("image/png", b"png-bytes").is_empty());
        assert!(extract_indexable_text("text/plain", &[0xFF, 0xFE]).is_empty());
        assert!(
            extract_indexable_text("text/plain", &vec![b'a'; MAX_TEXT_EXTRACT_BYTES + 1])
                .is_empty()
        );
    }

    #[test]
    fn normalizes_search_query_limit_and_markdown_filename() {
        assert_eq!(normalize_search_query("  "), None);
        assert_eq!(normalize_search_query("  pg17  "), Some("pg17"));

        assert_eq!(normalize_search_limit(0), DEFAULT_SEARCH_LIMIT);
        assert_eq!(normalize_search_limit(-5), DEFAULT_SEARCH_LIMIT);
        assert_eq!(normalize_search_limit(15), 15);
        assert_eq!(normalize_search_limit(500), MAX_SEARCH_LIMIT);

        assert_eq!(markdown_download_filename("Guide"), "Guide.md");
        assert_eq!(markdown_download_filename("Guide.MD"), "Guide.MD");
    }

    #[test]
    fn deduplicates_doc_ids_preserving_first_seen_order() {
        let a = DocumentId::new();
        let b = DocumentId::new();
        let c = DocumentId::new();
        let deduped = deduplicate_doc_ids(&[a, b, a, c, b]);
        assert_eq!(deduped, vec![a.as_uuid(), b.as_uuid(), c.as_uuid()]);
    }

    #[test]
    fn search_snippet_falls_back_to_title_when_content_empty() {
        assert_eq!(
            build_search_snippet("  Empty Doc  ", "   ", "foo"),
            "Empty Doc"
        );
    }

    #[test]
    fn escape_ilike_pattern_escapes_backslash_percent_and_underscore() {
        assert_eq!(escape_ilike_pattern("100%"), r"100\%");
        assert_eq!(escape_ilike_pattern("user_id"), r"user\_id");
        assert_eq!(escape_ilike_pattern(r"a\b%c_d"), r"a\\b\%c\_d");
        assert_eq!(escape_ilike_pattern("中文标题"), "中文标题");
    }
}
