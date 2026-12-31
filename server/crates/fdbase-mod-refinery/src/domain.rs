//! Pure domain constants, anti-OOM payload validation, MIME/magic-byte guards,
//! hashing, token estimation, and snippet helpers for `fdbase-mod-refinery`.

use fdbase_proto::{AppError, OrgId, RefineryDocumentId, SpaceId};
use sha2::{Digest, Sha256};

/// Strict maximum raw document payload size accepted by the refinery pipeline (16 MiB).
pub const MAX_REFINERY_BYTES: usize = 16 * 1024 * 1024;
/// Maximum number of chunks retained per refined document.
pub const MAX_CHUNKS_PER_DOC: usize = 500;
/// Target character count per extracted chunk.
pub const DEFAULT_CHUNK_CHARS: usize = 1000;
/// Overlap character window between adjacent split chunks within the same section.
pub const CHUNK_OVERLAP_CHARS: usize = 120;
/// Maximum allowed length for a `source_uri`.
pub const MAX_SOURCE_URI_CHARS: usize = 2048;
/// Maximum allowed length for a document title.
pub const MAX_TITLE_CHARS: usize = 500;
/// Maximum search snippet length in Unicode scalar values.
pub const SEARCH_SNIPPET_MAX_CHARS: usize = 240;

/// Canonical DOCX MIME type.
pub const MIME_DOCX: &str =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/// Strict allowlist of MIME types accepted by the document refinery.
pub const ALLOWED_REFINERY_MIMES: &[&str] = &[
    "text/markdown",
    "text/plain",
    "text/html",
    "text/csv",
    "application/json",
    "application/pdf",
    MIME_DOCX,
];

/// Validates that a raw document payload is non-empty and within [`MAX_REFINERY_BYTES`].
pub fn validate_payload_size(len: usize) -> Result<(), AppError> {
    if len == 0 {
        return Err(AppError::BadRequest(
            "document payload must not be empty".into(),
        ));
    }
    if len > MAX_REFINERY_BYTES {
        return Err(AppError::BadRequest(format!(
            "document payload exceeds maximum allowed size of {} bytes",
            MAX_REFINERY_BYTES
        )));
    }
    Ok(())
}

/// Normalizes a MIME type by stripping parameters (e.g. `; charset=utf-8`), trimming,
/// and lowercasing.
#[must_use]
pub fn normalize_mime_type(raw: &str) -> String {
    raw.split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase()
}

/// Returns `true` if `bytes` begins with a hostile executable magic header
/// (ELF, Mach-O 32/64/universal, or DOS/PE `MZ` binary).
#[must_use]
pub fn has_executable_magic(bytes: &[u8]) -> bool {
    if bytes.starts_with(b"\x7fELF") {
        return true;
    }
    if bytes.len() >= 4 {
        let prefix = &bytes[..4];
        if matches!(
            prefix,
            [0xFE, 0xED, 0xFA, 0xCE]
                | [0xFE, 0xED, 0xFA, 0xCF]
                | [0xCE, 0xFA, 0xED, 0xFE]
                | [0xCF, 0xFA, 0xED, 0xFE]
                | [0xCA, 0xFE, 0xBA, 0xBE]
                | [0xBE, 0xBA, 0xFE, 0xCA]
        ) {
            return true;
        }
    }
    if bytes.starts_with(b"MZ") {
        let sample_len = bytes.len().min(64);
        let sample = &bytes[..sample_len];
        let looks_binary = sample.len() <= 2
            || sample.starts_with(b"MZ\x90")
            || sample
                .iter()
                .any(|&b| b == 0 || (b < 0x20 && !matches!(b, b'\n' | b'\r' | b'\t')) || b == 0x7f);
        if looks_binary {
            return true;
        }
    }
    false
}

/// Enforces anti-OOM size cap, MIME allowlist, executable-header rejection, and magic-byte /
/// UTF-8 validation BEFORE any blob write or parser buffering occurs.
pub fn validate_mime_and_magic(mime_type: &str, bytes: &[u8]) -> Result<String, AppError> {
    validate_payload_size(bytes.len())?;

    let normalized = normalize_mime_type(mime_type);
    if !ALLOWED_REFINERY_MIMES.contains(&normalized.as_str()) {
        return Err(AppError::BadRequest(format!(
            "unsupported refinery MIME type '{normalized}'"
        )));
    }

    if has_executable_magic(bytes) {
        return Err(AppError::BadRequest(
            "rejected executable binary payload".into(),
        ));
    }

    match normalized.as_str() {
        "application/pdf" => {
            if !bytes.starts_with(b"%PDF-") {
                return Err(AppError::BadRequest(
                    "invalid PDF payload: missing %PDF- header magic".into(),
                ));
            }
        }
        MIME_DOCX => {
            if !bytes.starts_with(b"PK\x03\x04") {
                return Err(AppError::BadRequest(
                    "invalid DOCX payload: missing ZIP (PK\\x03\\x04) header magic".into(),
                ));
            }
        }
        "text/markdown" | "text/plain" | "text/html" | "text/csv" | "application/json" => {
            if bytes.contains(&0) {
                return Err(AppError::BadRequest(
                    "rejected binary payload containing NUL bytes for text MIME type".into(),
                ));
            }
            let text = std::str::from_utf8(bytes)
                .map_err(|_| AppError::BadRequest("text payload must be valid UTF-8".into()))?;
            let control_count = text
                .chars()
                .filter(|&ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t' | '\x0c'))
                .count();
            let total_chars = text.chars().count().max(1);
            if control_count * 10 > total_chars {
                return Err(AppError::BadRequest(
                    "rejected malformed text payload with excessive control bytes".into(),
                ));
            }
        }
        _ => {
            return Err(AppError::BadRequest(format!(
                "unsupported refinery MIME type '{normalized}'"
            )));
        }
    }

    Ok(normalized)
}

/// Computes lowercase hex SHA-256 digest of `bytes`.
#[must_use]
pub fn compute_sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Builds a deterministic, path-safe `BlobStore` key for a refinery document.
#[must_use]
pub fn build_blob_key(org_id: OrgId, space_id: SpaceId, doc_id: RefineryDocumentId) -> String {
    format!("refinery/{org_id}/{space_id}/{doc_id}")
}

/// Validates and normalizes `source_uri`.
pub fn validate_source_uri(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("source_uri must not be empty".into()));
    }
    if trimmed.chars().count() > MAX_SOURCE_URI_CHARS {
        return Err(AppError::BadRequest(format!(
            "source_uri exceeds {MAX_SOURCE_URI_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Validates and normalizes a document title.
pub fn validate_title(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest("title must not be empty".into()));
    }
    if trimmed.chars().count() > MAX_TITLE_CHARS {
        return Err(AppError::BadRequest(format!(
            "title exceeds {MAX_TITLE_CHARS} characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Sanitizes a filename by stripping directory traversal prefixes and control characters.
pub fn sanitize_filename(raw: &str) -> Result<String, AppError> {
    let base = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|ch| !ch.is_control())
        .take(255)
        .collect();
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        return Err(AppError::BadRequest("filename is invalid or empty".into()));
    }
    Ok(cleaned)
}

/// Sanitizes an error message before persisting it on `refinery_documents.error_message`.
#[must_use]
pub fn sanitize_error_message(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .take(500)
        .collect();
    cleaned.trim().to_string()
}

/// Estimates token count (~chars / 3 for CJK, ~chars / 4 for ASCII/Latin).
#[must_use]
pub fn estimate_tokens(text: &str) -> i32 {
    if text.trim().is_empty() {
        return 0;
    }
    let mut cjk_chars: usize = 0;
    let mut other_chars: usize = 0;
    for ch in text.chars() {
        if is_cjk_char(ch) {
            cjk_chars += 1;
        } else if !ch.is_whitespace() {
            other_chars += 1;
        }
    }
    let cjk_tokens = cjk_chars.div_ceil(3);
    let other_tokens = other_chars.div_ceil(4);
    let total = (cjk_tokens + other_tokens).max(1);
    i32::try_from(total).unwrap_or(i32::MAX)
}

/// Returns `true` for common CJK Unified Ideographs and CJK punctuation ranges.
#[must_use]
pub fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{3000}'..='\u{303F}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{FF00}'..='\u{FFEF}'
    )
}

/// Normalizes a search query string, returning `None` if blank.
#[must_use]
pub fn normalize_search_query(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// Clamps search limit to `1..=200`.
#[must_use]
pub fn normalize_search_limit(limit: i64) -> i64 {
    if limit <= 0 { 20 } else { limit.min(200) }
}

/// Builds a UTF-8-safe search snippet centered around the first match of `query` in `content`.
#[must_use]
pub fn build_search_snippet(content: &str, query: &str) -> String {
    let compact: String = content.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = compact.chars().collect();
    if chars.len() <= SEARCH_SNIPPET_MAX_CHARS {
        return compact;
    }

    let lower_content = compact.to_lowercase();
    let lower_query = query.trim().to_lowercase();
    let match_char_idx = if lower_query.is_empty() {
        0
    } else if let Some(byte_idx) = lower_content.find(&lower_query) {
        lower_content[..byte_idx].chars().count()
    } else {
        0
    };

    let half = SEARCH_SNIPPET_MAX_CHARS / 2;
    let start = match_char_idx.saturating_sub(half);
    let end = (start + SEARCH_SNIPPET_MAX_CHARS).min(chars.len());
    let adjusted_start = end.saturating_sub(SEARCH_SNIPPET_MAX_CHARS);

    let mut out = String::new();
    if adjusted_start > 0 {
        out.push('…');
    }
    out.extend(&chars[adjusted_start..end]);
    if end < chars.len() {
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_and_empty_payloads() {
        assert!(matches!(
            validate_payload_size(0),
            Err(AppError::BadRequest(_))
        ));
        assert!(validate_payload_size(MAX_REFINERY_BYTES).is_ok());
        assert!(matches!(
            validate_payload_size(MAX_REFINERY_BYTES + 1),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn rejects_unsupported_mimes_and_hostile_binaries() {
        assert!(matches!(
            validate_mime_and_magic("application/x-executable", b"hello"),
            Err(AppError::BadRequest(_))
        ));

        // ELF disguised as text/plain
        let elf = b"\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00";
        assert!(matches!(
            validate_mime_and_magic("text/plain", elf),
            Err(AppError::BadRequest(_))
        ));

        // MZ/PE disguised as text/plain
        let mz = b"MZ\x90\x00\x03\x00\x00\x00\x04\x00";
        assert!(matches!(
            validate_mime_and_magic("text/plain", mz),
            Err(AppError::BadRequest(_))
        ));

        // NUL-heavy binary disguised as text/markdown
        let nul_bin = b"hello\x00world\x00\x00";
        assert!(matches!(
            validate_mime_and_magic("text/markdown", nul_bin),
            Err(AppError::BadRequest(_))
        ));

        // Malformed non-%PDF- bytes disguised as application/pdf
        assert!(matches!(
            validate_mime_and_magic("application/pdf", b"not a real pdf file"),
            Err(AppError::BadRequest(_))
        ));

        // Malformed non-ZIP bytes disguised as DOCX
        assert!(matches!(
            validate_mime_and_magic(MIME_DOCX, b"not a real docx zip"),
            Err(AppError::BadRequest(_))
        ));
    }

    #[test]
    fn accepts_valid_mimes_and_magic_bytes() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            validate_mime_and_magic("text/markdown; charset=utf-8", b"# Heading\nBody")?,
            "text/markdown"
        );
        assert_eq!(
            validate_mime_and_magic("application/pdf", b"%PDF-1.7\n1 0 obj\nendobj")?,
            "application/pdf"
        );
        assert_eq!(
            validate_mime_and_magic(MIME_DOCX, b"PK\x03\x04\x14\x00\x00\x00")?,
            MIME_DOCX
        );
        Ok(())
    }

    #[test]
    fn token_estimation_and_snippet_handle_cjk_and_ascii() {
        assert_eq!(estimate_tokens(""), 0);
        assert!(estimate_tokens("hello world from rust") >= 4);
        assert!(estimate_tokens("微核架构设计文档全文检索") >= 4);

        let long_text = format!(
            "{}微核架构设计{}",
            "前缀内容".repeat(40),
            "后缀内容".repeat(40)
        );
        let snippet = build_search_snippet(&long_text, "微核架构设计");
        assert!(snippet.contains("微核架构设计"));
    }
}
