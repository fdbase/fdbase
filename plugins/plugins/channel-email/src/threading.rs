//! RFC 5322 header parser, MIME multipart boundary parser, and deterministic thread-root resolver.

use std::collections::{HashMap, HashSet};

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

/// Maximum MIME multipart nesting depth to prevent pathological recursion.
pub const MAX_MIME_DEPTH: usize = 8;

/// Errors returned while parsing RFC 5322 / MIME messages.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum ThreadingError {
    #[error("empty email payload")]
    EmptyMessage,
    #[error("malformed header section: {0}")]
    MalformedHeader(String),
    #[error("MIME multipart nesting exceeded maximum depth ({MAX_MIME_DEPTH})")]
    MimeDepthExceeded,
}

/// Content transfer encoding recognized on MIME entities.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferEncoding {
    #[default]
    Raw,
    Base64,
    QuotedPrintable,
}

impl TransferEncoding {
    #[must_use]
    pub fn parse(header_val: Option<&str>) -> Self {
        let Some(raw) = header_val else {
            return Self::Raw;
        };
        match raw.trim().to_ascii_lowercase().as_str() {
            "base64" => Self::Base64,
            "quoted-printable" => Self::QuotedPrintable,
            _ => Self::Raw,
        }
    }
}

/// Un-decoded attachment part extracted from a MIME message.
///
/// The raw payload slice is kept only transiently during parsing so `archive.rs`
/// can stream-decode and compute its SHA-256 CAS digest without storing Base64 bloat.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawAttachmentPart {
    pub filename: String,
    pub content_type: String,
    pub transfer_encoding: TransferEncoding,
    pub raw_payload: Vec<u8>,
}

/// Parsed RFC 5322 headers and MIME body components.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedEmail {
    pub message_id: Option<String>,
    pub in_reply_to: Vec<String>,
    pub references: Vec<String>,
    pub from: String,
    pub to: Vec<String>,
    pub cc: Vec<String>,
    pub subject: String,
    pub date: Option<String>,
    pub content_type: String,
    pub headers: HashMap<String, Vec<String>>,
    pub text_body: String,
    pub html_body: Option<String>,
    pub raw_attachments: Vec<RawAttachmentPart>,
}

/// Outcome of deterministic conversation thread resolution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadResolution {
    pub thread_id: String,
    pub root_message_id: String,
    pub parent_message_id: Option<String>,
    /// Previously assigned thread IDs merged into `thread_id` (e.g., on out-of-order arrivals).
    pub merged_thread_ids: Vec<String>,
}

/// Parses a raw RFC 5322 email (including optional MIME multipart bodies and attachments).
pub fn parse_rfc5322(raw: &[u8]) -> Result<ParsedEmail, ThreadingError> {
    if raw.is_empty() || raw.iter().all(u8::is_ascii_whitespace) {
        return Err(ThreadingError::EmptyMessage);
    }

    let (header_bytes, body_bytes) = split_header_and_body(raw);
    let headers = parse_headers(header_bytes)?;

    let message_id = first_header(&headers, "message-id")
        .and_then(|v| extract_message_ids(v).into_iter().next());
    let in_reply_to = all_headers_joined(&headers, "in-reply-to")
        .map(|v| extract_message_ids(&v))
        .unwrap_or_default();
    let references = all_headers_joined(&headers, "references")
        .map(|v| extract_message_ids(&v))
        .unwrap_or_default();

    let from = first_header(&headers, "from")
        .map(|s| decode_rfc2047_words(s.trim()))
        .unwrap_or_default();
    let to = all_headers_joined(&headers, "to")
        .map(|v| parse_address_list(&v))
        .unwrap_or_default();
    let cc = all_headers_joined(&headers, "cc")
        .map(|v| parse_address_list(&v))
        .unwrap_or_default();
    let subject = first_header(&headers, "subject")
        .map(|s| decode_rfc2047_words(s.trim()))
        .unwrap_or_default();
    let date = first_header(&headers, "date").map(|s| s.trim().to_string());

    let raw_ct = first_header(&headers, "content-type").unwrap_or("text/plain; charset=utf-8");
    let parsed_ct = parse_header_params(raw_ct);
    let content_type = parsed_ct.main_value.clone();
    let transfer_encoding =
        TransferEncoding::parse(first_header(&headers, "content-transfer-encoding"));

    let mut text_parts = Vec::new();
    let mut html_parts = Vec::new();
    let mut raw_attachments = Vec::new();

    parse_mime_entity(
        &headers,
        &parsed_ct,
        transfer_encoding,
        body_bytes,
        0,
        &mut text_parts,
        &mut html_parts,
        &mut raw_attachments,
    )?;

    let html_body = if html_parts.is_empty() {
        None
    } else {
        Some(html_parts.join("\n"))
    };

    let text_body = if !text_parts.is_empty() {
        text_parts.join("\n")
    } else if let Some(ref html) = html_body {
        strip_html_tags(html)
    } else {
        String::new()
    };

    Ok(ParsedEmail {
        message_id,
        in_reply_to,
        references,
        from,
        to,
        cc,
        subject,
        date,
        content_type,
        headers,
        text_body,
        html_body,
        raw_attachments,
    })
}

/// Normalizes a single RFC 5322 Message-ID into a canonical lowercase token without angle brackets.
#[must_use]
pub fn normalize_message_id(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim()
        .trim_start_matches('<')
        .trim_end_matches('>')
        .trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.to_ascii_lowercase())
}

/// Extracts all normalized Message-IDs from a `Message-ID`, `In-Reply-To`, or `References` header.
#[must_use]
pub fn extract_message_ids(header_value: &str) -> Vec<String> {
    let mut ids = Vec::new();
    let mut seen = HashSet::new();
    let bytes = header_value.as_bytes();
    let mut i = 0usize;
    let mut found_bracketed = false;

    while i < bytes.len() {
        if bytes[i] == b'<'
            && let Some(rel_end) = header_value[i + 1..].find('>')
        {
            found_bracketed = true;
            let inner = &header_value[i + 1..i + 1 + rel_end];
            if let Some(norm) = normalize_message_id(inner)
                && seen.insert(norm.clone())
            {
                ids.push(norm);
            }
            i = i + 1 + rel_end + 1;
            continue;
        }
        i += 1;
    }

    if !found_bracketed {
        for token in header_value.split_whitespace() {
            let cleaned = token.trim_matches(|c: char| matches!(c, '<' | '>' | ',' | ';'));
            if cleaned.contains('@')
                && let Some(norm) = normalize_message_id(cleaned)
                && seen.insert(norm.clone())
            {
                ids.push(norm);
            }
        }
    }

    ids
}

/// Strips common reply/forward prefixes (`Re:`, `Fwd:`, `Fw:`, `回复:`, `转发:`) for subject matching.
#[must_use]
pub fn normalize_subject(subject: &str) -> String {
    let mut current = subject.trim();
    loop {
        let lower = current.to_ascii_lowercase();
        let next = if lower.starts_with("re:") {
            Some(current[3..].trim_start())
        } else if lower.starts_with("fwd:") {
            Some(current[4..].trim_start())
        } else if lower.starts_with("fw:") {
            Some(current[3..].trim_start())
        } else if let Some(rest) = current.strip_prefix("回复:") {
            Some(rest.trim_start())
        } else if let Some(rest) = current.strip_prefix("回复：") {
            Some(rest.trim_start())
        } else if let Some(rest) = current.strip_prefix("转发:") {
            Some(rest.trim_start())
        } else {
            current.strip_prefix("转发：").map(str::trim_start)
        };

        match next {
            Some(stripped) => current = stripped,
            None => break,
        }
    }
    current
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

/// Computes a deterministic thread ID from a canonical thread-root key.
#[must_use]
pub fn compute_thread_id(root_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"fdbase-email-thread-v1:");
    hasher.update(root_key.as_bytes());
    let digest = hasher.finalize();
    let hex_digest = hex::encode(digest);
    format!("thread-{}", &hex_digest[..16])
}

/// Stateful deterministic thread-root resolver that merges replies across `References`
/// and multi-hop `In-Reply-To` chains (including out-of-order deliveries).
#[derive(Debug, Default, Clone)]
pub struct ThreadIndex {
    /// Maps each known normalized `Message-ID` -> its canonical root `Message-ID`.
    msg_to_root: HashMap<String, String>,
}

impl ThreadIndex {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Resolves and links a parsed email into its deterministic conversation thread.
    pub fn resolve_and_link(&mut self, email: &ParsedEmail) -> ThreadResolution {
        let self_id = email
            .message_id
            .clone()
            .unwrap_or_else(|| fallback_message_key(email));

        // RFC 5322 §3.6.4: References is ordered oldest (root) -> newest (direct parent).
        // In-Reply-To identifies the direct parent(s).
        let parent_message_id = email
            .in_reply_to
            .first()
            .cloned()
            .or_else(|| email.references.last().cloned());

        let mut chain_ids: Vec<String> = Vec::new();
        for id in &email.references {
            if !chain_ids.contains(id) {
                chain_ids.push(id.clone());
            }
        }
        for id in &email.in_reply_to {
            if !chain_ids.contains(id) {
                chain_ids.push(id.clone());
            }
        }
        if !chain_ids.contains(&self_id) {
            chain_ids.push(self_id.clone());
        }

        // Determine canonical root:
        // Prefer the oldest ancestor referenced by this email that already maps to an earlier root,
        // or the earliest ID in `chain_ids` (which starts with References[0], then In-Reply-To[0], then self).
        let mut candidate_roots: Vec<String> = Vec::new();
        for id in &chain_ids {
            let resolved = self.find_root(id);
            if !candidate_roots.contains(&resolved) {
                candidate_roots.push(resolved);
            }
        }

        let canonical_root = select_canonical_root(&chain_ids, &candidate_roots, &self.msg_to_root);
        let canonical_thread_id = compute_thread_id(&canonical_root);

        let mut merged_thread_ids = Vec::new();
        for old_root in &candidate_roots {
            if old_root != &canonical_root {
                let old_tid = compute_thread_id(old_root);
                if old_tid != canonical_thread_id && !merged_thread_ids.contains(&old_tid) {
                    merged_thread_ids.push(old_tid);
                }
                // Repoint all messages currently pointing at `old_root` to `canonical_root`.
                for root_slot in self.msg_to_root.values_mut() {
                    if root_slot == old_root {
                        *root_slot = canonical_root.clone();
                    }
                }
                self.msg_to_root
                    .insert(old_root.clone(), canonical_root.clone());
            }
        }

        for id in chain_ids {
            self.msg_to_root.insert(id, canonical_root.clone());
        }

        ThreadResolution {
            thread_id: canonical_thread_id,
            root_message_id: canonical_root,
            parent_message_id,
            merged_thread_ids,
        }
    }

    /// Re-hydrates an existing archived link when reloading an archive index from disk.
    pub fn register_existing_link(&mut self, message_id: &str, root_message_id: &str) {
        if let (Some(mid), Some(rid)) = (
            normalize_message_id(message_id),
            normalize_message_id(root_message_id),
        ) {
            self.msg_to_root.insert(rid.clone(), rid.clone());
            self.msg_to_root.insert(mid, rid);
        }
    }

    /// Looks up the current canonical root for a normalized Message-ID.
    #[cfg(test)]
    #[must_use]
    pub fn lookup_root(&self, message_id: &str) -> Option<String> {
        let norm = normalize_message_id(message_id)?;
        self.msg_to_root.get(&norm).cloned()
    }

    fn find_root(&self, id: &str) -> String {
        let mut current = id.to_string();
        let mut visited = HashSet::new();
        while let Some(next) = self.msg_to_root.get(&current) {
            if next == &current || !visited.insert(current.clone()) {
                break;
            }
            current = next.clone();
        }
        current
    }
}

fn select_canonical_root(
    chain_ids: &[String],
    candidate_roots: &[String],
    existing: &HashMap<String, String>,
) -> String {
    // 1. Check the earliest ancestor in `chain_ids` (RFC 5322 root order: References[0], then In-Reply-To[0]).
    //    If it already maps to an older root in `existing`, honor that older root so multi-hop
    //    chains (A <- B <- C where C only sets In-Reply-To: B) resolve back to A.
    if let Some(earliest) = chain_ids.first() {
        let mut cur = earliest.clone();
        let mut visited = HashSet::new();
        while let Some(parent) = existing.get(&cur) {
            if parent == &cur || !visited.insert(cur.clone()) {
                break;
            }
            cur = parent.clone();
        }
        return cur;
    }

    candidate_roots
        .first()
        .cloned()
        .unwrap_or_else(|| "unknown-root".to_string())
}

fn fallback_message_key(email: &ParsedEmail) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"fallback-msgid:");
    hasher.update(normalize_subject(&email.subject).as_bytes());
    hasher.update(b"|");
    hasher.update(email.from.trim().to_ascii_lowercase().as_bytes());
    hasher.update(b"|");
    if let Some(ref date) = email.date {
        hasher.update(date.trim().as_bytes());
    }
    format!("synthetic-{}@local", &hex::encode(hasher.finalize())[..16])
}

/// Splits raw email bytes into (header_bytes, body_bytes) on the first blank line (`\r\n\r\n` or `\n\n`).
fn split_header_and_body(raw: &[u8]) -> (&[u8], &[u8]) {
    let mut i = 0usize;
    while i < raw.len() {
        if i + 3 < raw.len()
            && raw[i] == b'\r'
            && raw[i + 1] == b'\n'
            && raw[i + 2] == b'\r'
            && raw[i + 3] == b'\n'
        {
            return (&raw[..i], &raw[i + 4..]);
        }
        if i + 1 < raw.len() && raw[i] == b'\n' && raw[i + 1] == b'\n' {
            return (&raw[..i], &raw[i + 2..]);
        }
        i += 1;
    }
    (raw, &[])
}

/// Parses folded RFC 5322 headers into a case-insensitive (lowercase key) map.
fn parse_headers(header_bytes: &[u8]) -> Result<HashMap<String, Vec<String>>, ThreadingError> {
    let header_str = String::from_utf8_lossy(header_bytes);
    let mut unfolded: Vec<String> = Vec::new();

    for raw_line in header_str.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() {
            continue;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            if let Some(last) = unfolded.last_mut() {
                last.push(' ');
                last.push_str(line.trim());
            } else {
                return Err(ThreadingError::MalformedHeader(
                    "continuation line before first header".to_string(),
                ));
            }
        } else {
            unfolded.push(line.to_string());
        }
    }

    let mut headers: HashMap<String, Vec<String>> = HashMap::new();
    for line in unfolded {
        let Some((name, value)) = line.split_once(':') else {
            return Err(ThreadingError::MalformedHeader(format!(
                "missing ':' in header line '{line}'"
            )));
        };
        let key = name.trim().to_ascii_lowercase();
        if key.is_empty() {
            return Err(ThreadingError::MalformedHeader(
                "empty header name".to_string(),
            ));
        }
        headers
            .entry(key)
            .or_default()
            .push(value.trim().to_string());
    }

    if headers.is_empty() {
        return Err(ThreadingError::MalformedHeader(
            "no valid RFC 5322 headers found".to_string(),
        ));
    }

    Ok(headers)
}

fn first_header<'a>(headers: &'a HashMap<String, Vec<String>>, key: &str) -> Option<&'a str> {
    headers
        .get(key)
        .and_then(|vals| vals.first())
        .map(String::as_str)
}

fn all_headers_joined(headers: &HashMap<String, Vec<String>>, key: &str) -> Option<String> {
    headers.get(key).map(|vals| vals.join(" "))
}

#[derive(Debug, Clone)]
struct HeaderParams {
    main_value: String,
    params: HashMap<String, String>,
}

fn parse_header_params(raw: &str) -> HeaderParams {
    let mut parts = split_semicolon_respecting_quotes(raw);
    let main_value = parts
        .first()
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    let mut params = HashMap::new();
    if parts.len() > 1 {
        for part in parts.drain(1..) {
            if let Some((k, v)) = part.split_once('=') {
                let key = k.trim().to_ascii_lowercase();
                let val = unquote_header_value(v.trim());
                params.insert(key, val);
            }
        }
    }
    HeaderParams { main_value, params }
}

fn split_semicolon_respecting_quotes(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut escaped = false;

    for ch in input.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_quotes => {
                escaped = true;
            }
            '"' => {
                in_quotes = !in_quotes;
                current.push(ch);
            }
            ';' if !in_quotes => {
                out.push(std::mem::take(&mut current));
            }
            _ => current.push(ch),
        }
    }
    if !current.is_empty() || out.is_empty() {
        out.push(current);
    }
    out
}

fn unquote_header_value(val: &str) -> String {
    let trimmed = val.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

#[allow(clippy::too_many_arguments)]
fn parse_mime_entity(
    headers: &HashMap<String, Vec<String>>,
    ct: &HeaderParams,
    encoding: TransferEncoding,
    body: &[u8],
    depth: usize,
    text_parts: &mut Vec<String>,
    html_parts: &mut Vec<String>,
    raw_attachments: &mut Vec<RawAttachmentPart>,
) -> Result<(), ThreadingError> {
    if depth > MAX_MIME_DEPTH {
        return Err(ThreadingError::MimeDepthExceeded);
    }

    if ct.main_value.starts_with("multipart/")
        && let Some(boundary) = ct.params.get("boundary")
        && !boundary.is_empty()
    {
        for part_bytes in split_multipart_body(body, boundary) {
            let (part_hdr_bytes, part_body_bytes) = split_header_and_body(part_bytes);
            let part_headers = parse_headers(part_hdr_bytes).unwrap_or_default();
            let part_ct_raw =
                first_header(&part_headers, "content-type").unwrap_or("text/plain; charset=utf-8");
            let part_ct = parse_header_params(part_ct_raw);
            let part_enc =
                TransferEncoding::parse(first_header(&part_headers, "content-transfer-encoding"));
            parse_mime_entity(
                &part_headers,
                &part_ct,
                part_enc,
                part_body_bytes,
                depth + 1,
                text_parts,
                html_parts,
                raw_attachments,
            )?;
        }
        return Ok(());
    }

    let disposition_raw = first_header(headers, "content-disposition");
    let disposition = disposition_raw.map(parse_header_params);
    let disp_filename = disposition
        .as_ref()
        .and_then(|d| d.params.get("filename").cloned());
    let ct_name = ct.params.get("name").cloned();
    let is_attachment_disp = disposition
        .as_ref()
        .is_some_and(|d| d.main_value == "attachment");

    let is_text = ct.main_value == "text/plain" || ct.main_value.is_empty();
    let is_html = ct.main_value == "text/html";

    if is_attachment_disp || (!is_text && !is_html) || (disp_filename.is_some() && !is_text) {
        let filename = disp_filename
            .or(ct_name)
            .map(|f| decode_rfc2047_words(&f))
            .unwrap_or_else(|| "attachment.bin".to_string());
        raw_attachments.push(RawAttachmentPart {
            filename,
            content_type: if ct.main_value.is_empty() {
                "application/octet-stream".to_string()
            } else {
                ct.main_value.clone()
            },
            transfer_encoding: encoding,
            raw_payload: body.to_vec(),
        });
        return Ok(());
    }

    let decoded = decode_text_body(body, encoding);
    if is_html {
        html_parts.push(decoded);
    } else {
        text_parts.push(decoded);
    }

    Ok(())
}

/// Splits a MIME multipart body into raw child entity slices using `--<boundary>` delimiters.
fn split_multipart_body<'a>(body: &'a [u8], boundary: &str) -> Vec<&'a [u8]> {
    let delim = format!("--{boundary}");
    let close_delim = format!("--{boundary}--");
    let delim_bytes = delim.as_bytes();
    let close_bytes = close_delim.as_bytes();

    // Scan line by line while preserving exact byte offsets into `body`.
    let mut part_ranges: Vec<(usize, usize)> = Vec::new();
    let mut current_start: Option<usize> = None;
    let mut pos = 0usize;

    while pos <= body.len() {
        let line_start = pos;
        let (line_end, next_pos) = match body[pos..].iter().position(|&b| b == b'\n') {
            Some(rel_nl) => {
                let abs_nl = pos + rel_nl;
                let end = if abs_nl > line_start && body[abs_nl - 1] == b'\r' {
                    abs_nl - 1
                } else {
                    abs_nl
                };
                (end, abs_nl + 1)
            }
            None => (body.len(), body.len() + 1),
        };

        let line = &body[line_start..line_end];
        let trimmed_line = trim_trailing_ascii_ws(line);

        if trimmed_line == close_bytes {
            if let Some(start) = current_start.take() {
                let end = trim_preceding_crlf(body, start, line_start);
                part_ranges.push((start, end));
            }
            break;
        }
        if trimmed_line == delim_bytes {
            if let Some(start) = current_start.take() {
                let end = trim_preceding_crlf(body, start, line_start);
                part_ranges.push((start, end));
            }
            if next_pos <= body.len() {
                current_start = Some(next_pos);
            }
        }

        if next_pos > body.len() {
            break;
        }
        pos = next_pos;
    }

    if let Some(start) = current_start
        && start < body.len()
    {
        part_ranges.push((start, body.len()));
    }

    part_ranges
        .into_iter()
        .filter(|(s, e)| s < e)
        .map(|(s, e)| &body[s..e])
        .collect()
}

fn trim_trailing_ascii_ws(slice: &[u8]) -> &[u8] {
    let mut end = slice.len();
    while end > 0 && matches!(slice[end - 1], b' ' | b'\t') {
        end -= 1;
    }
    &slice[..end]
}

fn trim_preceding_crlf(buf: &[u8], start: usize, boundary_line_start: usize) -> usize {
    if boundary_line_start <= start {
        return start;
    }
    let mut end = boundary_line_start;
    if end > start && buf[end - 1] == b'\n' {
        end -= 1;
        if end > start && buf[end - 1] == b'\r' {
            end -= 1;
        }
    }
    end
}

fn decode_text_body(body: &[u8], encoding: TransferEncoding) -> String {
    match encoding {
        TransferEncoding::Raw => String::from_utf8_lossy(body).trim_end().to_string(),
        TransferEncoding::Base64 => {
            let cleaned: Vec<u8> = body
                .iter()
                .copied()
                .filter(|b| !b.is_ascii_whitespace())
                .collect();
            match base64::engine::general_purpose::STANDARD.decode(&cleaned) {
                Ok(decoded) => String::from_utf8_lossy(&decoded).trim_end().to_string(),
                Err(_) => String::from_utf8_lossy(body).trim_end().to_string(),
            }
        }
        TransferEncoding::QuotedPrintable => {
            let decoded = decode_quoted_printable(body);
            String::from_utf8_lossy(&decoded).trim_end().to_string()
        }
    }
}

/// Decodes MIME quoted-printable bytes (RFC 2045 §6.7).
#[must_use]
pub fn decode_quoted_printable(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len());
    let mut i = 0usize;
    while i < input.len() {
        if input[i] == b'=' {
            if i + 2 < input.len() && input[i + 1] == b'\r' && input[i + 2] == b'\n' {
                i += 3;
                continue;
            }
            if i + 1 < input.len() && input[i + 1] == b'\n' {
                i += 2;
                continue;
            }
            if i + 2 < input.len()
                && let (Some(hi), Some(lo)) = (hex_nibble(input[i + 1]), hex_nibble(input[i + 2]))
            {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(input[i]);
        i += 1;
    }
    out
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Parses a comma-separated RFC 5322 address list while respecting quoted display names.
#[must_use]
pub fn parse_address_list(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut angle_depth = 0usize;

    for ch in raw.chars() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
                current.push(ch);
            }
            '<' if !in_quotes => {
                angle_depth += 1;
                current.push(ch);
            }
            '>' if !in_quotes => {
                angle_depth = angle_depth.saturating_sub(1);
                current.push(ch);
            }
            ',' if !in_quotes && angle_depth == 0 => {
                let item = decode_rfc2047_words(current.trim());
                if !item.is_empty() {
                    out.push(item);
                }
                current.clear();
            }
            _ => current.push(ch),
        }
    }
    let tail = decode_rfc2047_words(current.trim());
    if !tail.is_empty() {
        out.push(tail);
    }
    out
}

/// Extracts the bare `user@domain` address from an RFC 5322 mailbox string like `"Alice" <alice@example.com>`.
#[must_use]
pub fn extract_bare_email(mailbox: &str) -> String {
    let trimmed = mailbox.trim();
    if let (Some(start), Some(end)) = (trimmed.find('<'), trimmed.rfind('>'))
        && start < end
    {
        return trimmed[start + 1..end].trim().to_string();
    }
    trimmed.to_string()
}

/// Decodes simple RFC 2047 encoded words (`=?UTF-8?B?...?=` and `=?UTF-8?Q?...?=`).
#[must_use]
pub fn decode_rfc2047_words(input: &str) -> String {
    if !input.contains("=?") {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;

    while let Some(start) = rest.find("=?") {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 2..];
        let Some(end) = after_start.find("?=") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let token = &after_start[..end];
        let mut pieces = token.splitn(3, '?');
        let decoded = match (pieces.next(), pieces.next(), pieces.next()) {
            (Some(_charset), Some(enc), Some(payload)) => match enc.to_ascii_uppercase().as_str() {
                "B" => base64::engine::general_purpose::STANDARD
                    .decode(payload.as_bytes())
                    .ok()
                    .and_then(|b| String::from_utf8(b).ok()),
                "Q" => {
                    let underscored = payload.replace('_', " ");
                    let bytes = decode_quoted_printable(underscored.as_bytes());
                    String::from_utf8(bytes).ok()
                }
                _ => None,
            },
            _ => None,
        };
        match decoded {
            Some(text) => out.push_str(&text),
            None => {
                out.push_str("=?");
                out.push_str(token);
                out.push_str("?=");
            }
        }
        rest = &after_start[end + 2..];
    }
    out.push_str(rest);
    out
}

fn strip_html_tags(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for ch in html.chars() {
        match ch {
            '<' => in_tag = true,
            '>' => {
                in_tag = false;
                out.push(' ');
            }
            _ if !in_tag => out.push(ch),
            _ => {}
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_folded_rfc5322_headers_and_multipart_attachments()
    -> Result<(), Box<dyn std::error::Error>> {
        let raw = concat!(
            "From: \"Alice Chen\" <alice@example.com>\r\n",
            "To: Bob <bob@example.com>, carol@example.com\r\n",
            "Subject: =?UTF-8?B?SGVsbG8=?= Quarterly\r\n",
            " Report\r\n",
            "Date: Thu, 31 Dec 2026 03:00:00 +0000\r\n",
            "Message-ID: <Root-001@Example.COM>\r\n",
            "Content-Type: multipart/mixed; boundary=\"bnd-123\"\r\n",
            "\r\n",
            "--bnd-123\r\n",
            "Content-Type: text/plain; charset=utf-8\r\n",
            "Content-Transfer-Encoding: quoted-printable\r\n",
            "\r\n",
            "Hello=20Team,\r\n",
            "See attached report.\r\n",
            "--bnd-123\r\n",
            "Content-Type: application/pdf; name=\"q4.pdf\"\r\n",
            "Content-Disposition: attachment; filename=\"q4.pdf\"\r\n",
            "Content-Transfer-Encoding: base64\r\n",
            "\r\n",
            "JVBERi0xLjQK\r\n",
            "--bnd-123--\r\n"
        );

        let parsed = parse_rfc5322(raw.as_bytes())?;
        assert_eq!(parsed.message_id.as_deref(), Some("root-001@example.com"));
        assert_eq!(parsed.from, "\"Alice Chen\" <alice@example.com>");
        assert_eq!(
            parsed.to,
            vec!["Bob <bob@example.com>", "carol@example.com"]
        );
        assert_eq!(parsed.subject, "Hello Quarterly Report");
        assert!(parsed.text_body.contains("Hello Team,"));
        assert_eq!(parsed.raw_attachments.len(), 1);
        assert_eq!(parsed.raw_attachments[0].filename, "q4.pdf");
        assert_eq!(parsed.raw_attachments[0].content_type, "application/pdf");
        assert_eq!(
            parsed.raw_attachments[0].transfer_encoding,
            TransferEncoding::Base64
        );
        Ok(())
    }

    #[test]
    fn merges_replies_sharing_in_reply_to_and_references_deterministically()
    -> Result<(), Box<dyn std::error::Error>> {
        let msg1 = parse_rfc5322(
            b"From: alice@example.com\r\nTo: bob@example.com\r\nSubject: Budget\r\nMessage-ID: <m1@example.com>\r\n\r\nInitial proposal",
        )?;
        let msg2 = parse_rfc5322(
            b"From: bob@example.com\r\nTo: alice@example.com\r\nSubject: Re: Budget\r\nMessage-ID: <m2@example.com>\r\nIn-Reply-To: <m1@example.com>\r\n\r\nLooks good",
        )?;
        // Multi-hop reply that only sets In-Reply-To: <m2@example.com> without References
        let msg3 = parse_rfc5322(
            b"From: carol@example.com\r\nTo: alice@example.com\r\nSubject: Re: Re: Budget\r\nMessage-ID: <m3@example.com>\r\nIn-Reply-To: <m2@example.com>\r\n\r\nApproved",
        )?;
        // Branch reply carrying full References chain
        let msg4 = parse_rfc5322(
            b"From: dave@example.com\r\nTo: alice@example.com\r\nSubject: Fwd: Budget\r\nMessage-ID: <m4@example.com>\r\nReferences: <m1@example.com> <m2@example.com>\r\nIn-Reply-To: <m2@example.com>\r\n\r\nLooping finance",
        )?;

        let mut index = ThreadIndex::new();
        let r1 = index.resolve_and_link(&msg1);
        let r2 = index.resolve_and_link(&msg2);
        let r3 = index.resolve_and_link(&msg3);
        let r4 = index.resolve_and_link(&msg4);

        assert_eq!(r1.root_message_id, "m1@example.com");
        assert_eq!(r2.thread_id, r1.thread_id);
        assert_eq!(r3.thread_id, r1.thread_id);
        assert_eq!(r4.thread_id, r1.thread_id);
        assert_eq!(r3.parent_message_id.as_deref(), Some("m2@example.com"));
        assert_eq!(r1.thread_id, compute_thread_id("m1@example.com"));
        Ok(())
    }

    #[test]
    fn merges_out_of_order_replies_when_root_bridge_arrives()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut index = ThreadIndex::new();

        // Child C arrives first referencing B
        let msg_c = parse_rfc5322(
            b"From: c@example.com\r\nSubject: Re: Topic\r\nMessage-ID: <c@example.com>\r\nIn-Reply-To: <b@example.com>\r\n\r\nThird",
        )?;
        let res_c = index.resolve_and_link(&msg_c);
        assert_eq!(res_c.root_message_id, "b@example.com");

        // Bridge B arrives later referencing A
        let msg_b = parse_rfc5322(
            b"From: b@example.com\r\nSubject: Re: Topic\r\nMessage-ID: <b@example.com>\r\nIn-Reply-To: <a@example.com>\r\n\r\nSecond",
        )?;
        let res_b = index.resolve_and_link(&msg_b);
        assert_eq!(res_b.root_message_id, "a@example.com");
        assert_eq!(res_b.merged_thread_ids, vec![res_c.thread_id]);
        assert_eq!(
            index.lookup_root("c@example.com").as_deref(),
            Some("a@example.com")
        );
        Ok(())
    }

    #[test]
    fn normalizes_subject_and_rejects_empty_message() {
        assert_eq!(normalize_subject("Re: Fwd: 回复： Q4  Plan "), "q4 plan");
        assert_eq!(parse_rfc5322(b"   \r\n"), Err(ThreadingError::EmptyMessage));
    }
}
