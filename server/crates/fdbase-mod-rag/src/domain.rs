//! Domain validation, prompt-injection text sanitization, heading-aware chunking,
//! and UTF-8/CJK-safe snippet generation for the RAG module.

use fdbase_proto::AppError;
use fdbase_proto::dto::rag::RagChunkInput;
use sha2::{Digest, Sha256};

/// Maximum allowed content size per RAG index request (4 MiB).
pub const MAX_RAG_CONTENT_BYTES: usize = 4 * 1024 * 1024;
/// Maximum allowed chunks per indexed RAG document.
pub const MAX_RAG_CHUNKS_PER_DOC: usize = 300;
/// Target character length per auto-split chunk.
pub const DEFAULT_CHUNK_CHARS: usize = 800;
/// Character overlap between consecutive auto-split chunks.
pub const CHUNK_OVERLAP_CHARS: usize = 100;
/// Default number of hits returned by RAG search.
pub const DEFAULT_SEARCH_LIMIT: usize = 10;
/// Maximum number of hits returned by RAG search.
pub const MAX_SEARCH_LIMIT: usize = 50;
/// Default maximum character length of a returned search snippet.
pub const DEFAULT_SNIPPET_CHARS: usize = 240;

const MAX_URI_CHARS: usize = 512;
const MAX_TITLE_CHARS: usize = 512;
const MAX_ERROR_CHARS: usize = 500;

/// Strips NUL bytes, unsafe C0 control characters (preserving `\n`, `\r`, `\t`),
/// and Unicode bidirectional spoofing controls (`U+202A..=U+202E`, `U+2066..=U+2069`).
#[must_use]
pub fn sanitize_rag_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        if is_forbidden_control_or_bidi(ch) {
            continue;
        }
        out.push(ch);
    }
    out
}

/// Computes lowercase hex-encoded SHA-256 digest of `bytes`.
#[must_use]
pub fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Validates and normalizes a `source_uri` for RAG indexing.
pub fn validate_source_uri(uri: &str) -> Result<String, AppError> {
    let clean = sanitize_rag_text(uri).trim().to_string();
    if clean.is_empty() {
        return Err(AppError::BadRequest("source_uri must not be empty".into()));
    }
    if clean.chars().count() > MAX_URI_CHARS {
        return Err(AppError::BadRequest(format!(
            "source_uri exceeds maximum length of {MAX_URI_CHARS} characters"
        )));
    }
    Ok(clean)
}

/// Validates and normalizes a document title for RAG indexing.
pub fn validate_title(title: &str) -> Result<String, AppError> {
    let clean = sanitize_rag_text(title).trim().to_string();
    if clean.is_empty() {
        return Err(AppError::BadRequest("title must not be empty".into()));
    }
    if clean.chars().count() > MAX_TITLE_CHARS {
        return Err(AppError::BadRequest(format!(
            "title exceeds maximum length of {MAX_TITLE_CHARS} characters"
        )));
    }
    Ok(clean)
}

/// Sanitizes and bounds an error message before storing it in `rag_documents.error_message`.
#[must_use]
pub fn sanitize_error_message(msg: &str) -> String {
    let clean = sanitize_rag_text(msg);
    let trimmed = clean.trim();
    if trimmed.chars().count() <= MAX_ERROR_CHARS {
        return trimmed.to_string();
    }
    let truncated: String = trimmed.chars().take(MAX_ERROR_CHARS).collect();
    format!("{truncated}...")
}

/// Clamps search result limit to `1..=MAX_SEARCH_LIMIT`, defaulting to `DEFAULT_SEARCH_LIMIT`.
#[must_use]
pub fn normalize_search_limit(limit: Option<usize>) -> usize {
    limit
        .unwrap_or(DEFAULT_SEARCH_LIMIT)
        .clamp(1, MAX_SEARCH_LIMIT)
}

/// Splits raw plain text or Markdown into heading-aware chunks (~800 chars, ~100 char overlap),
/// sanitized against NUL and Unicode bidi control spoofing.
#[must_use]
pub fn chunk_plain_text(text: &str) -> Vec<RagChunkInput> {
    let clean = sanitize_rag_text(text);
    if clean.trim().is_empty() {
        return Vec::new();
    }

    let mut sections: Vec<(Vec<String>, i32, String)> = Vec::new();
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    let mut current_page: i32 = 1;
    let mut current_buf = String::new();

    for raw_line in clean.lines() {
        let trimmed = raw_line.trim();
        if let Some(next_page) = parse_page_marker(trimmed, current_page) {
            flush_section(
                &mut sections,
                &heading_stack,
                current_page,
                &mut current_buf,
            );
            current_page = next_page;
            continue;
        }
        if let Some((level, heading_text)) = parse_markdown_heading(trimmed) {
            flush_section(
                &mut sections,
                &heading_stack,
                current_page,
                &mut current_buf,
            );
            while heading_stack.last().is_some_and(|(lvl, _)| *lvl >= level) {
                heading_stack.pop();
            }
            heading_stack.push((level, heading_text));
            continue;
        }
        if !current_buf.is_empty() {
            current_buf.push('\n');
        }
        current_buf.push_str(raw_line);
    }
    flush_section(
        &mut sections,
        &heading_stack,
        current_page,
        &mut current_buf,
    );

    let mut chunks = Vec::new();
    let mut next_index: i32 = 0;

    for (heading_path, page_no, body) in sections {
        let trimmed_body = body.trim();
        if trimmed_body.is_empty() {
            continue;
        }
        for piece in split_with_overlap(trimmed_body, DEFAULT_CHUNK_CHARS, CHUNK_OVERLAP_CHARS) {
            if chunks.len() >= MAX_RAG_CHUNKS_PER_DOC {
                return chunks;
            }
            chunks.push(RagChunkInput {
                chunk_index: next_index,
                heading_path: heading_path.clone(),
                page_no: Some(page_no),
                content: piece,
                embedding: None,
            });
            next_index += 1;
        }
    }

    chunks
}

/// Builds a UTF-8 and CJK-safe snippet centered around the first matching query term,
/// stripping control/bidi characters.
#[must_use]
pub fn build_rag_snippet(content: &str, query: &str, max_chars: usize) -> String {
    let clean = sanitize_rag_text(content);
    let compact: String = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = compact.chars().collect();
    let budget = max_chars.max(16);

    if chars.len() <= budget {
        return compact;
    }

    let match_char_idx = find_first_match_char_index(&compact, query).unwrap_or(0);
    let half = budget / 2;
    let start = match_char_idx.saturating_sub(half);
    let end = (start + budget).min(chars.len());
    let adjusted_start = end.saturating_sub(budget);

    let mut snippet = String::with_capacity(budget + 8);
    if adjusted_start > 0 {
        snippet.push_str("...");
    }
    for &ch in &chars[adjusted_start..end] {
        snippet.push(ch);
    }
    if end < chars.len() {
        snippet.push_str("...");
    }
    snippet
}

fn is_forbidden_control_or_bidi(ch: char) -> bool {
    if ch == '\0' {
        return true;
    }
    if matches!(ch, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}') {
        return true;
    }
    ch.is_control() && !matches!(ch, '\n' | '\r' | '\t')
}

fn parse_markdown_heading(trimmed: &str) -> Option<(usize, String)> {
    let hashes = trimmed.chars().take_while(|&c| c == '#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = trimmed.get(hashes..)?;
    if !rest.starts_with(' ') {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim();
    if title.is_empty() {
        return None;
    }
    Some((hashes, title.to_string()))
}

fn parse_page_marker(trimmed: &str, current_page: i32) -> Option<i32> {
    if trimmed == "\u{000C}" {
        return Some(current_page.saturating_add(1));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("--- page ") && lower.ends_with(" ---") {
        let num_str = lower
            .trim_start_matches("--- page ")
            .trim_end_matches(" ---")
            .trim();
        if let Ok(parsed) = num_str.parse::<i32>()
            && parsed >= 1
        {
            return Some(parsed);
        }
    }
    None
}

fn flush_section(
    sections: &mut Vec<(Vec<String>, i32, String)>,
    heading_stack: &[(usize, String)],
    page_no: i32,
    buf: &mut String,
) {
    if !buf.trim().is_empty() {
        let path: Vec<String> = heading_stack.iter().map(|(_, h)| h.clone()).collect();
        sections.push((path, page_no, std::mem::take(buf)));
    } else {
        buf.clear();
    }
}

fn split_with_overlap(text: &str, max_chars: usize, overlap_chars: usize) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars {
        return vec![text.to_string()];
    }

    let step_overlap = overlap_chars.min(max_chars / 2);
    let mut out = Vec::new();
    let mut start = 0usize;

    while start < chars.len() {
        let hard_end = (start + max_chars).min(chars.len());
        let mut end = hard_end;

        if hard_end < chars.len() {
            let search_floor = start + (max_chars / 2);
            if let Some(break_pos) = find_preferred_break(&chars, search_floor, hard_end) {
                end = break_pos;
            }
        }

        let piece: String = chars[start..end].iter().collect();
        let trimmed = piece.trim();
        if !trimmed.is_empty() {
            out.push(trimmed.to_string());
        }

        if end >= chars.len() {
            break;
        }
        let next_start = end.saturating_sub(step_overlap);
        start = if next_start <= start { end } else { next_start };
    }

    out
}

fn find_preferred_break(chars: &[char], floor: usize, ceiling: usize) -> Option<usize> {
    for idx in (floor..ceiling).rev() {
        if chars[idx] == '\n' {
            return Some(idx + 1);
        }
    }
    for idx in (floor..ceiling).rev() {
        if matches!(chars[idx], '.' | '!' | '?' | '。' | '！' | '？' | ';') {
            return Some(idx + 1);
        }
    }
    for idx in (floor..ceiling).rev() {
        if chars[idx].is_whitespace() {
            return Some(idx + 1);
        }
    }
    None
}

fn find_first_match_char_index(haystack: &str, query: &str) -> Option<usize> {
    let clean_query = sanitize_rag_text(query);
    let trimmed = clean_query.trim();
    if trimmed.is_empty() {
        return None;
    }

    let lower_haystack = haystack.to_lowercase();
    let lower_full = trimmed.to_lowercase();
    if let Some(byte_idx) = lower_haystack.find(&lower_full) {
        return Some(lower_haystack[..byte_idx].chars().count());
    }

    for token in trimmed.split_whitespace() {
        let lower_tok = token.to_lowercase();
        if let Some(byte_idx) = lower_haystack.find(&lower_tok) {
            return Some(lower_haystack[..byte_idx].chars().count());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_strips_nul_and_bidi_spoofing_controls() {
        let hostile = "Normal \u{202E}gnifoops\u{202C} text \u{2066}isolate\u{2069}\0\x07\nline2";
        let sanitized = sanitize_rag_text(hostile);
        assert!(!sanitized.contains('\0'));
        assert!(!sanitized.contains('\u{202E}'));
        assert!(!sanitized.contains('\u{202C}'));
        assert!(!sanitized.contains('\u{2066}'));
        assert!(!sanitized.contains('\u{2069}'));
        assert!(!sanitized.contains('\x07'));
        assert!(sanitized.contains("Normal gnifoops text isolate\nline2"));
    }

    #[test]
    fn chunk_plain_text_tracks_headings_pages_and_overlap() {
        let long_para = "FDBase RAG engine supports hybrid retrieval. ".repeat(30);
        let md = format!(
            "# Architecture\n## Retrieval\n{long_para}\n--- page 2 ---\n## 中文指南\n支持多语言语义与全文融合检索。"
        );
        let chunks = chunk_plain_text(&md);
        assert!(chunks.len() >= 3);
        assert_eq!(chunks[0].heading_path, vec!["Architecture", "Retrieval"]);
        assert_eq!(chunks[0].page_no, Some(1));

        let last = chunks.last().map(|c| (c.heading_path.clone(), c.page_no));
        assert_eq!(
            last,
            Some((
                vec!["Architecture".to_string(), "中文指南".to_string()],
                Some(2)
            ))
        );
    }

    #[test]
    fn build_rag_snippet_is_cjk_safe_and_centers_on_query() {
        let prefix = "前置背景说明内容。".repeat(30);
        let suffix = "后续补充说明内容。".repeat(30);
        let text = format!("{prefix}核心关键词向量检索命中点{suffix}");
        let snippet = build_rag_snippet(&text, "向量检索", 60);
        assert!(snippet.contains("向量检索"));
        assert!(snippet.starts_with("..."));
        assert!(snippet.ends_with("..."));
    }
}
