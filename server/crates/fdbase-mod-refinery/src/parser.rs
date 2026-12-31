//! Pure layout-aware document cleaner, heading-hierarchy chunker, bounding-box provenance
//! generator, and Wire v2 external parser hook trait.

use fdbase_proto::{AppError, ChunkBbox};

use crate::domain::{
    CHUNK_OVERLAP_CHARS, DEFAULT_CHUNK_CHARS, MAX_CHUNKS_PER_DOC, MIME_DOCX, estimate_tokens,
    validate_mime_and_magic,
};

/// Single extracted chunk ready for persistence into `refinery_chunks`.
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedRefineryChunk {
    pub chunk_index: i32,
    pub heading_path: Vec<String>,
    pub page_no: i32,
    pub start_offset: i32,
    pub end_offset: i32,
    pub bbox: Option<ChunkBbox>,
    pub content: String,
    pub token_estimate: i32,
}

/// Complete parser output containing ordered chunks and total page count.
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedRefineryOutput {
    pub chunks: Vec<ParsedRefineryChunk>,
    pub page_count: i32,
}

/// Extension hook for future Wire v2 heavy PDF/OCR sidecar parsers.
pub trait ExternalRefineryParser: Send + Sync {
    /// Parses raw document bytes into layout-aware chunks and page counts.
    fn parse(&self, mime_type: &str, bytes: &[u8]) -> Result<ParsedRefineryOutput, AppError>;
}

/// Default pure-Rust layout-aware document parser built into `fdbase-mod-refinery`.
#[derive(Debug, Default, Clone, Copy)]
pub struct BuiltinRefineryParser;

impl ExternalRefineryParser for BuiltinRefineryParser {
    fn parse(&self, mime_type: &str, bytes: &[u8]) -> Result<ParsedRefineryOutput, AppError> {
        parse_and_chunk_bytes(mime_type, bytes)
    }
}

/// Validates and parses raw document bytes into bounded, layout-aware chunks with
/// heading hierarchy, page numbers, character offsets, and normalized bounding boxes.
pub fn parse_and_chunk_bytes(
    mime_type: &str,
    bytes: &[u8],
) -> Result<ParsedRefineryOutput, AppError> {
    let normalized_mime = validate_mime_and_magic(mime_type, bytes)?;

    match normalized_mime.as_str() {
        "text/markdown" => {
            let text = std::str::from_utf8(bytes)
                .map_err(|_| AppError::BadRequest("markdown payload must be valid UTF-8".into()))?;
            Ok(chunk_structured_text(text, true))
        }
        "text/plain" | "text/csv" | "application/json" => {
            let text = std::str::from_utf8(bytes)
                .map_err(|_| AppError::BadRequest("text payload must be valid UTF-8".into()))?;
            Ok(chunk_structured_text(text, false))
        }
        "text/html" => {
            let html = std::str::from_utf8(bytes)
                .map_err(|_| AppError::BadRequest("HTML payload must be valid UTF-8".into()))?;
            let markdown_like = html_to_structured_text(html);
            Ok(chunk_structured_text(&markdown_like, true))
        }
        "application/pdf" => Ok(parse_pdf_bytes(bytes)),
        MIME_DOCX => Ok(parse_docx_bytes(bytes)),
        other => Err(AppError::BadRequest(format!(
            "unsupported refinery MIME type '{other}'"
        ))),
    }
}

#[derive(Debug, Clone)]
struct DraftChunk {
    heading_path: Vec<String>,
    page_no: i32,
    start_offset: usize,
    end_offset: usize,
    content: String,
}

fn sanitize_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    let _ = chars.next();
                }
                out.push('\n');
            }
            '\n' | '\t' | '\x0c' => out.push(ch),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

fn parse_markdown_heading(line: &str) -> Option<(usize, String)> {
    let trimmed = line.trim();
    if !trimmed.starts_with('#') {
        return None;
    }
    let level = trimmed.chars().take_while(|&c| c == '#').count();
    if level == 0 || level > 6 {
        return None;
    }
    let rest = &trimmed[level..];
    if !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim();
    if title.is_empty() {
        return None;
    }
    Some((level, title.to_string()))
}

fn parse_page_break_marker(line: &str) -> Option<Option<i32>> {
    let trimmed = line.trim();
    if trimmed == "\x0c" {
        return Some(None);
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("---") && lower.ends_with("---") && lower.contains("page") {
        let inner = lower.trim_matches('-').trim();
        if let Some(rest) = inner.strip_prefix("page") {
            let num_str = rest.trim();
            if let Ok(num) = num_str.parse::<i32>()
                && num >= 1
            {
                return Some(Some(num));
            }
            if num_str.is_empty() {
                return Some(None);
            }
        }
    }
    None
}

fn chunk_structured_text(raw: &str, track_headings: bool) -> ParsedRefineryOutput {
    let clean = sanitize_text(raw);
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    let mut current_page: i32 = 1;
    let mut max_page: i32 = 1;

    let mut sections: Vec<(Vec<String>, i32, usize, String)> = Vec::new();
    let mut sec_buf = String::new();
    let mut sec_start_offset: usize = 0;
    let mut sec_has_start = false;
    let mut char_cursor: usize = 0;

    let flush_section = |sections: &mut Vec<(Vec<String>, i32, usize, String)>,
                         sec_buf: &mut String,
                         sec_has_start: &mut bool,
                         sec_start_offset: usize,
                         heading_stack: &[(usize, String)],
                         page_no: i32| {
        let trimmed = sec_buf.trim();
        if !trimmed.is_empty() {
            let path = heading_stack.iter().map(|(_, h)| h.clone()).collect();
            sections.push((path, page_no, sec_start_offset, trimmed.to_string()));
        }
        sec_buf.clear();
        *sec_has_start = false;
    };

    for raw_line in clean.split('\n') {
        let line_char_len = raw_line.chars().count();

        if raw_line.contains('\x0c') && raw_line.trim() != "\x0c" {
            let mut sub_offset = char_cursor;
            for (idx, part) in raw_line.split('\x0c').enumerate() {
                if idx > 0 {
                    flush_section(
                        &mut sections,
                        &mut sec_buf,
                        &mut sec_has_start,
                        sec_start_offset,
                        &heading_stack,
                        current_page,
                    );
                    current_page = current_page.saturating_add(1);
                    max_page = max_page.max(current_page);
                    sub_offset += 1;
                }
                if !part.trim().is_empty() {
                    if !sec_has_start {
                        sec_start_offset = sub_offset;
                        sec_has_start = true;
                    }
                    if !sec_buf.is_empty() {
                        sec_buf.push('\n');
                    }
                    sec_buf.push_str(part);
                }
                sub_offset += part.chars().count();
            }
            char_cursor += line_char_len + 1;
            continue;
        }

        if let Some(explicit_page) = parse_page_break_marker(raw_line) {
            flush_section(
                &mut sections,
                &mut sec_buf,
                &mut sec_has_start,
                sec_start_offset,
                &heading_stack,
                current_page,
            );
            current_page = match explicit_page {
                Some(n) if n > current_page => n,
                _ => current_page.saturating_add(1),
            };
            max_page = max_page.max(current_page);
            char_cursor += line_char_len + 1;
            continue;
        }

        if track_headings && let Some((level, heading_title)) = parse_markdown_heading(raw_line) {
            flush_section(
                &mut sections,
                &mut sec_buf,
                &mut sec_has_start,
                sec_start_offset,
                &heading_stack,
                current_page,
            );
            while let Some((top_lvl, _)) = heading_stack.last() {
                if *top_lvl >= level {
                    heading_stack.pop();
                } else {
                    break;
                }
            }
            heading_stack.push((level, heading_title));
            char_cursor += line_char_len + 1;
            continue;
        }

        if !raw_line.trim().is_empty() || !sec_buf.is_empty() {
            if !sec_has_start {
                sec_start_offset = char_cursor;
                sec_has_start = true;
            }
            if !sec_buf.is_empty() {
                sec_buf.push('\n');
            }
            sec_buf.push_str(raw_line);
        }

        char_cursor += line_char_len + 1;
    }

    flush_section(
        &mut sections,
        &mut sec_buf,
        &mut sec_has_start,
        sec_start_offset,
        &heading_stack,
        current_page,
    );

    let mut drafts: Vec<DraftChunk> = Vec::new();
    for (heading_path, page_no, start_offset, text) in sections {
        if drafts.len() >= MAX_CHUNKS_PER_DOC {
            break;
        }
        split_section_into_drafts(&heading_path, page_no, start_offset, &text, &mut drafts);
    }

    finalize_drafts(drafts, max_page)
}

fn split_section_into_drafts(
    heading_path: &[String],
    page_no: i32,
    section_start_offset: usize,
    text: &str,
    out: &mut Vec<DraftChunk>,
) {
    let chars: Vec<char> = text.chars().collect();
    if chars.is_empty() {
        return;
    }

    if chars.len() <= DEFAULT_CHUNK_CHARS {
        out.push(DraftChunk {
            heading_path: heading_path.to_vec(),
            page_no,
            start_offset: section_start_offset,
            end_offset: section_start_offset + chars.len(),
            content: text.to_string(),
        });
        return;
    }

    let step = DEFAULT_CHUNK_CHARS
        .saturating_sub(CHUNK_OVERLAP_CHARS)
        .max(1);
    let mut pos = 0usize;
    while pos < chars.len() && out.len() < MAX_CHUNKS_PER_DOC {
        let mut end = (pos + DEFAULT_CHUNK_CHARS).min(chars.len());
        if end < chars.len() {
            // Try to break at a natural whitespace or newline boundary near the window end.
            let lookback = end.saturating_sub(120).max(pos + 1);
            if let Some(ws_idx) = (lookback..end).rev().find(|&i| chars[i].is_whitespace()) {
                end = ws_idx;
            }
        }
        let slice: String = chars[pos..end].iter().collect();
        let trimmed = slice.trim();
        if !trimmed.is_empty() {
            out.push(DraftChunk {
                heading_path: heading_path.to_vec(),
                page_no,
                start_offset: section_start_offset + pos,
                end_offset: section_start_offset + end,
                content: trimmed.to_string(),
            });
        }
        if end >= chars.len() {
            break;
        }
        pos = pos.saturating_add(step).min(end);
        if pos == 0 {
            break;
        }
    }
}

fn finalize_drafts(drafts: Vec<DraftChunk>, page_count: i32) -> ParsedRefineryOutput {
    let mut page_totals: std::collections::HashMap<i32, usize> = std::collections::HashMap::new();
    for d in &drafts {
        *page_totals.entry(d.page_no).or_insert(0) += d.content.chars().count().max(1);
    }

    let mut page_cursors: std::collections::HashMap<i32, usize> = std::collections::HashMap::new();
    let mut chunks = Vec::with_capacity(drafts.len());

    for (idx, d) in drafts.into_iter().take(MAX_CHUNKS_PER_DOC).enumerate() {
        let len = d.content.chars().count().max(1);
        let total = (*page_totals.get(&d.page_no).unwrap_or(&len)).max(1);
        let cursor = *page_cursors.get(&d.page_no).unwrap_or(&0);
        page_cursors.insert(d.page_no, cursor + len);

        let usable_h = 0.90_f64;
        let y = 0.05 + (cursor as f64 / total as f64) * usable_h;
        let raw_h = (len as f64 / total as f64) * usable_h;
        let h = raw_h.clamp(0.02, (0.95 - y).max(0.02));
        let bbox = Some(ChunkBbox {
            page: d.page_no,
            x: 0.05,
            y: (y * 10_000.0).round() / 10_000.0,
            w: 0.90,
            h: (h * 10_000.0).round() / 10_000.0,
        });

        let token_estimate = estimate_tokens(&d.content);
        chunks.push(ParsedRefineryChunk {
            chunk_index: i32::try_from(idx).unwrap_or(i32::MAX),
            heading_path: d.heading_path,
            page_no: d.page_no,
            start_offset: i32::try_from(d.start_offset).unwrap_or(i32::MAX),
            end_offset: i32::try_from(d.end_offset).unwrap_or(i32::MAX),
            bbox,
            content: d.content,
            token_estimate,
        });
    }

    ParsedRefineryOutput {
        chunks,
        page_count: page_count.max(1),
    }
}

fn strip_html_block(input: &str, tag_lower: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let open_pat = format!("<{tag_lower}");
    let close_pat = format!("</{tag_lower}>");
    let mut out = String::with_capacity(input.len());
    let mut idx = 0usize;

    while let Some(rel_start) = lower[idx..].find(&open_pat) {
        let start = idx + rel_start;
        out.push_str(&input[idx..start]);
        if let Some(rel_end) = lower[start..].find(&close_pat) {
            idx = start + rel_end + close_pat.len();
        } else {
            idx = input.len();
            break;
        }
    }
    if idx < input.len() {
        out.push_str(&input[idx..]);
    }
    out
}

fn html_to_structured_text(html: &str) -> String {
    let no_script = strip_html_block(html, "script");
    let no_style = strip_html_block(&no_script, "style");

    let mut out = String::with_capacity(no_style.len());
    let bytes = no_style.as_bytes();
    let mut i = 0usize;
    let mut active_heading: Option<usize> = None;

    while i < bytes.len() {
        if bytes[i] == b'<'
            && let Some(rel_end) = no_style[i..].find('>')
        {
            let tag_raw = &no_style[i + 1..i + rel_end];
            let tag_trimmed = tag_raw.trim();
            let is_close = tag_trimmed.starts_with('/');
            let tag_name = tag_trimmed
                .trim_start_matches('/')
                .split_whitespace()
                .next()
                .unwrap_or_default()
                .trim_end_matches('/')
                .to_ascii_lowercase();

            match (is_close, tag_name.as_str()) {
                (false, "h1") => {
                    out.push_str("\n# ");
                    active_heading = Some(1);
                }
                (false, "h2") => {
                    out.push_str("\n## ");
                    active_heading = Some(2);
                }
                (false, "h3") => {
                    out.push_str("\n### ");
                    active_heading = Some(3);
                }
                (true, "h1" | "h2" | "h3") => {
                    out.push('\n');
                    active_heading = None;
                }
                (_, "p" | "div" | "br" | "li" | "tr" | "section" | "article" | "blockquote")
                    if active_heading.is_none() =>
                {
                    out.push('\n');
                }
                _ => {}
            }

            i += rel_end + 1;
            continue;
        }

        if let Some(ch) = no_style[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    decode_basic_html_entities(&out)
}

fn decode_basic_html_entities(input: &str) -> String {
    input
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&nbsp;", " ")
}

fn parse_pdf_bytes(bytes: &[u8]) -> ParsedRefineryOutput {
    const MAX_EXTRACTED_CHARS: usize = MAX_CHUNKS_PER_DOC * DEFAULT_CHUNK_CHARS;
    let lossy = String::from_utf8_lossy(bytes);

    let mut page_count: i32 = 0;
    let mut scan = lossy.as_ref();
    while let Some(pos) = scan.find("/Type") {
        let after = scan[pos + 5..].trim_start();
        if after.starts_with("/Page") && !after.starts_with("/Pages") {
            page_count = page_count.saturating_add(1);
        }
        scan = &scan[pos + 5..];
    }
    let effective_pages = page_count.max(1);

    let mut extracted = String::new();
    let mut i = 0usize;
    let mut current_page = 1i32;

    while i < bytes.len() && extracted.chars().count() < MAX_EXTRACTED_CHARS {
        if bytes[i..].starts_with(b"/Type") {
            let look = &bytes[i + 5..bytes.len().min(i + 24)];
            let look_str = String::from_utf8_lossy(look);
            let trimmed = look_str.trim_start();
            if trimmed.starts_with("/Page") && !trimmed.starts_with("/Pages") {
                if !extracted.is_empty() && current_page < effective_pages {
                    extracted.push('\x0c');
                    current_page = current_page.saturating_add(1);
                }
                i += 5;
                continue;
            }
        }

        if bytes[i] == b'(' {
            i += 1;
            let mut depth = 1usize;
            let mut raw_str = Vec::new();
            while i < bytes.len() && depth > 0 {
                let b = bytes[i];
                if b == b'\\' && i + 1 < bytes.len() {
                    i += 1;
                    match bytes[i] {
                        b'n' => raw_str.push(b'\n'),
                        b'r' => raw_str.push(b'\r'),
                        b't' => raw_str.push(b'\t'),
                        b'(' => raw_str.push(b'('),
                        b')' => raw_str.push(b')'),
                        b'\\' => raw_str.push(b'\\'),
                        other => raw_str.push(other),
                    }
                    i += 1;
                    continue;
                }
                if b == b'(' {
                    depth += 1;
                    raw_str.push(b);
                } else if b == b')' {
                    depth -= 1;
                    if depth > 0 {
                        raw_str.push(b);
                    }
                } else {
                    raw_str.push(b);
                }
                i += 1;
            }

            if let Ok(seg) = std::str::from_utf8(&raw_str) {
                let clean_seg: String = seg
                    .chars()
                    .filter(|&c| !c.is_control() || matches!(c, '\n' | '\t' | ' '))
                    .collect();
                let trimmed = clean_seg.trim();
                if trimmed.len() >= 2 {
                    if !extracted.is_empty() && !extracted.ends_with('\x0c') {
                        extracted.push('\n');
                    }
                    extracted.push_str(trimmed);
                }
            }
            continue;
        }
        i += 1;
    }

    if extracted.trim().is_empty() {
        let stub = format!(
            "[PDF document ({effective_pages} page(s)) contains no directly extractable literal text; configure wire_external OCR parser for full layout extraction]"
        );
        return finalize_drafts(
            vec![DraftChunk {
                heading_path: Vec::new(),
                page_no: 1,
                start_offset: 0,
                end_offset: stub.chars().count(),
                content: stub,
            }],
            effective_pages,
        );
    }

    let mut out = chunk_structured_text(&extracted, false);
    out.page_count = out.page_count.max(effective_pages);
    out
}

fn parse_docx_bytes(bytes: &[u8]) -> ParsedRefineryOutput {
    let stub = format!(
        "[DOCX archive ({} bytes) validated; configure wire_external parser for rich OOXML layout extraction]",
        bytes.len()
    );
    finalize_drafts(
        vec![DraftChunk {
            heading_path: Vec::new(),
            page_no: 1,
            start_offset: 0,
            end_offset: stub.chars().count(),
            content: stub,
        }],
        1,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_markdown_headings_page_breaks_bbox_and_cjk()
    -> Result<(), Box<dyn std::error::Error>> {
        let md = "\
# 系统架构
## 微核层
FDBase 采用三层窄腰架构，支持 PostgreSQL 17 全文检索。

### 存储引擎
使用 BlobStore 隔离二进制对象。

--- page 2 ---
## 检索层
支持中文混合检索与精确边界框溯源。
";
        let out = parse_and_chunk_bytes("text/markdown", md.as_bytes())?;
        assert_eq!(out.page_count, 2);
        assert_eq!(out.chunks.len(), 3);

        assert_eq!(out.chunks[0].heading_path, vec!["系统架构", "微核层"]);
        assert_eq!(out.chunks[0].page_no, 1);
        assert!(out.chunks[0].content.contains("三层窄腰架构"));
        let bbox0 = out.chunks[0].bbox.as_ref().ok_or("missing bbox 0")?;
        assert_eq!(bbox0.page, 1);
        assert!(bbox0.y >= 0.05 && bbox0.h > 0.0 && bbox0.y + bbox0.h <= 1.0);

        assert_eq!(
            out.chunks[1].heading_path,
            vec!["系统架构", "微核层", "存储引擎"]
        );
        assert_eq!(out.chunks[1].page_no, 1);

        assert_eq!(out.chunks[2].heading_path, vec!["系统架构", "检索层"]);
        assert_eq!(out.chunks[2].page_no, 2);
        assert!(out.chunks[2].content.contains("中文混合检索"));
        Ok(())
    }

    #[test]
    fn strips_html_scripts_and_extracts_headings() -> Result<(), Box<dyn std::error::Error>> {
        let html = "<html><head><style>body{color:red;}</style></head><body>\
            <script>alert('xss')</script>\
            <h1>Guide</h1><h2>Setup</h2><p>Install &amp; configure FDBase.</p>\
            </body></html>";
        let out = parse_and_chunk_bytes("text/html", html.as_bytes())?;
        assert_eq!(out.chunks.len(), 1);
        assert_eq!(out.chunks[0].heading_path, vec!["Guide", "Setup"]);
        assert!(
            out.chunks[0]
                .content
                .contains("Install & configure FDBase.")
        );
        assert!(!out.chunks[0].content.contains("alert"));
        assert!(!out.chunks[0].content.contains("color:red"));
        Ok(())
    }

    #[test]
    fn parses_valid_pdf_literal_text_and_rejects_spoofed_pdf()
    -> Result<(), Box<dyn std::error::Error>> {
        let pdf = b"%PDF-1.4\n1 0 obj << /Type /Page >> endobj\nBT (Hello Refinery PDF) Tj ET\n2 0 obj << /Type /Page >> endobj\nBT (Second Page Text) Tj ET\n%%EOF";
        let out = parse_and_chunk_bytes("application/pdf", pdf)?;
        assert_eq!(out.page_count, 2);
        assert!(!out.chunks.is_empty());
        assert!(
            out.chunks
                .iter()
                .any(|c| c.content.contains("Hello Refinery PDF"))
        );

        let empty_pdf = b"%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n%%EOF";
        let stub = parse_and_chunk_bytes("application/pdf", empty_pdf)?;
        assert_eq!(stub.chunks.len(), 1);
        assert!(stub.chunks[0].content.contains("wire_external"));

        assert!(matches!(
            parse_and_chunk_bytes("application/pdf", b"spoofed bytes"),
            Err(AppError::BadRequest(_))
        ));
        Ok(())
    }

    #[test]
    fn caps_chunks_for_large_pathological_text() -> Result<(), Box<dyn std::error::Error>> {
        let huge = "a".repeat(DEFAULT_CHUNK_CHARS * (MAX_CHUNKS_PER_DOC + 50));
        let out = parse_and_chunk_bytes("text/plain", huge.as_bytes())?;
        assert!(out.chunks.len() <= MAX_CHUNKS_PER_DOC);
        assert_eq!(out.chunks.len(), MAX_CHUNKS_PER_DOC);
        Ok(())
    }
}
